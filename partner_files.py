"""Private partner downloads. Uploaded content never enters the static site."""
import unicodedata
from pathlib import PurePosixPath
from tempfile import SpooledTemporaryFile
from urllib.parse import quote
from uuid import UUID, uuid4
from zipfile import ZIP_STORED, ZipFile

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool
from starlette.datastructures import UploadFile

import database
from staff_sessions import StaffSession, require_partner, require_partner_manager

router = APIRouter(prefix="/api/partner")
PRIVATE = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
CHUNK_SIZE = 1024 * 1024


def filename_for_upload(raw):
    name = unicodedata.normalize("NFC", (raw or "").strip())
    if (not name or name in {".", ".."} or any(c in name for c in "/\\:")
            or any(unicodedata.category(c) in {"Cc", "Cs"} for c in name)
            or len(name.encode("utf-8")) > 255):
        raise HTTPException(400, "파일 이름을 확인해 주세요.")
    return name


def save_file(upload):
    name = filename_for_upload(upload.filename)
    file_id = uuid4()
    # Commit metadata and all parts together. An interrupted upload stays invisible.
    with database.connect() as db:
        saved = db.execute("""
            INSERT INTO codenote_partner_files (id, filename, size_bytes)
            VALUES (%s, %s, %s) RETURNING id, filename, size_bytes, uploaded_at
        """, (file_id, name, upload.size)).fetchone()
        if upload.size:
            with db.cursor() as cursor:
                chunks = iter(lambda: upload.file.read(CHUNK_SIZE), b"")
                cursor.executemany("""
                    INSERT INTO codenote_partner_chunks (file_id, part, content) VALUES (%s, %s, %s)
                """, ((file_id, index, chunk) for index, chunk in enumerate(chunks)))
    return saved


@router.post("/files", dependencies=[Depends(require_partner_manager)], status_code=201)
async def upload_file(request: Request, response: Response):
    # Authorize before parsing or spooling the multipart body.
    response.headers.update(PRIVATE)
    async with request.form(max_files=1, max_fields=0) as form:
        upload = form.get("file")
        if not isinstance(upload, UploadFile):
            raise HTTPException(400, "파일을 선택해 주세요.")
        return await run_in_threadpool(save_file, upload)


@router.get("/files")
def list_files(response: Response, session: StaffSession = Depends(require_partner)):
    response.headers.update(PRIVATE)
    with database.connect() as db:
        rows = db.execute("""
            SELECT id, filename, size_bytes, uploaded_at FROM codenote_partner_files
            ORDER BY uploaded_at DESC, id
        """).fetchall()
    return {"files": rows, "canDelete": session.manager}


class Selection(BaseModel):
    ids: list[UUID] = Field(min_length=1)


@router.post("/delete", dependencies=[Depends(require_partner_manager)])
def delete_files(selection: Selection, response: Response):
    response.headers.update(PRIVATE)
    ids = list(dict.fromkeys(selection.ids))
    with database.connect() as db:
        # The foreign key removes the corresponding chunks in the same transaction.
        deleted = db.execute("""
            DELETE FROM codenote_partner_files WHERE id = ANY(%s::uuid[])
        """, (ids,)).rowcount
        if deleted != len(ids):
            # Roll back the whole selection if another session already removed a file.
            raise HTTPException(409, "파일 목록이 변경되었습니다. 다시 선택해 주세요.")
    return {"deleted": deleted}


def copy_content(db, row, output):
    size = 0
    with db.cursor(name="partner_content") as parts:
        parts.itersize = 2
        parts.execute("""
            SELECT content FROM codenote_partner_chunks WHERE file_id = %s ORDER BY part
        """, (row["id"],))
        for part in parts:
            size += output.write(part["content"])
    if size != row["size_bytes"]:
        raise HTTPException(500, "파일을 불러오지 못했습니다.")


def archive_name(name, used):
    path = PurePosixPath(name)
    candidate = name
    index = 2
    while candidate.casefold() in used:
        candidate = f"{path.stem} ({index}){path.suffix}"
        index += 1
    used.add(candidate.casefold())
    return candidate


@router.post("/download", dependencies=[Depends(require_partner)])
def download_files(selection: Selection):
    ids = list(dict.fromkeys(selection.ids))
    output = SpooledTemporaryFile(max_size=4 * CHUNK_SIZE)
    try:
        with database.connect() as db:
            rows = db.execute("""
                SELECT id, filename, size_bytes FROM codenote_partner_files
                WHERE id = ANY(%s::uuid[]) FOR KEY SHARE
            """, (ids,)).fetchall()
            files = {row["id"]: row for row in rows}
            if len(files) != len(ids):
                raise HTTPException(404, "파일을 찾을 수 없습니다.")
            if len(ids) == 1:
                item = files[ids[0]]
                filename = item["filename"]
                media_type = "application/octet-stream"
                copy_content(db, item, output)
            else:
                filename = "코드노트 협력사 자료.zip"
                media_type = "application/zip"
                used = set()
                with ZipFile(output, "w", compression=ZIP_STORED) as archive:
                    for file_id in ids:
                        item = files[file_id]
                        name = archive_name(item["filename"], used)
                        with archive.open(name, "w", force_zip64=item["size_bytes"] >= 2**31 - 1) as target:
                            copy_content(db, item, target)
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
