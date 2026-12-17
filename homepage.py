"""Homepage editor. Store structured changes only, never templates or user HTML."""
import json
import re
from collections import Counter
from hashlib import blake2s
from io import BytesIO
from typing import Annotated
from urllib.parse import urlsplit
from uuid import UUID, uuid4

from bs4 import BeautifulSoup, NavigableString
from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, Response, UploadFile
from PIL import Image
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError, model_validator

import database

PRIVATE = {"Cache-Control": "private, no-store", "X-Frame-Options": "DENY",
           "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex"}
MEDIA = "/homepage/images/"
MAX_IMAGE = 8 * 1024 * 1024
MAX_CHANGES = 2 * 1024 * 1024
PAGES = {
    "index": "메인 화면", "recruit": "인재채용", "biketaja": "바이크타자",
    "cat_study": "고양이와 공부", "pocket_blackbox": "포켓 블랙박스",
    "appblock": "공신폰 앱", "recording": "예약 서비스", "attendance": "학원 출석 관리",
    "local_kiosk": "음식점 로컬 키오스크", "kiosk_system": "대기표 키오스크",
    "memo_print": "메모프린트", "ble_call_system": "BLE 대기 시스템",
    "store_materials": "매장 자료", "staff_forensics_links": "포렌식 자료 · 다운로드 목록",
}
Key = Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{16}$")]
FieldKey = Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{16}\.(text[0-9]+|alt|placeholder|image|href|title|aria-label|content)$")]
Text = Annotated[str, StringConstraints(max_length=20000, pattern=r"^[^\x00]*$")]


def safe_link(value):
    if not value:
        return True
    if len(value) > 2048 or re.search(r"[\s\\\x00-\x1f\x7f]", value):
        return False
    parts = urlsplit(value)
    return ((parts.scheme == "https" and bool(parts.hostname) and not parts.username)
            or parts.scheme in ("mailto", "tel") or value.startswith("#")
            or (value.startswith("/") and not value.startswith("//")))


class Patch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    values: dict[FieldKey, Text] = Field(default_factory=dict)
    added: dict[Key, list[Key]] = Field(default_factory=dict)
    order: dict[Key, list[Key]] = Field(default_factory=dict)
    deleted: list[Key] = Field(default_factory=list)

    @model_validator(mode="after")
    def check(self):
        for key, value in self.values.items():
            if key.endswith(".href") and not safe_link(value):
                raise ValueError("링크는 https://, /, #, mailto: 또는 tel: 형식으로 입력해 주세요.")
            if key.endswith(".image") and value and not re.fullmatch(MEDIA + r"[0-9a-f]{32}", value):
                raise ValueError("잘못된 이미지 경로입니다.")
        added = [key for keys in self.added.values() for key in keys]
        if len(added) > 1500 or len(added) != len(set(added)):
            raise ValueError("추가 항목 수 또는 식별자를 확인해 주세요.")
        return self


class Changes(BaseModel):
    model_config = ConfigDict(extra="forbid")
    revision: UUID
    pages: dict[str, Patch]
    notice: Text | None = None
    previousNotice: str | None = None

    @model_validator(mode="after")
    def check(self):
        if set(self.pages) - PAGES.keys():
            raise ValueError("알 수 없는 화면입니다.")
        return self

    def images(self):
        return {UUID(v.removeprefix(MEDIA)) for p in self.pages.values()
                for k, v in p.values.items() if k.endswith(".image") and v}


def image_type(content):
    if not 0 < len(content) <= MAX_IMAGE:
        raise ValueError("이미지는 한 장에 8MB까지 등록할 수 있습니다.")
    try:
        with Image.open(BytesIO(content), formats=["JPEG", "PNG", "WEBP"]) as img:
            if img.width * img.height > 24000000 or getattr(img, "is_animated", False):
                raise ValueError
            mime = Image.MIME[img.format]
            img.verify()
        with Image.open(BytesIO(content)) as img:
            img.load()
        return mime
    except (OSError, KeyError, SyntaxError, ValueError, Image.DecompressionBombError) as exc:
        raise ValueError("24MP 이하의 JPG, PNG, WebP 이미지를 선택해 주세요.") from exc


