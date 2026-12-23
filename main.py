from fastapi import FastAPI, Request, HTTPException
from fastapi.responses import HTMLResponse, PlainTextResponse, FileResponse, JSONResponse, RedirectResponse, Response
from fastapi.templating import Jinja2Templates
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

import json
import os
import secrets
import threading
import time
import unicodedata
from urllib import request as urllib_request
from urllib.error import HTTPError, URLError
from urllib.parse import quote
from uuid import UUID

from contextlib import asynccontextmanager
from psycopg import OperationalError
from starlette.concurrency import run_in_threadpool

import database
import homepage
import key_catalog
import ledger_mobile
import ledger_push
import partner_files
import site_backup
import store_materials
from ledger import router as ledger_router
from staff_sessions import (CATALOG_SESSION_COOKIE, PARTNER_SESSION_COOKIE, PHONE_SESSION_COOKIE,
                            STAFF_SESSION_COOKIE, STAFF_SESSION_SECONDS, clear_session,
                            is_ledger_security_key, issue_staff_session, staff_session,
                            grant_hq, has_hq_access, revoke_hq)


@asynccontextmanager
async def lifespan(app):
    await run_in_threadpool(database.initialize)
    stop = threading.Event()
    worker = threading.Thread(target=ledger_push.run, args=(stop,), daemon=True, name="ledger-push")
    worker.start()
    try:
        yield
    finally:
        stop.set()
        ledger_push.wake.set()
        await run_in_threadpool(worker.join, 15)


app = FastAPI(lifespan=lifespan)
app.include_router(ledger_router)
app.include_router(ledger_mobile.router)
app.include_router(partner_files.router)
app.include_router(partner_files.phone_router)
app.include_router(key_catalog.router)
app.include_router(site_backup.router)


@app.exception_handler(OperationalError)
async def database_unavailable(request, exc):
    return JSONResponse({"detail": "저장소 연결이 끊겼습니다. 잠시 후 다시 시도해 주세요."},
                        status_code=503, headers={"Cache-Control": "no-store"})


# 인재채용 공개 상태 및 관리자 인증 설정
POKET_AUTH_CHECK_URL = os.environ.get("POKET_AUTH_CHECK_URL", "https://poketserver.onrender.com/app/check")
RECRUIT_ADMIN_COOKIE = "codenote_recruit_admin"
RECRUIT_ONCE_COOKIE = "codenote_recruit_once"
RECRUIT_ADMIN_SESSION_SECONDS = 30 * 60
RECRUIT_ONCE_SECONDS = 10 * 60

STAFF_FORM_URLS = {
    "talent": "https://naver.me/IgMaJQsX",
    "idea": "https://naver.me/5eDbUc7O",
}
STAFF_RESOURCE_FILES = {
    "company": "CodeNote 회사소개서.pdf",
    "forensics" : "디지털포렌식 영업자료.pdf",
    "attendance": "오늘의 출석 영업자료.pdf",
    "musync": "뮤싱크 영업자료.pdf",
    "studyphone": "학습용스마트폰전환앱 영업자료.pdf",
    "pocketblackbox": "포켓블랙박스 영업자료.pdf",
}
STAFF_RAW_BASE_URL = "https://raw.githubusercontent.com/coocu/CodeNote/main/download/"
CODENOTE_FORENSICS_DOWNLOAD_URL = "https://github.com/coocu/CodeNote/releases/download/%EC%BD%94%EB%93%9C%EB%85%B8%ED%8A%B8/CodeNote.exe"

_recruit_lock = threading.RLock()
_recruit_admin_sessions = {}
_ledger_key_admin_sessions = {}
_recruit_once_tokens = {}


def _cleanup_recruit_tokens():
    now = time.time()
    for store in (_recruit_admin_sessions, _recruit_once_tokens, _ledger_key_admin_sessions):
        expired = [token for token, expires_at in store.items() if expires_at <= now]
        for token in expired:
            store.pop(token, None)


def _issue_admin_session(can_manage_ledger_keys):
    with _recruit_lock:
        _cleanup_recruit_tokens()
        token = secrets.token_urlsafe(32)
        _recruit_admin_sessions[token] = time.time() + RECRUIT_ADMIN_SESSION_SECONDS
        if can_manage_ledger_keys:
            _ledger_key_admin_sessions[token] = _recruit_admin_sessions[token]
        return token


