import os
import unicodedata
from io import BytesIO
from pathlib import Path
from urllib.parse import quote, urlencode
from zipfile import ZIP_DEFLATED, ZipFile

import homepage

from fastapi import HTTPException
from fastapi.responses import FileResponse, Response
from fastapi.templating import Jinja2Templates

DOWNLOAD_DIR = Path(__file__).resolve().parent / "download"
STORE_FOLDER = "매장자료"
ROOT_LABEL = "본사자료"
ROUTE = "/staff/store-materials"
HEADERS = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
templates = Jinja2Templates(directory=str(Path(__file__).resolve().parent / "templates"))


def normalized(name):
    return unicodedata.normalize("NFC", name)


def file_tree():
    # macOS and Linux can store the same Korean name using different Unicode forms.
    root = next((p for p in DOWNLOAD_DIR.iterdir() if normalized(p.name) == STORE_FOLDER
                 and not p.is_symlink() and p.is_dir()), None)
    entries = {}
    if root is None:
        return entries
    for directory, dirs, files in os.walk(root):
        base = Path(directory)
        dirs[:] = [d for d in dirs if not d.startswith(".") and not (base / d).is_symlink()
                   and normalized(d) != "인증키목록"]
        for name in dirs + files:
            item = base / name
            if name.startswith(".") or item.is_symlink() or not (item.is_file() or item.is_dir()):
                continue
            path = normalized(item.relative_to(root).as_posix())
            if path in entries:
                raise HTTPException(409, "본사자료에 이름이 같은 항목이 두 개 있습니다.")
            entries[path] = item
    return entries


def _params(path, archive):
    params = {"path": path} if path else {}
    if archive:
        params["archive"] = "true"
    return params


def login_link(path="", archive=False):
    return "/?" + urlencode({"staff": "hq-auth", **_params(path, archive)})


def link(path, archive=False):
    params = _params(path, archive)
    return ROUTE + ("?" + urlencode(params) if params else "")


def folder_zip(entries, prefix, title):
    result = BytesIO()
    with ZipFile(result, "w", ZIP_DEFLATED) as output:
        output.writestr(title + "/", b"")
        for name, file in entries.items():
            if name.startswith(prefix):
                output.write(file, title + "/" + name[len(prefix):])
    filename = quote(title + ".zip", safe="")
    return Response(result.getvalue(), media_type="application/zip", headers={
        **HEADERS, "Content-Disposition": f"attachment; filename*=UTF-8''{filename}",
    })


def browse(request, path, archive):
    path = normalized(path)
    parts = path.split("/") if path else []
    if any(not part or part.startswith(".") or "\\" in part for part in parts):
        raise HTTPException(404, "자료를 찾을 수 없습니다.")
    entries = file_tree()
    if path:
        target = entries.get(path)
        if target is None:
            raise HTTPException(404, "자료를 찾을 수 없습니다.")
        if target.is_file():
            if archive:
                raise HTTPException(404, "폴더를 찾을 수 없습니다.")
            return FileResponse(target, filename=parts[-1], media_type="application/octet-stream",
                                headers=HEADERS)

    prefix = path + "/" if path else ""
    title = parts[-1] if parts else ROOT_LABEL
    if archive:
        return folder_zip(entries, prefix, title)
    items = []
    for name, file in entries.items():
        parent, _, leaf = name.rpartition("/")
        if parent == path:
            items.append({"name": leaf, "url": link(name), "folder": file.is_dir()})
    items.sort(key=lambda item: (not item["folder"], item["name"].casefold()))
    crumbs = [(ROOT_LABEL, link(""))]
    crumbs.extend((part, link("/".join(parts[:i]))) for i, part in enumerate(parts, 1))
    html = templates.get_template("store_materials.html").render(
        request=request, title=title, items=items, crumbs=crumbs, zip_url=link(path, True))
    return Response(homepage.public_html("store_materials", html), media_type="text/html", headers=HEADERS)
