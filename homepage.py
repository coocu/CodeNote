"""Homepage editor. Store structured changes only, never templates or user HTML."""
import gzip
import json
import re
from collections import Counter
from functools import lru_cache
from hashlib import blake2s
from pathlib import Path
from io import BytesIO
from typing import Annotated, Literal
from urllib.parse import urlsplit
from uuid import UUID, uuid4

from bs4 import BeautifulSoup, NavigableString
from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, Response, UploadFile
from fastapi.responses import HTMLResponse, RedirectResponse
from PIL import Image
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError, model_validator

import database
import homepage_access as access

PRIVATE = {"Cache-Control": "private, no-store", "X-Frame-Options": "DENY",
           "X-Content-Type-Options": "nosniff", "X-Robots-Tag": "noindex"}
MEDIA = "/homepage/images/"
MAX_IMAGE = 8 * 1024 * 1024
MAX_CHANGES = 2 * 1024 * 1024
PAGES = {
    "ledger": "가계부 · 전체관리자", "ledger_user": "가계부 · 일반",
    "index": "메인 화면", "recruit": "인재채용", "biketaja": "바이크타자",
    "today_dispatch": "오늘의 출동", "cat_study": "고양이와 공부", "pocket_blackbox": "포켓 블랙박스",
    "appblock": "공신폰 앱", "recording": "뮤싱크 연습실 예약", "attendance": "학원 출석 관리",
    "local_kiosk": "음식점 로컬 키오스크", "kiosk_system": "대기표 키오스크",
    "memo_print": "메모프린트", "ble_call_system": "BLE 대기 시스템",
    "store_materials": "본사자료", "staff_forensics_links": "포렌식 자료 · 다운로드 목록",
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


# Stable page identifiers are independent of their public URLs.
BUILTINS = {k: k.replace("_", "-") for k in PAGES if k not in
            {"index", "recruit", "store_materials", "staff_forensics_links", "ledger", "ledger_user"}}
RESERVED = {"api", "admin", "staff", "homepage", "static", "download", "docs", "redoc",
            "health", "ledger", "recruit", "assets", "index", "openapi", "login", "robots", "sitemap"}
Slug = Annotated[str, StringConstraints(pattern=r"^[a-z0-9]+(-[a-z0-9]+)*$", max_length=64)]


def custom_page(key):
    return bool(re.fullmatch(r"custom_[a-f0-9]{16}", key))


class Move(BaseModel):
    model_config = ConfigDict(extra="forbid")
    item: Key
    target: Key
    after: bool


class Arrangement(BaseModel):
    model_config = ConfigDict(extra="forbid")
    items: list[Key] = Field(min_length=2, max_length=40)
    direction: Literal["row", "column"]
    align: Literal["left", "center", "right"] = "center"
    gap: int = Field(default=16, ge=0, le=96)


class Patch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    logins: dict[str, access.LoginRule] = Field(default_factory=dict)
    gates: dict[Key, access.Gate] = Field(default_factory=dict, max_length=500)
    slug: Slug | None = None
    aliases: list[Slug] = Field(default_factory=list, max_length=100)
    name: str = Field(default="", max_length=100, pattern=r"^[^\x00]*$")
    types: dict[Key, Literal["image", "button", "heading", "paragraph", "section"]] = Field(default_factory=dict)
    align: dict[Key, Literal["left", "center", "right"]] = Field(default_factory=dict)
    arrangements: list[Arrangement] = Field(default_factory=list, max_length=300)
    offsets: dict[Key, Annotated[float, Field(ge=0, le=95, allow_inf_nan=False)]] = Field(default_factory=dict)
    widths: dict[Key, Annotated[int, Field(ge=10, le=100)]] = Field(default_factory=dict)
    moves: list[Move] = Field(default_factory=list, max_length=2000)
    values: dict[FieldKey, Text] = Field(default_factory=dict)
    added: dict[Key, list[Key]] = Field(default_factory=dict)
    order: dict[Key, list[Key]] = Field(default_factory=dict)
    deleted: list[Key] = Field(default_factory=list)

    @model_validator(mode="after")
    def check(self):
        if self.logins.keys() - access.LOGIN_DEFAULTS.keys():
            raise ValueError("고정 인증 방식은 변경할 수 없습니다.")
        for key, value in self.values.items():
            if key.endswith(".href") and not safe_link(value):
                raise ValueError("링크는 https://, /, #, mailto: 또는 tel: 형식으로 입력해 주세요.")
            if key.endswith(".image") and value and not re.fullmatch(MEDIA + r"[0-9a-f]{32}", value):
                raise ValueError("잘못된 이미지 경로입니다.")
        grouped = [key for group in self.arrangements for key in group.items]
        if len(grouped) != len(set(grouped)):
            raise ValueError("동일한 항목을 여러 묶음에 배치할 수 없습니다.")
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
        owners = {path: page for page, path in BUILTINS.items()}
        for page, patch in self.pages.items():
            if patch.logins and page != "index":
                raise ValueError("기본 인증 설정은 메인 화면에서만 저장할 수 있습니다.")
            if custom_page(page):
                if not patch.slug or not patch.name.strip():
                    raise ValueError("새 페이지 이름과 주소를 입력해 주세요.")
            elif page not in PAGES:
                raise ValueError("알 수 없는 화면입니다.")
            elif page not in BUILTINS and (patch.slug or patch.aliases):
                raise ValueError("이 화면의 주소는 변경할 수 없습니다.")
            for path in [patch.slug, *patch.aliases]:
                if path and (path in RESERVED or owners.setdefault(path, page) != page):
                    raise ValueError(f"/{path} 주소는 이미 사용 중입니다.")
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
    if tag.name == "main" or classes & {"pg-container", "home-modal-panel", "recruit-modal-panel"}:
        return "section"
    return None


def _new_item(doc, group, kind, block=None):
    def element(name, text="", **attrs):
        tag = doc.new_tag(name, attrs=attrs)
        if text:
            tag.string = text
        return tag

    if kind == "section":
        if block == "image":
            return element("img", alt="", **{"class": ["cn-photo"]})
        if block == "button":
            return element("a", "새 버튼", href="#", rel="noopener noreferrer", **{"class": ["cn-button"]})
        if block in ("heading", "paragraph"):
            return element("h2" if block == "heading" else "p", "새 제목" if block == "heading" else "새 문구",
                           **{"class": ["cn-copy"]})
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
.cn-arrangement{display:flex!important;flex-wrap:wrap;gap:var(--cn-gap);align-items:stretch;
grid-column:1/-1;min-width:0;width:100%;margin-block:14px;box-sizing:border-box}
.cn-arrangement>*{flex:1 1 min(100%,160px)!important;min-width:0;box-sizing:border-box;
max-width:100%!important;min-height:0;overflow-wrap:anywhere;margin:0!important;align-self:stretch}
.cn-arrangement>img{display:block;height:auto!important;object-fit:contain!important}
.cn-arrangement>a,.cn-arrangement>button{justify-content:center;align-items:center}
.cn-arrangement.cn-stack{flex-direction:column;flex-wrap:nowrap;align-items:var(--cn-align)}
.cn-arrangement.cn-stack>*{flex:none!important;align-self:auto;text-align:var(--cn-text)}
.cn-arrangement.cn-stack>:is(p,h1,h2,h3,h4){width:100%}
@media(max-width:540px){.cn-arrangement:not(.cn-stack)>*{flex-basis:min(100%,135px)!important}}

.cn-photo{display:block;width:70%;height:auto;max-width:100%;border-radius:18px;margin:20px auto}
.cn-copy{margin:20px 0;line-height:1.65;white-space:pre-line;overflow-wrap:anywhere}
a.cn-button{display:block;width:fit-content;max-width:100%;margin:16px auto;padding:14px 24px;
background:#245ee8;color:#fff!important;font-weight:750;border-radius:13px;text-decoration:none;overflow-wrap:anywhere}

.cn-added-section,.cn-added-card{display:grid;gap:10px;margin:12px 0;padding:24px;border:1px solid #dae3ef;
border-radius:20px;background:white;color:#1d2c46;overflow-wrap:anywhere;text-align:left;text-decoration:none}
.cn-added-section>*{margin:0}.cn-added-card{align-content:center;margin:0}
.cn-added-card small,.cn-added-section p{color:#526581;font-size:15px;line-height:1.7}
"""
PUBLIC_PATHS = {"/" + slug for slug in BUILTINS.values()}
SKIP = {"style", "script", "svg", "noscript", "template", "iframe", "source", "link"}


def _align(tag, align, width, offset=None):
    rules = {"text-align": align}
    if tag.name in ("img", "button", "a", "figure"):
        rules["margin-left"] = "0" if align == "left" else "auto"
        rules["margin-right"] = "0" if align == "right" else "auto"
        rules["justify-self"] = {"left": "start", "center": "center", "right": "end"}[align]
        if tag.name == "img":
            rules.update(display="block", width=f"{width or 70}%", height="auto")
            rules["max-width"] = "100%"
        elif tag.name in ("a", "button"):
            rules.update(display="flex", width="fit-content")
        if offset is not None:
            rules["margin-left"] = f"{offset:.3f}%"
            rules["margin-right"] = "auto"
            rules["max-width"] = f"{100-offset:.3f}%"
            rules["justify-self"] = "start"
    original = tag.get("style", "").rstrip(";")
    tag["style"] = ";".join(filter(None, [original] + [f"{k}:{v} !important" for k, v in rules.items()]))


def _block(tag):
    if tag.name == "img":
        return tag.find_parent("a") or tag.find_parent("picture") or tag
    return tag


def _arrange(doc, group, positions, domains, deleted):
    nodes = []
    scope = None
    for key in group.items:
        tag = positions.get(key)
        if key in deleted or tag is None or not tag.parent:
            continue
        tag = _block(tag)
        if (tag.name in ("table", "nav", "ul") or tag.find_parent(["a","button","table","form","ul","ol"])
                or tag.parent.name not in ("header","main","section","article","div","nav","footer","aside","figure")
                or tag.find("form") or tag.find(attrs={"data-modal-target":"contact-menu"})
                or (scope and domains[key] != scope)):
            return
        scope = domains[key]
        if any(node is tag or any(p is tag for p in node.parents) or
               any(p is node for p in tag.parents) for node in nodes):
            return
        nodes.append(tag)
    if len(nodes) < 2:
        return
    align = {"left":"flex-start", "center":"center", "right":"flex-end"}[group.align]
    group_class = "cn-arrangement" + (" cn-stack" if group.direction == "column" else "")
    container = doc.new_tag("div", attrs={"class": group_class,
        "style": f"--cn-gap:{group.gap}px;--cn-align:{align};--cn-text:{group.align}"})
    nodes[0].insert_before(container)
    for node in nodes:
        container.append(node.extract())


def _move(item, target, after):
    item, target = _block(item), _block(target)
    if (item is target or any(t is item for t in target.parents)
            or any(t is target for t in item.parents) or not target.parent
            or target.parent.name not in ("main","section","article","div","header","footer","nav","aside","figure")
            or target.find_parent(["form", "a", "button","table","ul","ol"])
            or item.find("form") or item.find(attrs={"data-modal-target": "contact-menu"})):
        return
    if after:
        target.insert_after(item)
    else:
        target.insert_before(item)


def render(html, page, patch, editing=False, paths=None, protection=None):
    """Assign keys before inserting and moving items. Each popup has its own namespace."""
    fragment = page == "staff_forensics_links"
    if fragment:
        html = '<!DOCTYPE html><html><body><div class="staff-resource-grid">' + html + '</div></body></html>'
    doc = BeautifulSoup(html, "html.parser")
    fields = {}
    deleted = set(patch.deleted)
    hidden_controls = []
    controls = {}
    positions = {}
    domains = {}
    layout_needed = editing or patch.moves or patch.align or patch.widths or patch.arrangements

    def field(tag, key, attr, original):
        name = key + "." + attr
        if editing:
            tag["data-cne"] = key
            fields[name] = original
        return patch.values.get(name, original)

    def visit(tag, key, new=False, scope="page", in_main=False):
        if page == "store_materials" and tag.name != "[document]" and not tag.has_attr("data-material-label"):
            for child in tag.find_all(True, recursive=False):
                if child.name not in SKIP:
                    visit(child, _key(page + "/" + child.get("data-material-label", "")))
            return
        # Independent buttons aren't always list items. Keep their DOM nodes for
        # event handlers, but hide the whole control instead of clearing its label.
        if (tag.name in ("button", "a", "summary") or tag.get("role") == "button"
                or tag.has_attr("data-modal-target") or tag.has_attr("data-recruit-modal-target")):
            controls[key] = tag
            if editing:
                tag["data-control"] = key
            if key in deleted:
                hidden_controls.append(tag)
                if editing:
                    tag["data-removed"] = ""
        # No editing of authentication, form actions or protected download destinations.
        for attr in ("alt", "placeholder", "title", "aria-label"):
            if tag.has_attr(attr):
                tag[attr] = field(tag, key, attr, tag[attr])
        if tag.name == "meta" and (tag.get("name") == "description" or
                tag.get("property") in ("og:title", "og:description", "og:site_name")):
            tag["content"] = field(tag, key, "content", tag.get("content", ""))
        href = tag.get("href", "")
        modal = tag.get("data-modal-target") or tag.get("data-recruit-modal-target")
        if tag.name in ("a", "button") and (new or (not fragment and not tag.find_parent(
                attrs={"data-modal-panel": re.compile(r"^(staff|phone|partner|catalog|ledger|contact|site-notice)")})
                and ((href.startswith(("https://", "mailto:", "tel:")) and not tag.find("img"))
                     or href.split("#")[0] in PUBLIC_PATHS
                     or (modal and not modal.startswith(("staff", "contact", "phone", "partner", "catalog", "ledger"))
                         and "back-mini" not in tag.get("class", []))))):
            original = ("#" + modal) if modal else href
            value = field(tag, key, "href", original)
            if value != original:
                tag.name = "a"
                for attr in ("data-modal-target", "data-recruit-modal-target", "type", "target"):
                    tag.attrs.pop(attr, None)
                if value:
                    tag["href"] = value
                else:
                    tag.attrs.pop("href", None)
        if tag.name == "img":
            src = field(tag, key, "image", tag.get("src", ""))
            if new or key + ".image" in patch.values:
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
            if (tag.get("data-content-key") == "staff-hq-entry" or tag.get("data-material-label") == "root") and value.strip() in ("매장 자료", "매장자료"):
                value = "본사자료"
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
        if layout_needed:
            scope = tag.get("data-modal-panel") or tag.get("data-recruit-modal-panel") or scope
            in_main = in_main or kind == "section"
            if in_main and not scope.startswith(("staff", "catalog", "phone", "partner", "ledger", "contact-admin")):
                # Only content blocks can be repositioned. Never move form fields, modals or scripts.
                if tag.name in ("p","img","h1","h2","h3","h4","article","section","nav","a","button","figure","ul","table") and (
                        tag.name != "section" or kind != "section") and not tag.find_parent(["form", "button", "table"]):
                    positions[key] = tag
                    domains[key] = scope
                    if editing:
                        tag["data-pos"] = key
                    if (key in patch.align or key in patch.widths) and (
                            tag.name != "img" or patch.values.get(key + ".image", tag.get("src"))):
                        _align(tag, patch.align.get(key, "center"), patch.widths.get(key), patch.offsets.get(key))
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
            # Preserve the original material link's edit, order and access IDs after renaming it.
            if page == "index" and anchor == "staff-hq-entry":
                ident = _key(f"{key}/a.staff-menu-button/1")
            if kind and (kind != "section" or child.name in ("section", "article") or
                         "price-grid-two" in child.get("class", [])):
                members[ident] = child
            visit(child, ident, scope=scope, in_main=in_main)
        if not kind:
            return
        for ident in patch.added.get(key, []):
            if ident in members:
                continue
            node = _new_item(doc, tag, kind, patch.types.get(ident))
            tag.append(node)
            members[ident] = node
            visit(node, ident, new=True, scope=scope, in_main=in_main)
        if key in patch.order:
            # Exchange only the member slots, keeping any fixed controls in place.
            slots = []
            for node in members.values():
                slot = doc.new_tag("cn-slot")
                node.replace_with(slot)
                slots.append(slot)
            order = list(dict.fromkeys([*patch.order[key], *members]))
            # Older saved orders predate this card. Insert it after its template
            # neighbour (BikeTaja) once, without overriding a later manual order.
            if page == "index" and "pg-signature-grid" in tag.get("class", []):
                dispatch = _key("index#today-dispatch-entry")
                if dispatch in members and dispatch not in patch.order[key]:
                    source = list(members)
                    position = source.index(dispatch)
                    if position:
                        order.remove(dispatch)
                        order.insert(order.index(source[position - 1]) + 1, dispatch)
            for slot, node in zip(slots, (members[k] for k in order if k in members)):
                slot.replace_with(node)
        for ident, node in members.items():
            if editing:
                node["data-item"] = ident
                node["data-owner-group"] = key
            if ident in deleted:
                if editing:
                    node["data-removed"] = ""
                if editing or node.get("id") or node.find(id=True):
                    node["style"] = "display:none!important"
                else:
                    node.decompose()

    visit(doc, _key(page))
    # New links to an existing popup use its real site handler.
    if page in ("index", "recruit"):
        prefix = "data-modal-" if page == "index" else "data-recruit-modal-"
        panels = {node[prefix + "panel"] for node in doc.select("[" + prefix + "panel]")}
        for key, tag in controls.items():
            href = patch.values.get(key + ".href", "")
            if (tag.attrs is not None and href.startswith("#") and href[1:] in panels
                    and not href[1:].startswith(("staff", "phone", "partner", "contact", "catalog", "ledger", "site-notice", "recruit-closed"))):
                tag[prefix + "target"] = href[1:]
                tag.attrs.pop("target", None)
    for move in patch.moves:
        item, target = positions.get(move.item), positions.get(move.target)
        if (item is None or target is None or not item.parent or not target.parent or
                domains[move.item] != domains[move.target]):
            continue
        _move(item, target, move.after)
    for group in patch.arrangements:
        _arrange(doc, group, positions, domains, deleted)
    for control in hidden_controls:
        if control.parent is not None:
            control["style"] = "display:none!important"
    if doc.head and (patch.added or patch.arrangements):
        style = doc.new_tag("style")
        style.string = EXTRA_CSS
        doc.head.append(style)
    if paths:
        for link in doc.select("a[href]"):
            base, sep, fragment_id = link["href"].partition("#")
            if base in paths:
                link["href"] = paths[base] + sep + fragment_id
        for link in doc.select('link[rel=canonical],meta[property="og:url"]'):
            attr = "href" if link.name == "link" else "content"
            url = urlsplit(link.get(attr, ""))
            if url.path in paths:
                link[attr] = url._replace(path=paths[url.path]).geturl()
    if protection and protection.entries:
        protection.apply(doc, page, controls)
    if not editing:
        return doc.body.div.decode_contents() if fragment else str(doc)
    for unsafe in doc.select("script, iframe, object, embed, link[rel=preload], link[rel=preconnect]"):
        unsafe.decompose()
    return {"html": str(doc), "fields": fields}


def read_pages():
    with database.connect() as db:
        return db.execute("SELECT pages FROM codenote_homepage WHERE id=1").fetchone()["pages"]


def login_rule(area):
    # A single scalar read keeps login independent of the size of the site's edits.
    with database.connect() as db:
        row = db.execute("""SELECT pages -> 'index' -> 'logins' -> %s::text AS rule
                            FROM codenote_homepage WHERE id=1""", (area,)).fetchone()
    if row and row["rule"] is not None:
        return access.LoginRule.model_validate(row["rule"])
    return access.LoginRule(words=access.LOGIN_DEFAULTS[area])


def routes(pages):
    result = {}
    for key, data in pages.items():
        if key not in BUILTINS and not custom_page(key):
            continue
        canonical = data.get("slug") or BUILTINS.get(key)
        if not canonical:
            continue
        for path in [BUILTINS.get(key), *data.get("aliases", [])]:
            if path and path != canonical:
                result["/" + path] = "/" + canonical
    return result


def page_response(request, page, html):
    pages = getattr(request.state, "site_pages", None)
    if pages is None:
        pages = read_pages()
    paths = routes(pages)
    if request.url.path in paths:
        return RedirectResponse(request.url.replace(path=paths[request.url.path]), status_code=307,
                                headers={"Cache-Control": "no-store"})
    protection = access.Access(request, pages)
    blocked = protection.protect_page(page)
    if blocked:
        return blocked
    if page in pages or paths or protection.entries:
        html = render(html, page, Patch.model_validate(pages.get(page, {})), paths=paths, protection=protection)
    return HTMLResponse(html, headers={"Cache-Control": "private, no-store" if protection.entries else "no-cache"})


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


@lru_cache(maxsize=1)
def editor_styles():
    # These files are the page templates' local stylesheets. Share one copy
    # across every screen in an editing session. No client-controlled paths.
    root = Path(__file__).resolve().parent / "static"
    names = ("style.css", "key-catalog.css", "staff-files.css", "store_materials.css", "ledger.css",
             "css/local-kiosk.css", "css/biketaja.css", "css/project-gallery.css", "css/catstudy.css",
             "css/today-dispatch.css", "css/musync.css")
    return {"/static/" + name: (root / name).read_text(encoding="utf-8") for name in names}


def editor_json(request, data):
    headers = {**PRIVATE, "Vary": "Accept-Encoding"}
    payload = json.dumps(data, ensure_ascii=False, separators=(",", ":"), default=str).encode()
    accepted = request.headers.get("accept-encoding", "").lower().split(",")
    if len(payload) > 2048 and any(enc.strip() == "gzip" for enc in accepted):
        payload = gzip.compress(payload, compresslevel=3)
        headers["Content-Encoding"] = "gzip"
    return Response(payload, media_type="application/json", headers=headers)


def install(app, templates, guard, views, check_auth, check_area, site_url):
    router = APIRouter(dependencies=[Depends(guard)], include_in_schema=False)

    access.install(app, router, read_pages, check_auth)

    @router.post("/api/homepage/try-login/{area}")
    def try_login(area: str, entry: access.LoginTrial):
        return check_area(area, entry.code.strip(), entry.rule)

    @router.get("/admin/homepage")
    def editor(request: Request):
        return templates.TemplateResponse(request=request, name="homepage_editor.html",
                                          context={"pages": PAGES, "builtins": BUILTINS, "reserved": sorted(RESERVED),
                                                   "login_defaults": access.LOGIN_DEFAULTS,
                                                   "login_panels": access.LOGIN_PANELS,
                                                   "site_url": site_url}, headers=PRIVATE)

    @router.get("/api/homepage")
    def content(response: Response):
        response.headers.update(PRIVATE)
        with database.connect() as db:
            return db.execute("""SELECT h.revision, h.pages, s.notice_content AS notice
                FROM codenote_homepage h JOIN codenote_site_state s ON s.id=h.id WHERE h.id=1""").fetchone()

    def build_preview(request, page, patch):
        if page in ("ledger", "ledger_user"):
            from ledger import today_kst
            html = templates.get_template("ledger.html").render(
                request=request, manager=page == "ledger", today=today_kst().isoformat())
        elif page == "staff_forensics_links":
            html = templates.get_template("staff_forensics_links.html").render()
        elif page == "store_materials":
            html = templates.get_template("store_materials.html").render(
                request=request, title="본사자료", items=[{"name":"폴더 예시", "url":"#", "folder":True},
                {"name":"파일 예시", "url":"#", "folder":False}], crumbs=[], zip_url="#", preview=True)
        elif custom_page(page) and patch.name and patch.slug:
            html = templates.get_template("homepage_custom.html").render(request=request, title=patch.name)
        elif page in views:
            request.state.homepage_preview = True
            html = views[page](request).body.decode()
        else:
            raise HTTPException(404)
        return render(html, page, patch, editing=True)

    @router.get("/api/homepage/start")
    def start(request: Request, response: Response):
        state = content(response)
        home = Patch.model_validate(state["pages"].get("index", {}))
        return editor_json(request, {**state, "home": build_preview(request, "index", home),
                                     "styles": editor_styles()})

    @router.post("/api/homepage/preview/{page}")
    def preview(request: Request, page: str, patch: Patch):
        return editor_json(request, build_preview(request, page, patch))

    @router.post("/api/homepage")
    def save(request: Request, response: Response, changes: str = Form(), files: list[UploadFile] = File(default=[])):
        response.headers.update(PRIVATE)
        if len(files) > 30:
            raise HTTPException(413, "이미지는 한 번에 30장까지 저장할 수 있습니다.")
        try:
            draft = Changes.model_validate_json(changes)
            # Resolve links after applying the complete draft (including new slugs).
            paths = {path: key for key, path in BUILTINS.items()}
            paths["recruit"] = "recruit"
            for name, patch in draft.pages.items():
                if patch.slug:
                    paths.update({path: name for path in [patch.slug, *patch.aliases]})
            saved_pages = None
            for name, patch in draft.pages.items():
                if not patch.gates:
                    continue
                source = build_preview(request, name, patch)["html"]
                doc = BeautifulSoup(source, "html.parser")
                controls = {tag["data-control"]: tag for tag in doc.select("[data-control]")}
                for key, gate in patch.gates.items():
                    tag = controls.get(key)
                    target = tag and access.target(tag, name, paths, {request.url.hostname, urlsplit(site_url).hostname})
                    if tag is None:
                        # A template update can retire a button. Preserve its saved
                        # protection without trusting a target sent by the browser.
                        if saved_pages is None:
                            saved_pages = read_pages()
                        old = saved_pages.get(name, {}).get("gates", {}).get(key, {})
                        target = old.get("target")
                    if not target:
                        label = tag.get_text(" ", strip=True)[:55] if tag else "찾을 수 없는 버튼"
                        screen = PAGES.get(name) or patch.name
                        raise ValueError(f"‘{screen}’의 ‘{label}’에 연결할 페이지나 팝업을 선택해 주세요.")
                    gate.target = target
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

    # Registered after the fixed routes. Never dispatch privileged or gated views by slug.
    @app.get("/{homepage_slug}", include_in_schema=False)
    def published(homepage_slug: str, request: Request):
        if not re.fullmatch(r"[a-z0-9-]{1,64}", homepage_slug) or homepage_slug in RESERVED:
            raise HTTPException(404)
        pages = read_pages()
        request.state.site_pages = pages
        for key, data in pages.items():
            if homepage_slug != data.get("slug") and homepage_slug not in data.get("aliases", []):
                continue
            if key in BUILTINS:
                return views[key](request)
            if custom_page(key):
                html = templates.get_template("homepage_custom.html").render(request=request, title=data["name"])
                return page_response(request, key, html)
        raise HTTPException(404)