def _require_admin_session(request: Request, *, ledger_keys=False):
    token = request.cookies.get(RECRUIT_ADMIN_COOKIE, "")
    with _recruit_lock:
        _cleanup_recruit_tokens()
        if not token or token not in _recruit_admin_sessions:
            raise HTTPException(status_code=401, detail="admin_auth_required")
        if ledger_keys and token not in _ledger_key_admin_sessions:
            raise HTTPException(status_code=403, detail="가계부 승인키를 관리할 권한이 없습니다.")


def _issue_once_token():
    with _recruit_lock:
        _cleanup_recruit_tokens()
        token = secrets.token_urlsafe(32)
        _recruit_once_tokens[token] = time.time() + RECRUIT_ONCE_SECONDS
        return token


def _consume_once_token(request: Request):
    token = request.cookies.get(RECRUIT_ONCE_COOKIE, "")
    if not token:
        return False
    with _recruit_lock:
        _cleanup_recruit_tokens()
        expires_at = _recruit_once_tokens.pop(token, None)
        return bool(expires_at and expires_at > time.time())


def _current_recruit_enabled():
    return database.site_state()["enabled"]


def _current_notice():
    state = database.site_state()
    return {"enabled": state["notice_enabled"], "content": state["notice_content"]}


def _check_poket_auth(code: str):
    payload = json.dumps({"code": code}).encode("utf-8")
    req = urllib_request.Request(
        POKET_AUTH_CHECK_URL,
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib_request.urlopen(req, timeout=10) as response:
            body = response.read().decode("utf-8")
    except HTTPError as exc:
        if exc.code in (400, 401, 403, 404, 422):
            return {"status": "invalid"}
        raise HTTPException(status_code=502, detail="auth_server_error") from exc
    except (URLError, TimeoutError, OSError) as exc:
        raise HTTPException(status_code=502, detail="auth_server_unavailable") from exc

    try:
        data = json.loads(body)
    except json.JSONDecodeError as exc:
        raise HTTPException(status_code=502, detail="invalid_auth_server_response") from exc
    if not isinstance(data, dict) or data.get("enabled", True) is not True or data.get("deletedAt"):
        return {"status": "invalid"}
    return data


class RecruitAdminAuthRequest(BaseModel):
    code: str


class LedgerKeyRegistration(RecruitAdminAuthRequest):
    label: str = ""


class RecruitStateRequest(BaseModel):
    enabled: bool


class NoticeStateRequest(BaseModel):
    enabled: bool
    content: str = ""

# 정적 파일
app.mount("/static", StaticFiles(directory="static"), name="static")

templates = Jinja2Templates(directory="templates")


def _content_page(*, request, name, context):
    html = templates.get_template(name).render(**context)
    if getattr(request.state, "homepage_preview", False):
        return HTMLResponse(html)
    return homepage.page_response(request, name.removesuffix(".html"), html)


def _require_homepage_admin(request: Request):
    _require_admin_session(request, ledger_keys=True)


# 검색엔진 수집용 기본 URL
SITE_URL = "https://codenote-5gc4.onrender.com"

# 홈 (메인 페이지)
@app.get("/", response_class=HTMLResponse)
def home(request: Request):
    return _content_page(
        request=request,
        name="index.html",
        context={
            "request": request,
            "title": "코드노트 | 앱 개발 · 서버 개발 · 디지털 포렌식"
        }
    )


# 검색엔진 수집 정책
@app.get("/robots.txt", response_class=PlainTextResponse, include_in_schema=False)
def robots_txt():
    return f"User-agent: *\nAllow: /\n\nSitemap: {SITE_URL}/sitemap.xml\n"


# 검색엔진 사이트맵
@app.get("/sitemap.xml", include_in_schema=False)
def sitemap_xml():
    pages = homepage.read_pages()
    public_paths = ["/"] + ["/" + (pages.get(key, {}).get("slug") or slug)
                            for key, slug in homepage.BUILTINS.items()]
    public_paths.extend("/" + data["slug"] for key, data in pages.items() if homepage.custom_page(key))
    urls = "".join(
        f"  <url><loc>{SITE_URL}{path}</loc></url>\n"
        for path in public_paths
    )
    xml = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
        f"{urls}"
        '</urlset>\n'
    )
    return Response(content=xml, media_type="application/xml")


