"""Optional access checks for published homepage links. No staff or admin rights."""
from hashlib import sha256
import hmac
import json
import secrets
import time
from typing import Annotated, Literal
from urllib.parse import parse_qs, urlsplit, unquote

from bs4 import BeautifulSoup
from fastapi import HTTPException, Request, Response
from fastapi.responses import HTMLResponse
from pydantic import BaseModel, ConfigDict, Field, StringConstraints

Word = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=64)]
Label = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]
_SECRET = secrets.token_bytes(32)
_SECONDS = 1800
_SCRIPT = "/static/homepage-access.js?v=2"


# These are routing conditions for approved keys, never the security key itself.
# Fixed roles (HQ, key management and ledger approval) cannot be changed via a patch.
LOGIN_DEFAULTS = {
    "staff": ["note"], "phone": ["phone"], "partner": ["forensics"],
    "staff-forensics": ["code", "kyh"], "staff-codenote": ["code", "kyh"],
    "recruit-admin": ["kyh"],
}
LOGIN_PANELS = {**{key + "-auth": key for key in LOGIN_DEFAULTS if key != "recruit-admin"},
                "contact-admin-auth": "recruit-admin", "staff-hq-auth": "staff-hq",
                "catalog-auth": "catalog", "ledger-auth": "ledger"}


class LoginRule(BaseModel):
    model_config = ConfigDict(extra="forbid")
    words: list[Word] = Field(min_length=1, max_length=20)
    mode: Literal["all", "any"] = "all"
    securityOnly: bool = False

    def accepts(self, code):
        if self.securityOnly:
            return False
        value = code.casefold()
        return (any if self.mode == "any" else all)(word.casefold() in value for word in self.words)


class Gate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    words: list[Word] = Field(default_factory=list, max_length=20)
    mode: Literal["all", "any"] = "all"
    title: Label = "인증키 확인"
    description: str = Field(default="", max_length=500)
    placeholder: str = Field(default="인증키를 입력해 주세요.", max_length=100)
    confirm: Label = "확인"
    cancel: Label = "취소"
    denied: Label = "인증불가"
    target: str = Field(default="", max_length=200)

    def prompt(self):
        return self.model_dump(include={"title", "description", "placeholder", "confirm", "cancel", "denied"})


class Entry(BaseModel):
    code: str


class LoginTrial(Entry):
    rule: LoginRule | None = None


class Trial(Entry):
    gate: Gate


def approved(result):
    return (result.get("status") == "approved" and bool(result.get("token"))
            and result.get("enabled", True) is True and not result.get("deletedAt"))


def verify(code, gate, check_auth):
    code = code.strip()
    matches = [word.casefold() in code.casefold() for word in gate.words]
    if not 1 <= len(code) <= 256 or (matches and not (any if gate.mode == "any" else all)(matches)):
        raise HTTPException(401, "인증불가")
    if not approved(check_auth(code)):
        raise HTTPException(401, "인증불가")


def target(tag, page, paths, hosts):
    """Derive targets from rendered controls, never from client-provided rules."""
    if page in ("staff_forensics_links", "store_materials", "ledger", "ledger_user") or tag.has_attr("download"):
        return
    if "back-mini" in tag.get("class", []) or tag.find_parent("form"):
        return
    modal = tag.get("data-modal-target") or tag.get("data-recruit-modal-target")
    if modal:
        return page + "/" + modal
    href = tag.get("href", "")
    if not href or href == "#" or href.startswith(("tel:", "mailto:")):
        return
    url = urlsplit(href)
    if url.netloc and url.hostname not in hosts:
        return "external:" + sha256(href.encode()).hexdigest() if url.scheme == "https" else None
    path = unquote(url.path).strip("/")
    if path in paths and paths[path] != page:
        return paths[path]
    if path == "staff/ledger":
        return "index/ledger-auth"
    if path == "staff/store-materials":
        return "index/staff-hq-auth"
    if not path:
        query = parse_qs(url.query)
        for group, panels in (
            ("staff", {"menu": "staff-select", "auth": "staff-auth", "hq-auth": "staff-hq-auth",
                       "resources": "staff-resources"}),
            ("contact", {"admin": "contact-admin-auth", "menu": "contact-menu", "ledger": "ledger-auth"}),
        ):
            panel = panels.get(query.get(group, [None])[0])
            if panel:
                return "index/" + panel
        if url.fragment in ("projects", "featured-apps", "academy-management", "kiosk-management"):
            return "index/" + url.fragment


def signature(key, gate, expires):
    data = json.dumps([key, gate.model_dump(), expires], sort_keys=True).encode()
    return hmac.new(_SECRET, data, sha256).hexdigest()


