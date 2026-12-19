"""CodeNote's own PostgreSQL data only. Never extract ZIP paths or execute uploaded SQL."""
import hashlib
import json
import secrets
import threading
from datetime import datetime, timedelta, timezone
from tempfile import TemporaryFile
from zipfile import BadZipFile, ZIP_DEFLATED, ZipFile
from zlib import error as ZlibError

import psycopg
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import StreamingResponse
from psycopg import sql
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool

import database
import homepage
from key_catalog import Product
from partner_files import CHUNK_SIZE, MAX_DEPTH, filename_for_upload
from staff_sessions import CATALOG_SESSION_COOKIE, require_catalog

router = APIRouter(prefix="/api/key-catalog", dependencies=[Depends(require_catalog)])
PRIVATE = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
KST = timezone(timedelta(hours=9))
LEGACY_FORMAT = "codenote-postgresql-v1"
V2_FORMAT = "codenote-postgresql-v2"
FORMAT = "codenote-postgresql-v3"
BLOCK = 1024 * 1024
MAX_ARCHIVE = 16 * 1024 ** 3
# Fixed, dependency-ordered list. Names in an uploaded ZIP never become SQL identifiers.
LEGACY_TABLES = {
    "codenote_site_state": "id enabled notice_enabled notice_content ledger_key_salt",
    "codenote_key_catalog": "id product revision",
    "codenote_partner_files": "id filename size_bytes uploaded_at",
    "codenote_partner_chunks": "file_id part content",
    "codenote_ledger_access_keys": "id verifier label created_at",
    "codenote_ledger": "id entry_date item amounts revision deleted created_at approval_status",
    "codenote_ledger_safebox": "month_start net_deposit",
    "codenote_ledger_devices": "id platform token environment proof session_id",
    "codenote_ledger_notifications": "event_id device_id month operation attempts due_at",
}
V2_TABLES = {
    **LEGACY_TABLES,
    "codenote_homepage": "id revision pages",
    "codenote_homepage_images": "id mime content",
}
FILE_COLUMNS = "id parent_id filename is_folder size_bytes uploaded_at"
TABLES = {
    **V2_TABLES,
    "codenote_partner_files": FILE_COLUMNS,
    "codenote_phone_files": FILE_COLUMNS,
    "codenote_phone_chunks": "file_id part content",
}
SCHEMAS = {LEGACY_FORMAT: LEGACY_TABLES, V2_FORMAT: V2_TABLES, FORMAT: TABLES}


def _member(table):
    return f"tables/{table}.bin"


def _count(db, table):
    return db.execute(sql.SQL("SELECT COUNT(*) AS n FROM {}").format(sql.Identifier(table))).fetchone()["n"]


def _check_schema(db):
    rows = db.execute("""
        SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = current_schema() AND left(table_name, 9) = 'codenote_'
    """).fetchall()
    actual = {(row["table_name"], row["column_name"]) for row in rows}
    expected = {(name, col) for name, cols in TABLES.items() for col in cols.split()}
    if actual != expected:
        raise HTTPException(409, "현재 DB의 테이블 구성이 백업 형식과 다릅니다.")


def _copy_command(table, fields, exporting):
    columns = sql.SQL(", ").join(map(sql.Identifier, fields.split()))
    direction = sql.SQL("TO STDOUT" if exporting else "FROM STDIN")
    return sql.SQL("COPY {} ({}) {} (FORMAT BINARY)").format(sql.Identifier(table), columns, direction)


def _next_id(db):
    return db.execute("""
        SELECT GREATEST(COALESCE(MAX(id),0)::bigint + 1,
            COALESCE(pg_sequence_last_value(pg_get_serial_sequence('codenote_key_catalog','id')::regclass), 0) + 1)
            AS next_id FROM codenote_key_catalog
    """).fetchone()["next_id"]


def export_zip(output):
    now = datetime.now(KST)
    manifest = {"format": FORMAT, "created": now.isoformat(timespec="seconds"), "tables": {}}
    with database.connect() as db, ZipFile(output, "w", ZIP_DEFLATED, compresslevel=1) as archive:
        db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        _check_schema(db)
        manifest["nextId"] = _next_id(db)
        total = 0
        for table, columns in TABLES.items():
            digest = hashlib.sha256()
            with archive.open(_member(table), "w", force_zip64=True) as dest, db.cursor() as cursor:
                with cursor.copy(_copy_command(table, columns, exporting=True)) as blocks:
                    for block in blocks:
                        total += len(block)
                        if total > MAX_ARCHIVE:
                            raise HTTPException(413, "DB가 ZIP 복구 지원 용량을 초과합니다.")
                        digest.update(block)
                        dest.write(block)
            manifest["tables"][table] = {"rows": _count(db, table), "columns": columns,
                                         "sha256": digest.hexdigest()}
        archive.writestr("manifest.json", json.dumps(manifest, indent=2).encode())
    return now.strftime("CodeNote-DB-%Y%m%d-%H%M%S.zip")