# 바이크타자 상세 페이지
@app.get("/biketaja", response_class=HTMLResponse)
def biketaja(request: Request):
    return _content_page(
        request=request,
        name="biketaja.html",
        context={"request": request, "title": "바이크타자 | 라이딩 준비부터 기록까지 · CodeNote"}
    )


@app.get("/today-dispatch", response_class=HTMLResponse)
def today_dispatch(request: Request):
    return _content_page(
        request=request,
        name="today_dispatch.html",
        context={"request": request, "title": "오늘의 출동 | 현장출동 보고서와 사고 약도 작성법 · CodeNote"}
    )


# 고양이와 공부 상세 페이지
@app.get("/cat-study", response_class=HTMLResponse)
def cat_study(request: Request):
    return _content_page(
        request=request,
        name="cat_study.html",
        context={"request": request, "title": "고양이와 공부 | 게임과 공부를 둘 다 잡는 학습 게임 · CodeNote"}
    )


# 포켓 블랙박스 상세 페이지
@app.get("/pocket-blackbox", response_class=HTMLResponse)
def pocket_blackbox(request: Request):
    return _content_page(
        request=request,
        name="pocket_blackbox.html",
        context={
            "request": request,
            "title": "포켓 블랙박스 | CodeNote"
        }
    )

@app.get("/appblock", response_class=HTMLResponse)
def appblock(request: Request):
    return _content_page(
        request=request,
        name="appblock.html",
        context={"request": request, "title": "공신폰 앱(AppBlock) | CodeNote"}
    )


# 뮤싱크 연습실 예약 안내
@app.get("/recording", response_class=HTMLResponse)
def recording(request: Request):
    return _content_page(
        request=request,
        name="recording.html",
        context={
            "request": request,
            "title": "뮤싱크 | 학교·학원 음악실 및 연습실 예약 시스템 | CodeNote"
        }
    )


# 학원 출석 관리 시스템
@app.get("/attendance", response_class=HTMLResponse)
def attendance(request: Request):
    return _content_page(
        request=request,
        name="attendance.html",
        context={
            "request": request,
            "title": "학원 출석 관리 시스템 | CodeNote"
        }
    )


# 일반 음식점 공기계 로컬 키오스크 시스템
@app.get("/local-kiosk", response_class=HTMLResponse)
def local_kiosk(request: Request):
    # GitHub의 실제 설명서 파일명은 macOS의 NFD 한글 표기입니다.
    manual_name = unicodedata.normalize("NFD", "CodeNote_키오스크_매니저앱_상세_사용설명서.pdf")
    manual_url = "https://github.com/coocu/CodeNote/blob/main/download/" + quote(manual_name) + "?raw=true"
    return _content_page(
        request=request,
        name="local_kiosk.html",
        context={
            "request": request,
            "title": "일반 음식점 공기계 로컬 키오스크 시스템 | CodeNote",
            "manual_url": manual_url,
        }
    )


# 기업용 대기표 키오스크 시스템
@app.get("/kiosk-system", response_class=HTMLResponse)
def kiosk_system(request: Request):
    return _content_page(
        request=request,
        name="kiosk_system.html",
        context={
            "request": request,
            "title": "기업용 대기표 키오스크 시스템 | CodeNote"
        }
    )

# 메모프린트
@app.get("/memo-print", response_class=HTMLResponse)
def memo_print(request: Request):
    return _content_page(
        request=request,
        name="memo_print.html",
        context={
            "request": request,
            "title": "메모프린트 | CodeNote"
        }
    )


# BLE 송수신 대기 시스템
@app.get("/ble-call-system", response_class=HTMLResponse)
def ble_call_system(request: Request):
    return _content_page(
        request=request,
        name="ble_call_system.html",
        context={
            "request": request,
            "title": "BLE 송수신 대기 시스템 | CodeNote"
        }
    )


# 직원전용 인증 상태 확인
@app.get("/api/staff/status")
def staff_status(request: Request):
    return {"authenticated": bool(staff_session(request))}


def _login_allowed(area, code, rule=None):
    if not 1 <= len(code) <= 256:
        return False
    security = is_ledger_security_key(code)
    if area in ("catalog", "staff-hq"):
        return security
    if area == "ledger":
        return security or database.lookup_ledger_key(code) is not None
    if area not in homepage.access.LOGIN_DEFAULTS:
        raise HTTPException(404)
    return security or (rule or homepage.login_rule(area)).accepts(code)


