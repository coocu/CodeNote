import os
import unicodedata
from functools import lru_cache
from io import BytesIO
from pathlib import Path
from urllib.parse import quote, urlencode
from zipfile import ZipFile

from cryptography.fernet import Fernet, InvalidToken
from fastapi import HTTPException
from fastapi.responses import Response
from fastapi.templating import Jinja2Templates

BUNDLE = Path(__file__).resolve().parent / "resources/store-materials.enc"
KEY_FILE = Path.home() / "Library/Application Support/CodeNote/store-materials-key.txt"
ADMIN_FOLDER = "인증키목록"
ROUTE = "/staff/store-materials"
HEADERS = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
templates = Jinja2Templates(directory=str(Path(__file__).resolve().parent / "templates"))


@lru_cache(maxsize=1)
def archive_bytes():
    try:
        key = os.environ.get("STORE_MATERIALS_KEY")
        if not key and not os.environ.get("RENDER"):
            key = KEY_FILE.read_text(encoding="ascii")
        return Fernet((key or "").strip().encode("ascii")).decrypt(BUNDLE.read_bytes())
    except (ValueError, OSError, InvalidToken) as exc:
        raise HTTPException(503, "매장 자료 저장소 연결을 확인해 주세요.") from exc


def restricted(path):
    return path.split("/", 1)[0] == ADMIN_FOLDER


def link(path, archive=False):
    params = {"path": path} if path else {}
    if archive:
        params["archive"] = "true"
    return ROUTE + ("?" + urlencode(params) if params else "")


def attachment(data, filename, media):
    return Response(data, media_type=media, headers={
        **HEADERS, "Content-Disposition": "attachment; filename*=UTF-8''" + quote(filename, safe=""),
    })


def folder_zip(source, prefix, folder_name, admin):
    result = BytesIO()
    with ZipFile(result, "w") as output:
        output.writestr(folder_name + "/", b"")
        for info in source.infolist():
            name = info.filename
            if not name.startswith(prefix) or name == prefix or (restricted(name) and not admin):
                continue
            output.writestr(folder_name + "/" + name[len(prefix):], source.read(info),
                            compress_type=info.compress_type)
    return attachment(result.getvalue(), folder_name + ".zip", "application/zip")


def browse(request, path, archive, admin):
    path = unicodedata.normalize("NFC", path)
    parts = path.split("/") if path else []
    if any(not part or part.startswith(".") or "\\" in part for part in parts):
        raise HTTPException(404, "자료를 찾을 수 없습니다.")
    if restricted(path) and not admin:
        if archive or len(parts) > 1:
            raise HTTPException(403, "관리자 인증이 필요합니다.", headers=HEADERS)
        return templates.TemplateResponse(request=request, name="store_materials.html", headers=HEADERS,
                                          context={"locked": True, "title": ADMIN_FOLDER})
    with ZipFile(BytesIO(archive_bytes())) as source:
        names = set(source.namelist())
        if path in names and not archive:
            return attachment(source.read(path), parts[-1], "application/octet-stream")
        prefix = path + "/" if path else ""
        if prefix and prefix not in names:
            raise HTTPException(404, "폴더를 찾을 수 없습니다.")
        title = parts[-1] if parts else "매장 자료"
        if archive:
            return folder_zip(source, prefix, title, admin)
        items = []
        for name in names:
            if not name.startswith(prefix) or name == prefix:
                continue
            child = name[len(prefix):].rstrip("/")
            if "/" in child:
                continue
            full_path = prefix + child
            items.append({"name": child, "url": link(full_path), "folder": name.endswith("/"),
                          "locked": restricted(full_path) and not admin})
        items.sort(key=lambda item: (not item["folder"], item["name"].casefold()))
        crumbs = [("매장 자료", link(""))]
        crumbs.extend((part, link("/".join(parts[:i]))) for i, part in enumerate(parts, 1))
        return templates.TemplateResponse(request=request, name="store_materials.html", headers=HEADERS,
                                          context={"title": title, "items": items, "crumbs": crumbs,
                                                   "zip_url": link(path, True), "locked": False})