def validate_restore(db):
    row = db.execute("SELECT revision, pages FROM codenote_homepage WHERE id=1").fetchone()
    if not row or len(json.dumps(row["pages"], ensure_ascii=False).encode()) > MAX_CHANGES:
        raise ValueError("잘못된 홈페이지 데이터")
    expected = Changes.model_validate(row).images()
    ids = {UUID(str(r["id"])) for r in db.execute("SELECT id FROM codenote_homepage_images").fetchall()}
    if ids != expected:
        raise ValueError("이미지 목록 불일치")
    for key in ids:
        item = db.execute("SELECT mime, content FROM codenote_homepage_images WHERE id=%s", (key,)).fetchone()
        if image_type(bytes(item["content"])) != item["mime"]:
            raise ValueError("이미지 형식 불일치")
    db.execute("UPDATE codenote_homepage SET revision=%s WHERE id=1", (uuid4(),))


def _key(path):
    return blake2s(path.encode(), digest_size=8).hexdigest()


def _group(tag):
    classes = set(tag.get("class", []))
    if tag.name == "tbody":
        return "row"
    if tag.name in ("ul", "ol") and not tag.get("id"):
        return "list"
    if classes & {"hero-badges", "card-badges"}:
        return "badge"
    if "home-actions" in classes:
        return "menu"
    if classes & {"staff-resource-grid", "project-grid", "hub-selector", "feature-grid",
                  "security-policy-grid", "forensic-grid", "staff-menu-grid", "forensic-price-cta"}:
        return "card"
    if tag.name == "main" or "home-modal-panel" in classes or "recruit-modal-panel" in classes:
        return "section"
    return None


def _new_item(doc, group, kind):
    def element(name, text="", **attrs):
        tag = doc.new_tag(name, attrs=attrs)
        if text:
            tag.string = text
        return tag

    if kind == "row":
        row = element("tr")
        count = max((sum(int(c.get("colspan", 1)) for c in r.find_all(["td", "th"], recursive=False))
                     for r in group.find_all("tr", recursive=False)), default=2)
        for i in range(count):
            row.append(element("td", "새 항목" if i == 0 else "문의"))
        return row
    if kind in ("badge", "list"):
        return element("span" if kind == "badge" else "li", "새 항목")
    if kind == "section":
        item = element("section", **{"class": ["cn-added-section"]})
        item.append(element("h3", "새 섹션"))
        item.append(element("p", "설명을 입력하세요."))
    else:
        style = "home-action-card" if kind == "menu" else "cn-added-card"
        if "staff-resource-grid" in group.get("class", []):
            style = "staff-resource-card"
        item = element("a", href="#", rel="noopener noreferrer", **{"class": [style]})
        if kind == "menu":
            item.append(element("span", "＋", **{"class": ["action-no"]}))
        item.append(element("strong", "새 항목"))
        item.append(element("small", "설명을 입력하세요."))
    return item


EXTRA_CSS = """
.cn-added-section,.cn-added-card{display:grid;gap:10px;margin:12px 0;padding:24px;border:1px solid #dae3ef;
border-radius:20px;background:white;color:#1d2c46;overflow-wrap:anywhere;text-align:left;text-decoration:none}
.cn-added-section>*{margin:0}.cn-added-card{align-content:center;margin:0}
.cn-added-card small,.cn-added-section p{color:#526581;font-size:15px;line-height:1.7}
"""
SKIP = {"style", "script", "svg", "noscript", "template", "iframe", "source", "link"}