def _homepage_check_area(area, code, rule=None):
    """Try draft settings in the editor without creating any real session."""
    if not _login_allowed(area, code, rule) or not homepage.access.approved(_check_poket_auth(code)):
        raise HTTPException(401, "인증불가")
    return {"status": "ok", "manager": is_ledger_security_key(code)}


@app.post("/api/staff/auth")
def staff_auth(req: RecruitAdminAuthRequest):
    code = req.code.strip()
    if not _login_allowed("staff", code):
        raise HTTPException(401, "인증불가")
    return _staff_login(code)


@app.post("/api/phone/auth")
def phone_auth(req: RecruitAdminAuthRequest, request: Request):
    clear_session(request, PHONE_SESSION_COOKIE, "phone")
    code = req.code.strip()
    if not _login_allowed("phone", code):
        raise HTTPException(401, "인증불가")
    return _staff_login(code, area="phone")


@app.post("/api/partner/auth")
def partner_auth(req: RecruitAdminAuthRequest, request: Request):
    clear_session(request, PARTNER_SESSION_COOKIE, "partner")
    code = req.code.strip()
    if not _login_allowed("partner", code):
        raise HTTPException(401, "인증불가")
    return _staff_login(code, area="partner")


@app.post("/api/key-catalog/auth")
def catalog_auth(req: RecruitAdminAuthRequest, request: Request):
    clear_session(request, CATALOG_SESSION_COOKIE, "catalog")
    code = req.code.strip()
    if not is_ledger_security_key(code):
        raise HTTPException(401, "인증불가")
    return _staff_login(code, area="catalog")


@app.post("/api/staff/ledger-auth")
def ledger_auth(req: RecruitAdminAuthRequest):
    code = req.code.strip()
    if not 1 <= len(code) <= 256:
        raise HTTPException(401, "등록된 활성 가계부 인증키를 확인해 주세요.")
    key_id = None
    if not is_ledger_security_key(code):
        key_id = database.lookup_ledger_key(code)
        if key_id is None:
            raise HTTPException(401, "등록된 활성 가계부 인증키를 확인해 주세요.")
    return _staff_login(code, key_id, area="ledger")


def _staff_login(code, ledger_key_id=None, *, area="staff"):
    if not code:
        raise HTTPException(status_code=401, detail="invalid_auth_key")

    try:
        result = _check_poket_auth(code)
    except HTTPException as exc:
        if area == "ledger":
            raise
        raise HTTPException(exc.status_code, "인증불가") from exc
    if not homepage.access.approved(result):
        raise HTTPException(401, "invalid_auth_key" if area == "ledger" else "인증불가")

    staff_token = issue_staff_session(code, ledger_key_id, area=area)
    body = {"status": "ok"}
    cookie, path = STAFF_SESSION_COOKIE, "/"
    if area in ("phone", "partner"):
        body["canUpload"] = body["canDelete"] = is_ledger_security_key(code)
        cookie = PHONE_SESSION_COOKIE if area == "phone" else PARTNER_SESSION_COOKIE
        path = f"/api/{area}"
    elif area == "catalog":
        cookie, path = CATALOG_SESSION_COOKIE, "/api/key-catalog"
    response = JSONResponse(body, headers={"Cache-Control": "private, no-store"})
    response.set_cookie(
        cookie,
        staff_token,
        max_age=STAFF_SESSION_SECONDS,
        httponly=True,
        secure=True,
        samesite="lax" if path == "/" else "strict",
        path=path,
    )
    return response


@app.post("/api/staff/hq-auth")
def staff_hq_auth(req: RecruitAdminAuthRequest, request: Request, response: Response):
    if not revoke_hq(request):
        raise HTTPException(401, "staff_auth_required")
    code = req.code.strip()
    if not _login_allowed("staff-hq", code) or not homepage.access.approved(_check_poket_auth(code)):
        raise HTTPException(403, "인증불가")
    if not grant_hq(request):
        raise HTTPException(401, "staff_auth_required")
    response.headers.update(store_materials.HEADERS)
    return {"status": "ok"}


def _require_forensics_key(req: RecruitAdminAuthRequest, request: Request, area: str):
    if not staff_session(request):
        raise HTTPException(401, "인증불가")

    code = req.code.strip()
    if not _login_allowed(area, code):
        raise HTTPException(401, "인증불가")

    result = _check_poket_auth(code)
    if not homepage.access.approved(result):
        raise HTTPException(401, "인증불가")