def allowed(request, key, gate):
    expiry, _, digest = request.cookies.get("cn_gate_" + key, "").partition(".")
    return (expiry.isascii() and expiry.isdigit() and len(expiry) <= 12 and int(expiry) > time.time()
            and digest.isascii() and hmac.compare_digest(digest, signature(key, gate, expiry)))


def rules(pages):
    for page, patch in pages.items():
        for key, value in patch.get("gates", {}).items():
            # Hiding a button never makes its linked page public.
            yield page + "." + key, Gate.model_validate(value)


def challenge(tag, key, gate):
    tag["data-cn-id"] = key
    tag["data-cn-prompt"] = json.dumps(gate.prompt(), ensure_ascii=False)
    if tag.name == "a":
        tag.attrs.pop("href", None)
        tag["role"], tag["tabindex"] = "button", "0"


def script(doc):
    doc.head.append(doc.new_tag("script", src=_SCRIPT, defer=""))


class Access:
    def __init__(self, request, pages):
        self.locked = {}
        self.entries = {}
        self.targets = set()
        grants = set()
        for key, gate in rules(pages):
            ok = allowed(request, key, gate)
            self.entries[key] = (gate, ok)
            self.targets.add(gate.target)
            if ok:
                grants.add(gate.target)
            else:
                self.locked.setdefault(gate.target, (key, gate))
        for name in grants:
            self.locked.pop(name, None)

    def protect_page(self, page):
        if page not in self.locked or page == "index":
            return
        doc = BeautifulSoup('<!doctype html><html lang="ko"><head><meta charset="utf-8">'
                            '<meta name="viewport" content="width=device-width,initial-scale=1">'
                            '<title>인증키 확인</title></head><body><button type="button" data-cn-open>'
                            '인증키 확인</button></body></html>', "html.parser")
        doc.title.string = doc.button.string = self.locked[page][1].title
        challenge(doc.button, *self.locked[page])
        script(doc)
        return HTMLResponse(str(doc), headers={"Cache-Control": "private, no-store", "X-Robots-Tag": "noindex"})

    def apply(self, doc, page, controls):
        # Public modal contents are omitted until access is granted. Built-in
        # login shells keep their own handlers, session checks and protected APIs.
        for panel in doc.select("[data-modal-panel],[data-recruit-modal-panel]"):
            name = panel.get("data-modal-panel") or panel.get("data-recruit-modal-panel")
            locked = self.locked.get(page + "/" + name)
            if not locked or name.startswith(("staff-", "phone-", "partner-", "contact-admin-", "catalog-", "ledger-", "site-notice")):
                continue
            panel.clear()
            opener = doc.new_tag("button", type="button")
            opener["data-cn-panel"] = name
            opener.string = locked[1].title
            challenge(opener, *locked)
            panel.append(opener)
        for key, control in controls.items():
            ident = page + "." + key
            if control.attrs is None:
                continue
            entry = self.entries.get(ident)
            if entry:
                gate, ok = entry
                if ok:
                    control["data-cn-id"] = ident
                else:
                    challenge(control, ident, gate)
                continue
            # A second button opening the same protected popup must also resume
            # the user's original action, even if the primary button is hidden.
            modal = control.get("data-modal-target") or control.get("data-recruit-modal-target")
            if modal and page + "/" + modal in self.targets and not modal.startswith(
                    ("staff-", "phone-", "partner-", "contact-admin-", "catalog-", "ledger-", "site-notice")):
                control["data-cn-resume"] = ident
                locked = self.locked.get(page + "/" + modal)
                if locked:
                    challenge(control, *locked)
        if doc.head and (doc.select_one("[data-cn-id],[data-cn-resume]") or
                         any(dest.startswith(page + "/") for dest in self.targets)):
            script(doc)


def install(app, router, read_pages, check_auth):
    @router.post("/api/homepage/try-access")
    def try_access(entry: Trial):
        verify(entry.code, entry.gate, check_auth)
        return {"status": "ok"}

    @app.post("/api/homepage/access/{ident}", include_in_schema=False)
    def access(ident: str, entry: Entry, response: Response):
        gate = dict(rules(read_pages())).get(ident)
        if not gate:
            raise HTTPException(404)
        verify(entry.code, gate, check_auth)
        expiry = str(int(time.time()) + _SECONDS)
        token = expiry + "." + signature(ident, gate, expiry)
        response.headers["Cache-Control"] = "private, no-store"
        response.set_cookie("cn_gate_" + ident, token, max_age=_SECONDS, httponly=True,
                            secure=True, samesite="lax", path="/")
        return {"status": "ok"}