@router.get("/backup")
def backup():
    output = TemporaryFile()
    try:
        filename = export_zip(output)
        size = output.tell()
        output.seek(0)
        return StreamingResponse(iter(lambda: output.read(BLOCK), b""), media_type="application/zip",
            headers={**PRIVATE, "Content-Length": str(size),
                     "Content-Disposition": f'attachment; filename="{filename}"'},
            background=BackgroundTask(output.close))
    except BaseException:
        output.close()
        raise


def _invalid():
    raise HTTPException(422, "코드노트 전체 백업 ZIP이 아니거나 파일이 손상되었습니다.")


def inspect_zip(source):
    with ZipFile(source) as archive:
        entries = archive.infolist()
        if len(entries) not in {len(schema) + 1 for schema in SCHEMAS.values()}:
            _invalid()
        if any(i.flag_bits & 1 or i.compress_type != ZIP_DEFLATED for i in entries):
            _invalid()
        if archive.getinfo("manifest.json").file_size > 65536 or sum(i.file_size for i in entries) > MAX_ARCHIVE + 65536:
            _invalid()
        data = json.loads(archive.read("manifest.json"))
        if not isinstance(data, dict) or not isinstance(data.get("format"), str) or data["format"] not in SCHEMAS:
            _invalid()
        schema = SCHEMAS[data["format"]]
        expected = {"manifest.json", *map(_member, schema)}
        if len(entries) != len(expected) or set(archive.namelist()) != expected:
            _invalid()
        created = datetime.fromisoformat(data["created"]).astimezone(KST)
        if type(data["nextId"]) is not int or not 1 <= data["nextId"] <= 2147483647:
            _invalid()
        if not isinstance(data["tables"], dict) or set(data["tables"]) != set(schema):
            _invalid()
        for table, columns in schema.items():
            info = data["tables"][table]
            if info["columns"] != columns or type(info["rows"]) is not int or info["rows"] < 0:
                _invalid()
            digest = hashlib.sha256()
            with archive.open(_member(table)) as src:
                for chunk in iter(lambda: src.read(BLOCK), b""):
                    digest.update(chunk)
            if digest.hexdigest() != info["sha256"]:
                _invalid()
        if data["tables"]["codenote_site_state"]["rows"] != 1:
            _invalid()
        if "codenote_homepage" in schema and data["tables"]["codenote_homepage"]["rows"] != 1:
            _invalid()
        return {"format": data["format"], "created": created.strftime("%Y-%m-%d %H:%M:%S"),
                "nextId": data["nextId"],
                "counts": {name: info["rows"] for name, info in data["tables"].items()}}


def _validate_files(db, area):
    files = sql.Identifier(f"codenote_{area}_files")
    chunks = sql.Identifier(f"codenote_{area}_chunks")
    # A cycle, a child of a file or an over-deep path cannot be reached from a root.
    bad_path = db.execute(sql.SQL("""
        WITH RECURSIVE tree AS (
            SELECT id, is_folder, 1 AS depth FROM {files} WHERE parent_id IS NULL
            UNION ALL
            SELECT f.id, f.is_folder, t.depth + 1
            FROM {files} f JOIN tree t ON t.id = f.parent_id
            WHERE t.is_folder AND t.depth < %s
        )
        SELECT 1 FROM {files} f LEFT JOIN tree t ON t.id = f.id
        WHERE t.id IS NULL OR (f.is_folder AND f.size_bytes <> 0)
        UNION ALL
        -- Older partner files may share a root name, but folders cannot.
        SELECT 1 FROM {files} WHERE parent_id IS NULL
        GROUP BY filename HAVING BOOL_OR(is_folder) AND COUNT(*) > 1
        LIMIT 1
    """).format(files=files), (MAX_DEPTH,)).fetchone()
    if bad_path:
        _invalid()
    for row in db.execute(sql.SQL("SELECT filename FROM {}").format(files)).fetchall():
        try:
            name = filename_for_upload(row["filename"])
        except HTTPException:
            _invalid()
        if name != row["filename"]:
            _invalid()
    # Each (file_id, part) is unique. Only the final part can be shorter than CHUNK_SIZE.
    bad_file = db.execute(sql.SQL("""
        SELECT f.id FROM {files} f
        LEFT JOIN {chunks} c ON f.id = c.file_id
        GROUP BY f.id HAVING f.size_bytes <> COALESCE(SUM(octet_length(c.content)), 0)
            OR BOOL_OR(octet_length(c.content) = 0 OR
                       octet_length(c.content) <> LEAST(%s, f.size_bytes - c.part::bigint * %s))
        LIMIT 1
    """).format(files=files, chunks=chunks), (CHUNK_SIZE, CHUNK_SIZE)).fetchone()
    if bad_file:
        _invalid()