@app.post("/api/staff/forensics-auth")
def staff_forensics_auth(req: RecruitAdminAuthRequest, request: Request, response: Response):
    _require_forensics_key(req, request, "staff-forensics")
    response.headers["Cache-Control"] = "private, no-store"
    # Keep the download links out of the public home page.
    return {"status": "ok", "links": homepage.public_html(
        "staff_forensics_links", templates.get_template("staff_forensics_links.html").render())}


@app.post("/api/staff/codenote-download-auth")
def staff_codenote_download_auth(req: RecruitAdminAuthRequest, request: Request, response: Response):
    _require_forensics_key(req, request, "staff-codenote")
    response.headers["Cache-Control"] = "private, no-store"
    return {"status": "ok", "downloadUrl": CODENOTE_FORENSICS_DOWNLOAD_URL}


# 직원전용 외부 폼 연결
@app.get("/staff/form/{form_key}")
def staff_form(form_key: str, request: Request):
    if not staff_session(request):
        return RedirectResponse(url="/?staff=auth", status_code=303)
    target = STAFF_FORM_URLS.get(form_key)
    if not target:
        raise HTTPException(status_code=404, detail="staff_form_not_found")
    return RedirectResponse(url=target, status_code=302)


@app.get("/staff/store-materials")
def staff_store_materials(request: Request, path: str = "", archive: bool = False):
    if not has_hq_access(request):
        return RedirectResponse(store_materials.login_link(path, archive), status_code=303,
                                headers=store_materials.HEADERS)
    return store_materials.browse(request, path, archive)


# 직원 자료실 - 인증된 직원에게만 GitHub Raw PDF를 다운로드로 전달
@app.get("/staff/download/{resource_key}")
def staff_download(resource_key: str, request: Request):
    if not staff_session(request):
        return RedirectResponse(url="/?staff=auth", status_code=303)
    filename = STAFF_RESOURCE_FILES.get(resource_key)
    if not filename:
        raise HTTPException(status_code=404, detail="staff_resource_not_found")

    # GitHub에는 macOS 업로드 특성상 한글 파일명이 NFD(조합형)로 저장되어 있음
    github_filename = unicodedata.normalize("NFD", filename)
    raw_url = STAFF_RAW_BASE_URL + quote(github_filename, safe="")
    req = urllib_request.Request(raw_url, headers={"User-Agent": "CodeNote-Staff-Download/1.0"})
    try:
        with urllib_request.urlopen(req, timeout=20) as upstream:
            content = upstream.read()
    except HTTPError as exc:
        raise HTTPException(status_code=502, detail="resource_download_failed") from exc
    except (URLError, TimeoutError, OSError) as exc:
        raise HTTPException(status_code=502, detail="resource_server_unavailable") from exc

    return Response(
        content=content,
        media_type="application/pdf",
        headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(filename, safe='')}",
            "Cache-Control": "private, no-store",
        },
    )


# 인재채용 상태 확인
@app.get("/api/recruit/status")
def recruit_status():
    return {"enabled": _current_recruit_enabled()}


# CONTACT 관리자 인증
@app.post("/api/recruit/admin-auth")
def recruit_admin_auth(req: RecruitAdminAuthRequest):
    code = (req.code or "").strip()
    if not _login_allowed("recruit-admin", code):
        raise HTTPException(status_code=401, detail="invalid_auth_key")

    result = _check_poket_auth(code)
    if not homepage.access.approved(result):
        raise HTTPException(status_code=401, detail="invalid_auth_key")

    can_manage_ledger_keys = is_ledger_security_key(code)
    admin_token = _issue_admin_session(can_manage_ledger_keys)
    state = database.site_state()
    response = JSONResponse({
        "status": "ok",
        "recruitEnabled": state["enabled"],
        "noticeEnabled": state["notice_enabled"],
        "noticeContent": state["notice_content"],
        "canManageLedgerKeys": can_manage_ledger_keys,
    })
    response.set_cookie(
        RECRUIT_ADMIN_COOKIE,
        admin_token,
        max_age=RECRUIT_ADMIN_SESSION_SECONDS,
        httponly=True,
        secure=True,
        samesite="lax",
        path="/",
    )
    return response


@app.get("/api/recruit/ledger-keys")
def ledger_access_keys(request: Request, response: Response):
    _require_admin_session(request, ledger_keys=True)
    response.headers["Cache-Control"] = "private, no-store"
    return {"keys": database.list_ledger_keys()}


