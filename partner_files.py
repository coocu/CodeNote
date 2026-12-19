"""Folder-aware downloads for two private areas, each with its own tables and permissions."""
import unicodedata
from collections import defaultdict
from pathlib import PurePosixPath
from tempfile import SpooledTemporaryFile
from urllib.parse import quote
from uuid import UUID, uuid4
from zipfile import ZIP_STORED, ZipFile

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import StreamingResponse
from psycopg import sql
from pydantic import BaseModel, Field
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import UploadFile

import database
from staff_sessions import (StaffSession, require_partner, require_partner_manager,
                            require_phone, require_phone_manager)


PRIVATE = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
CHUNK_SIZE = 1024 * 1024
MAX_DEPTH = 64


def filename_for_upload(raw):
    name = unicodedata.normalize("NFC", (raw or "").strip())
    if (not name or name in {".", ".."} or any(c in name for c in "/\\:")
            or any(unicodedata.category(c) in {"Cc", "Cs"} for c in name)
            or len(name.encode("utf-8")) > 255):
        raise HTTPException(400, "파일 이름을 확인해 주세요.")
    return name


def path_parts(raw):
    if not isinstance(raw, str) or raw.count("/") >= MAX_DEPTH:
        raise HTTPException(400, "폴더 경로를 확인해 주세요.")
    # Validate each component before joining. Never resolve an absolute path or '..'.
    return [filename_for_upload(name) for name in raw.split("/")]


class Selection(BaseModel):
    ids: list[UUID] = Field(min_length=1)


class Folder(BaseModel):
    path: str
    parent_id: UUID | None = None


def numbered_name(name, number):
    path = PurePosixPath(name)
    suffix = f" ({number}){path.suffix}"
    if len(suffix.encode()) >= 255:
        suffix = f" ({number})"
    stem = path.stem.encode()[:255 - len(suffix.encode())].decode(errors="ignore")
    return filename_for_upload(stem + suffix)


def archive_name(name, used):
    candidate = name
    index = 2
    while candidate.casefold() in used:
        candidate = numbered_name(name, index)
        index += 1
    used.add(candidate.casefold())
    return candidate