def render(html, page, patch, editing=False):
    """Assign keys before inserting and moving items. Each popup has its own namespace."""
    fragment = page == "staff_forensics_links"
    if fragment:
        html = '<!DOCTYPE html><html><body><div class="staff-resource-grid">' + html + '</div></body></html>'
    doc = BeautifulSoup(html, "html.parser")
    fields = {}
    deleted = set(patch.deleted)

    def field(tag, key, attr, original):
        name = key + "." + attr
        if editing:
            tag["data-cne"] = key
            fields[name] = original
        return patch.values.get(name, original)

    def visit(tag, key, new=False):
        if page == "store_materials" and tag.name != "[document]" and not tag.has_attr("data-material-label"):
            for child in tag.find_all(True, recursive=False):
                if child.name not in SKIP:
                    visit(child, _key(page + "/" + child.get("data-material-label", "")))
            return
        # No editing of authentication, form actions or protected download destinations.
        for attr in ("alt", "placeholder", "title", "aria-label"):
            if tag.has_attr(attr):
                tag[attr] = field(tag, key, attr, tag[attr])
        if tag.name == "meta" and (tag.get("name") == "description" or
                tag.get("property") in ("og:title", "og:description", "og:site_name")):
            tag["content"] = field(tag, key, "content", tag.get("content", ""))
        href = tag.get("href", "")
        if tag.name == "a" and (new or (not fragment and
                href.startswith(("https://", "mailto:", "tel:")) and not tag.find("img")
                and not tag.find_parent(attrs={"data-modal-panel": re.compile(r"^staff-")}))):
            value = field(tag, key, "href", href)
            if value:
                tag["href"] = value
            else:
                tag.attrs.pop("href", None)
        if tag.name == "img":
            src = field(tag, key, "image", tag.get("src", ""))
            if key + ".image" in patch.values:
                if src:
                    tag["src"] = src
                    tag.attrs.pop("srcset", None)
                    picture = tag.find_parent("picture")
                    if picture:
                        for source in picture.find_all("source"):
                            source.decompose()
                    anchor = tag.find_parent("a")
                    if anchor and anchor.get("href", "").startswith("/static/"):
                        anchor["href"] = src
                else:
                    tag["style"] = "display:none!important"
        index = 0
        for node in list(tag.contents):
            if type(node) is not NavigableString or not node.strip():
                continue
            raw = str(node)
            initial = raw.strip()
            value = field(tag, key, "text" + str(index), initial)
            index += 1
            if not value.strip() and (tag.get("data-modal-target") in ("contact-menu", "contact-admin-auth")
                    or tag.get("id") in ("recruit-admin-confirm", "homepage-edit-menu")):
                value = initial
            if value != initial:
                before = raw[:len(raw) - len(raw.lstrip())]
                after = raw[len(raw.rstrip()):]
                node.replace_with(NavigableString(before + (value or ("\u200b" if editing else "")) + after))
                if "\n" in value:
                    tag["style"] = tag.get("style", "") + ";white-space:pre-line"
        kind = _group(tag)
        if kind and editing:
            tag["data-group"] = key
            tag["data-kind"] = kind
        counts = Counter()
        members = {}
        for child in tag.find_all(True, recursive=False):
            if child.name in SKIP:
                continue
            anchor = child.get("data-modal-panel") or child.get("data-recruit-modal-panel") or child.get("id")
            anchor = anchor or child.get("data-content-key")
            token = child.name + "." + next(iter(child.get("class", [])), "")
            # A row keeps its overrides when another item is inserted above it.
            if kind == "row" and child.td:
                token += ":" + child.td.get_text(strip=True)
            if child.get("data-modal-target") or child.get("data-feedback"):
                token += ":" + (child.get("data-modal-target") or child["data-feedback"])
            counts[token] += 1
            ident = _key(page + "#" + anchor if anchor else f"{key}/{token}/{counts[token]}")
            if kind and (kind != "section" or child.name in ("section", "article") or
                         "price-grid-two" in child.get("class", [])):
                members[ident] = child
            visit(child, ident)
        if not kind:
            return
        for ident in patch.added.get(key, []):
            if ident in members:
                continue
            node = _new_item(doc, tag, kind)
            tag.append(node)
            members[ident] = node
            visit(node, ident, new=True)
        if key in patch.order:
            # Exchange only the member slots, keeping any fixed controls in place.
            slots = []
            for node in members.values():
                slot = doc.new_tag("cn-slot")
                node.replace_with(slot)
                slots.append(slot)
            order = dict.fromkeys([*patch.order[key], *members])
            for slot, node in zip(slots, (members[k] for k in order if k in members)):
                slot.replace_with(node)
        for ident, node in members.items():
            if editing:
                node["data-item"] = ident
            if ident in deleted:
                if editing:
                    node["data-removed"] = ""
                if editing or node.get("id") or node.find(id=True):
                    node["style"] = "display:none!important"
                else:
                    node.decompose()

    visit(doc, _key(page))
    if doc.head and patch.added:
        style = doc.new_tag("style")
        style.string = EXTRA_CSS
        doc.head.append(style)
    if not editing:
        return doc.body.div.decode_contents() if fragment else str(doc)
    for unsafe in doc.select("script, iframe, object, embed, link[rel=preload], link[rel=preconnect]"):
        unsafe.decompose()
    return {"html": str(doc), "fields": fields}


def public_html(page, html):
    with database.connect() as db:
        row = db.execute("SELECT pages -> %s::text AS patch FROM codenote_homepage WHERE id=1",
                         (page,)).fetchone()
    if not row or not row["patch"]:
        return html
    return render(html, page, Patch.model_validate(row["patch"]))