def restore_zip(source, preview):
    # PostgreSQL rolls back TRUNCATE, data writes and identity restart together.
    with ZipFile(source) as archive, database.connect() as db:
        db.execute("SET LOCAL lock_timeout = '10s'")
        db.execute("SELECT pg_advisory_xact_lock(680549132)")
        _check_schema(db)
        # Leave current data intact for features absent in older archives.
        schema = SCHEMAS[preview["format"]]
        tables = sql.SQL(", ").join(map(sql.Identifier, schema))
        db.execute(sql.SQL("LOCK TABLE {} IN ACCESS EXCLUSIVE MODE").format(tables))
        next_id = max(_next_id(db), preview["nextId"])
        db.execute(sql.SQL("TRUNCATE TABLE {}").format(tables))
        # v1/v2 partner files omit parent_id and is_folder, so they default to root files.
        for table, columns in schema.items():
            with archive.open(_member(table)) as src, db.cursor() as cursor:
                with cursor.copy(_copy_command(table, columns, exporting=False)) as target:
                    for chunk in iter(lambda: src.read(BLOCK), b""):
                        target.write(chunk)
            if _count(db, table) != preview["counts"][table]:
                _invalid()
        for item in db.execute("SELECT product FROM codenote_key_catalog").fetchall():
            Product.model_validate(item["product"]).content()
        _validate_files(db, "partner")
        if "codenote_phone_files" in schema:
            _validate_files(db, "phone")
        if "codenote_homepage" in schema:
            homepage.validate_restore(db)
        next_id = max(_next_id(db), next_id)
        db.execute(sql.SQL("ALTER TABLE codenote_key_catalog ALTER COLUMN id RESTART WITH {}")
                   .format(sql.Literal(next_id)))


# Upload in small requests. Keep one anonymous, short-lived file per authenticated
# session so confirmation always applies to the exact archive that was inspected.
_pending = {}
_guard = threading.Lock()


def _expire(owner, token):
    with _guard:
        current = _pending.get(owner)
        if current and current[0] == token:
            _pending.pop(owner)[1].close()


def _take(owner, token):
    with _guard:
        current = _pending.get(owner)
        if token and (not current or not secrets.compare_digest(current[0], token)):
            raise HTTPException(409, "복구 요청이 만료되었습니다. ZIP을 다시 선택해 주세요.")
        if current:
            _pending.pop(owner)
            current[3].cancel()
            if token:
                return current[1], current[2]
            current[1].close()
    return TemporaryFile(), None


def _keep(owner, source, preview):
    token = secrets.token_urlsafe(32)
    timer = threading.Timer(600, _expire, args=(owner, token))
    timer.daemon = True
    with _guard:
        if owner in _pending:
            raise HTTPException(409, "새 복구 요청이 있습니다. ZIP을 다시 선택해 주세요.")
        _pending[owner] = (token, source, preview, timer)
        timer.start()
    return token


def _receive(owner, token, offset, last, block):
    source, preview = _take(owner, token)
    try:
        if preview or source.tell() != offset or offset + len(block) > MAX_ARCHIVE + 65536:
            _invalid()
        source.write(block)
        if last:
            preview = inspect_zip(source)
        return {"ticket": _keep(owner, source, preview), "preview": preview}
    except BaseException:
        source.close()
        raise


ARCHIVE_ERRORS = (BadZipFile, ZlibError, ValueError, TypeError, KeyError, EOFError, OverflowError, NotImplementedError)


@router.post("/restore/upload")
async def upload(request: Request, response: Response, offset: int, last: bool):
    response.headers.update(PRIVATE)
    block = bytearray()
    async for part in request.stream():
        if len(block) + len(part) > 8 * BLOCK:
            raise HTTPException(413, "전송 단위가 너무 큽니다.")
        block.extend(part)
    if not block:
        _invalid()
    try:
        return await run_in_threadpool(_receive, request.cookies[CATALOG_SESSION_COOKIE],
            request.headers.get("X-Restore-Ticket", ""), offset, last, block)
    except ARCHIVE_ERRORS:
        _invalid()


@router.post("/restore")
def finish_restore(request: Request, response: Response, confirm: bool):
    response.headers.update(PRIVATE)
    ticket = request.headers.get("X-Restore-Ticket")
    if not ticket:
        _invalid()
    source, preview = _take(request.cookies[CATALOG_SESSION_COOKIE], ticket)
    with source:
        if not confirm:
            return {"restored": False}
        if not preview:
            _invalid()
        try:
            restore_zip(source, preview)
        except ARCHIVE_ERRORS:
            _invalid()
        except psycopg.Error:
            raise HTTPException(409, "DB 복구에 실패했습니다. 백업 파일과 DB 상태를 확인해 주세요.") from None
    return {"restored": True}