def file_router(area, label, require_reader, require_manager):
    # Both routes are bound at startup. No request data selects the storage area.
    router = APIRouter(prefix=f"/api/{area}")
    files_table = sql.Identifier(f"codenote_{area}_files")
    chunks_table = sql.Identifier(f"codenote_{area}_chunks")

    def query(statement):
        return sql.SQL(statement).format(files=files_table, chunks=chunks_table)

    def breadcrumbs(db, parent_id):
        if parent_id is None:
            return []
        # Keep the selected folder in place until listing or inserting its children finishes.
        rows = db.execute(query("""
            WITH RECURSIVE trail AS (
                SELECT id, parent_id, 1 AS depth FROM {files}
                WHERE id = %s AND is_folder
                UNION ALL
                SELECT p.id, p.parent_id, t.depth + 1
                FROM {files} p JOIN trail t ON p.id = t.parent_id
                WHERE p.is_folder AND t.depth < %s
            )
            SELECT p.id, p.filename, p.parent_id
            FROM trail t JOIN {files} p ON p.id = t.id
            ORDER BY t.depth DESC FOR KEY SHARE OF p
        """), (parent_id, MAX_DEPTH)).fetchall()
        if not rows or rows[0]["parent_id"] is not None or rows[-1]["id"] != parent_id:
            raise HTTPException(404, "폴더를 찾을 수 없습니다.")
        return [{"id": row["id"], "filename": row["filename"]} for row in rows]

    @router.get("/files")
    def list_files(response: Response, parent_id: UUID | None = None,
                   session: StaffSession = Depends(require_reader)):
        response.headers.update(PRIVATE)
        with database.connect() as db:
            trail = breadcrumbs(db, parent_id)
            rows = db.execute(query("""
                SELECT id, filename, is_folder, size_bytes, uploaded_at FROM {files}
                WHERE parent_id IS NOT DISTINCT FROM %s::uuid
                ORDER BY is_folder DESC, filename, id
            """), (parent_id,)).fetchall()
        return {"files": rows, "breadcrumbs": trail, "canUpload": session.manager, "canDelete": session.manager}

    def insert_entry(db, parent_id, name, is_folder, size=0):
        # Legacy partner files can share a root name, so a unique index there
        # would break existing databases. Serialize only competing new root names.
        if area == "partner" and parent_id is None:
            db.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 1))", (name,))
            if db.execute("""SELECT 1 FROM codenote_partner_files
                             WHERE parent_id IS NULL AND filename = %s LIMIT 1""", (name,)).fetchone():
                return None
        return db.execute(query("""
            INSERT INTO {files} (id, parent_id, filename, is_folder, size_bytes)
            VALUES (%s, %s, %s, %s, %s) ON CONFLICT DO NOTHING
            RETURNING id, filename, is_folder, size_bytes, uploaded_at
        """), (uuid4(), parent_id, name, is_folder, size)).fetchone()

    def ensure_folders(db, parent_id, parts, *, for_file=False):
        if len(breadcrumbs(db, parent_id)) + len(parts) + int(for_file) > MAX_DEPTH:
            raise HTTPException(400, f"파일을 포함해 최대 {MAX_DEPTH}단계까지 저장할 수 있습니다.")
        folder = None
        for name in parts:
            folder = insert_entry(db, parent_id, name, True)
            if folder is None:
                folder = db.execute(query("""
                    SELECT id, filename, is_folder, size_bytes, uploaded_at FROM {files}
                    WHERE parent_id IS NOT DISTINCT FROM %s::uuid AND filename = %s
                    ORDER BY is_folder DESC LIMIT 1 FOR KEY SHARE
                """), (parent_id, name)).fetchone()
                if not folder:
                    raise HTTPException(409, "폴더 목록이 변경되었습니다. 다시 시도해 주세요.")
                if not folder["is_folder"]:
                    raise HTTPException(409, f"‘{name}’ 이름의 파일이 있어 폴더를 만들 수 없습니다.")
            parent_id = folder["id"]
        return folder

    @router.post("/folders", dependencies=[Depends(require_manager)], status_code=201)
    def create_folder(folder: Folder, response: Response):
        response.headers.update(PRIVATE)
        parts = path_parts(folder.path)
        with database.connect() as db:
            return ensure_folders(db, folder.parent_id, parts)

    def save_file(upload, parent_id, parts):
        with database.connect() as db:
            folder = ensure_folders(db, parent_id, parts[:-1], for_file=True)
            if folder:
                parent_id = folder["id"]
            original = parts[-1]
            saved = insert_entry(db, parent_id, original, False, upload.size)
            number = 2
            while not saved:
                saved = insert_entry(db, parent_id, numbered_name(original, number), False, upload.size)
                number += 1
            if upload.size:
                with db.cursor() as cursor:
                    chunks = iter(lambda: upload.file.read(CHUNK_SIZE), b"")
                    cursor.executemany(query("""
                        INSERT INTO {chunks} (file_id, part, content) VALUES (%s, %s, %s)
                    """), ((saved["id"], index, chunk) for index, chunk in enumerate(chunks)))
        return saved

    @router.post("/files", dependencies=[Depends(require_manager)], status_code=201)
    async def upload_file(request: Request, response: Response):
        # Run authentication before parsing the multipart body or spooling any file.
        response.headers.update(PRIVATE)
        async with request.form(max_files=1, max_fields=2) as form:
            upload = form.get("file")
            if not isinstance(upload, UploadFile):
                raise HTTPException(400, "파일을 선택해 주세요.")
            try:
                parent_id = UUID(form["parent_id"]) if form.get("parent_id") else None
            except ValueError:
                raise HTTPException(400, "대상 폴더를 확인해 주세요.") from None
            # Directory uploads can send the relative path as the multipart filename.
            path = form.get("path")
            parts = path_parts(path) if path is not None else [filename_for_upload(upload.filename)]
            if path is not None and upload.filename != path and filename_for_upload(upload.filename) != parts[-1]:
                raise HTTPException(400, "파일 이름과 경로가 일치하지 않습니다.")
            return await run_in_threadpool(save_file, upload, parent_id, parts)

    @router.post("/delete", dependencies=[Depends(require_manager)])
    def delete_files(selection: Selection, response: Response):
        response.headers.update(PRIVATE)
        ids = list(dict.fromkeys(selection.ids))
        with database.connect() as db:
            # The two foreign keys cascade to all descendants and their contents.
            deleted = db.execute(query("""
                DELETE FROM {files} WHERE id = ANY(%s::uuid[])
            """), (ids,)).rowcount
            if deleted != len(ids):
                raise HTTPException(409, "파일 목록이 변경되었습니다. 다시 선택해 주세요.")
        return {"deleted": deleted}

    def copy_content(db, row, output):
        size = 0
        with db.cursor(name="file_content") as cursor:
            cursor.itersize = 2
            cursor.execute(query("""
                SELECT content FROM {chunks} WHERE file_id = %s ORDER BY part
            """), (row["id"],))
            for part in cursor:
                size += output.write(part["content"])
        if size != row["size_bytes"]:
            raise HTTPException(500, "파일을 불러오지 못했습니다.")

    def write_archive(db, output, files, ids):
        children = defaultdict(list)
        for item in files.values():
            children[item["parent_id"]].append(item)
        # If both a folder and one of its descendants were selected, include it once.
        roots = [files[key] for key in ids if files[key]["parent_id"] not in files]

        def write_level(entries, prefix="", depth=1):
            used = set()
            for item in entries:
                if depth > MAX_DEPTH:
                    raise HTTPException(400, "폴더 경로를 확인해 주세요.")
                name = prefix + archive_name(filename_for_upload(item["filename"]), used)
                if item["is_folder"]:
                    archive.writestr(name + "/", b"")
                    write_level(children[item["id"]], name + "/", depth + 1)
                else:
                    with archive.open(name, "w", force_zip64=item["size_bytes"] >= 2**31 - 1) as target:
                        copy_content(db, item, target)

        with ZipFile(output, "w", compression=ZIP_STORED) as archive:
            write_level(roots)

    @router.post("/download", dependencies=[Depends(require_reader)])
    def download_files(selection: Selection):
        ids = list(dict.fromkeys(selection.ids))
        output = SpooledTemporaryFile(max_size=4 * CHUNK_SIZE)
        try:
            with database.connect() as db:
                # Use a single snapshot for the tree and its chunks, even during deletion.
                db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
                rows = db.execute(query("""
                    WITH RECURSIVE tree AS (
                        SELECT id, parent_id, filename, is_folder, size_bytes
                        FROM {files} WHERE id = ANY(%s::uuid[])
                        UNION
                        SELECT p.id, p.parent_id, p.filename, p.is_folder, p.size_bytes
                        FROM {files} p JOIN tree t ON p.parent_id = t.id
                        WHERE t.is_folder
                    )
                    SELECT * FROM tree ORDER BY filename, id
                """), (ids,)).fetchall()
                files = {row["id"]: row for row in rows}
                if any(key not in files for key in ids):
                    raise HTTPException(404, "파일 또는 폴더를 찾을 수 없습니다.")
                first = files[ids[0]]
                if len(ids) == 1 and not first["is_folder"]:
                    filename = filename_for_upload(first["filename"])
                    media_type = "application/octet-stream"
                    copy_content(db, first, output)
                else:
                    title = filename_for_upload(first["filename"]) if len(ids) == 1 else f"코드노트 {label} 자료"
                    filename = title.encode()[:251].decode(errors="ignore") + ".zip"
                    media_type = "application/zip"
                    write_archive(db, output, files, ids)
            size = output.tell()
            output.seek(0)
            return StreamingResponse(
                iter(lambda: output.read(256 * 1024), b""), media_type=media_type,
                headers={**PRIVATE, "Content-Length": str(size),
                         "Content-Disposition": f"attachment; filename*=UTF-8''{quote(filename, safe='')}"},
                background=BackgroundTask(output.close),
            )
        except BaseException:
            output.close()
            raise

    return router


router = file_router("partner", "협력사", require_partner, require_partner_manager)
phone_router = file_router("phone", "스마트폰 매니저", require_phone, require_phone_manager)