def save_changes(changes, images):
    pages = {name: p.model_dump(exclude_defaults=True) for name, p in changes.pages.items()
             if p.model_dump(exclude_defaults=True)}
    content = json.dumps(pages, ensure_ascii=False)
    if len(content.encode()) > MAX_CHANGES:
        raise HTTPException(413, "저장할 내용이 너무 큽니다.")
    required = changes.images()
    with database.connect() as db:
        revision = uuid4()
        result = db.execute("""
            UPDATE codenote_homepage SET pages=%s::jsonb, revision=%s
            WHERE id=1 AND revision=%s RETURNING revision
        """, (content, revision, changes.revision)).fetchone()
        if not result:
            raise HTTPException(409, "다른 창에서 변경되었습니다. 새로고침 후 확인해 주세요.")
        if changes.notice is not None:
            if not db.execute("""UPDATE codenote_site_state SET notice_content=%s
                    WHERE id=1 AND notice_content=%s RETURNING id""",
                    (changes.notice, changes.previousNotice)).fetchone():
                raise HTTPException(409, "공지 내용이 변경되었습니다. 새로고침 후 확인해 주세요.")
        existing = {UUID(str(r["id"])) for r in db.execute("SELECT id FROM codenote_homepage_images").fetchall()}
        if required - existing != set(images):
            raise HTTPException(422, "교체할 이미지를 다시 선택해 주세요.")
        for key, (mime, data) in images.items():
            db.execute("INSERT INTO codenote_homepage_images (id,mime,content) VALUES (%s,%s,%s)", (key, mime, data))
        for key in existing - required:
            db.execute("DELETE FROM codenote_homepage_images WHERE id=%s", (key,))
    return {"revision": str(revision)}


def install(app, templates, guard, views):
    router = APIRouter(dependencies=[Depends(guard)], include_in_schema=False)

    @router.get("/admin/homepage")
    def editor(request: Request):
        return templates.TemplateResponse(request=request, name="homepage_editor.html",
                                          context={"pages": PAGES}, headers=PRIVATE)

    @router.get("/api/homepage")
    def content(response: Response):
        response.headers.update(PRIVATE)
        with database.connect() as db:
            return db.execute("""SELECT h.revision, h.pages, s.notice_content AS notice
                FROM codenote_homepage h JOIN codenote_site_state s ON s.id=h.id WHERE h.id=1""").fetchone()

    @router.post("/api/homepage/preview/{page}")
    def preview(request: Request, page: str, patch: Patch, response: Response):
        response.headers.update(PRIVATE)
        if page == "staff_forensics_links":
            html = templates.get_template("staff_forensics_links.html").render()
        elif page == "store_materials":
            html = templates.get_template("store_materials.html").render(
                request=request, title="매장 자료", items=[{"name":"폴더 예시", "url":"#", "folder":True},
                {"name":"파일 예시", "url":"#", "folder":False}], crumbs=[], zip_url="#", preview=True)
        elif page in views:
            request.state.homepage_preview = True
            html = views[page](request).body.decode()
        else:
            raise HTTPException(404)
        return render(html, page, patch, editing=True)

    @router.post("/api/homepage")
    def save(response: Response, changes: str = Form(), files: list[UploadFile] = File(default=[])):
        response.headers.update(PRIVATE)
        if len(files) > 30:
            raise HTTPException(413, "이미지는 한 번에 30장까지 저장할 수 있습니다.")
        try:
            draft = Changes.model_validate_json(changes)
            images = {}
            size = 0
            for file in files:
                data = file.file.read(MAX_IMAGE + 1)
                size += len(data)
                if size > 32 * 1024 * 1024:
                    raise HTTPException(413, "한 번에 저장할 수 있는 이미지는 총 32MB입니다.")
                images[UUID(file.filename)] = (image_type(data), data)
            return save_changes(draft, images)
        except ValidationError as exc:
            raise HTTPException(422, exc.errors()[0]["msg"]) from None
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from None

    app.include_router(router)

    @app.get(MEDIA + "{image_id}", include_in_schema=False)
    def image(image_id: UUID):
        with database.connect() as db:
            item = db.execute("SELECT mime, content FROM codenote_homepage_images WHERE id=%s", (image_id,)).fetchone()
        if not item:
            raise HTTPException(404)
        return Response(bytes(item["content"]), media_type=item["mime"],
                        headers={"Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff"})