@app.post("/api/recruit/ledger-keys")
def register_ledger_access_key(req: LedgerKeyRegistration, request: Request):
    _require_admin_session(request, ledger_keys=True)
    code, label = req.code.strip(), req.label.strip()
    if not 1 <= len(code) <= 256 or len(label) > 80:
        raise HTTPException(422, "인증키는 1~256자, 메모는 80자 이내로 입력해 주세요.")
    if is_ledger_security_key(code):
        raise HTTPException(409, "보안키는 별도 등록 없이 사용할 수 있습니다.")
    if not database.register_ledger_key(code, label):
        raise HTTPException(409, "이미 등록된 가계부 승인키입니다.")
    return {"status": "ok"}


@app.delete("/api/recruit/ledger-keys/{key_id}")
def remove_ledger_access_key(key_id: UUID, request: Request):
    _require_admin_session(request, ledger_keys=True)
    database.remove_ledger_key(key_id)
    return {"status": "ok"}


# 메인 공지 공개 상태/내용 확인
@app.get("/api/notice/status")
def notice_status():
    notice = _current_notice()
    return {"enabled": notice["enabled"], "content": notice["content"]}


# 관리자 공지 ON/OFF 및 내용 저장
@app.post("/api/notice/state")
def notice_state_update(req: NoticeStateRequest, request: Request):
    _require_admin_session(request)
    notice = database.set_notice(req.enabled, req.content)
    return {"status": "ok", **notice}


# 관리자 채용 ON/OFF 변경
@app.post("/api/recruit/state")
def recruit_state_update(req: RecruitStateRequest, request: Request):
    _require_admin_session(request)
    enabled = database.set_recruit(req.enabled)
    return {"status": "ok", "enabled": enabled}


# 채용 OFF 상태에서 이 브라우저에만 1회 /recruit 진입권한 발급
@app.post("/api/recruit/one-time-access")
def recruit_one_time_access(request: Request):
    _require_admin_session(request)
    if _current_recruit_enabled():
        raise HTTPException(status_code=409, detail="recruit_is_open")

    once_token = _issue_once_token()
    response = JSONResponse({"status": "ok"})
    response.set_cookie(
        RECRUIT_ONCE_COOKIE,
        once_token,
        max_age=RECRUIT_ONCE_SECONDS,
        httponly=True,
        secure=True,
        samesite="lax",
        path="/",
    )
    return response


# 인재채용 - OFF이면 직접 주소 입력도 차단, 1회 권한은 실제 진입 순간 소모
@app.get("/recruit", response_class=HTMLResponse)
def recruit(request: Request):
    allowed_once = False
    if not getattr(request.state, "homepage_preview", False) and not _current_recruit_enabled():
        if request.cookies.get(RECRUIT_ONCE_COOKIE):
            # A challenge is not a visit. Consume the one-time grant only after it.
            request.state.site_pages = homepage.read_pages()
            blocked = homepage.access.Access(request, request.state.site_pages).protect_page("recruit")
            if blocked:
                return blocked
        allowed_once = _consume_once_token(request)
        if not allowed_once:
            response = RedirectResponse(url="/?recruit=closed", status_code=303)
            response.delete_cookie(RECRUIT_ONCE_COOKIE, path="/")
            return response

    response = _content_page(
        request=request,
        name="recruit.html",
        context={
            "request": request,
            "title": "인재채용 | CodeNote"
        }
    )
    if allowed_once:
        response.delete_cookie(RECRUIT_ONCE_COOKIE, path="/")
    return response


# Google Search Console 인증 파일
@app.get("/googleb2d5fb5c086ced8d.html")
def google_verify():
    return FileResponse("googleb2d5fb5c086ced8d.html")

# 헬스체크
@app.get("/health", response_class=PlainTextResponse)
def health():
    return "ok"


homepage.install(app, templates, _require_homepage_admin, {
    "index": home, "recruit": recruit, "biketaja": biketaja,
    "today_dispatch": today_dispatch, "cat_study": cat_study,
    "pocket_blackbox": pocket_blackbox, "appblock": appblock, "recording": recording,
    "attendance": attendance, "local_kiosk": local_kiosk, "kiosk_system": kiosk_system,
    "memo_print": memo_print, "ble_call_system": ble_call_system,
}, lambda code: _check_poket_auth(code), _homepage_check_area, SITE_URL)
