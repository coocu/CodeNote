import secrets
import threading
import time
from dataclasses import dataclass, replace
from uuid import UUID

from fastapi import HTTPException, Request
import database

STAFF_SESSION_COOKIE = "codenote_staff_session"
PARTNER_SESSION_COOKIE = "codenote_partner_session"
PHONE_SESSION_COOKIE = "codenote_phone_session"
CATALOG_SESSION_COOKIE = "codenote_catalog_session"
STAFF_SESSION_SECONDS = 30 * 60


@dataclass(frozen=True)
class StaffSession:
    expires_at: float
    area: str
    manager: bool
    ledger_key_id: UUID | None
    hq_access: bool = False

    @property
    def ledger_manager(self):
        return self.area in ("staff", "ledger") and self.manager


_sessions = {}
_lock = threading.Lock()


def is_ledger_security_key(code):
    return code == "codenote.kyh"


def issue_staff_session(approved_code, ledger_key_id=None, *, area="staff"):
    now = time.time()
    token = secrets.token_urlsafe(32)
    with _lock:
        for expired in [key for key, value in _sessions.items() if value.expires_at <= now]:
            del _sessions[expired]
        _sessions[token] = StaffSession(now + STAFF_SESSION_SECONDS, area, is_ledger_security_key(approved_code), ledger_key_id)
    return token


def _session(request, cookie):
    with _lock:
        session = _sessions.get(request.cookies.get(cookie))
        return session if session and session.expires_at > time.time() else None


def staff_session(request: Request):
    session = _session(request, STAFF_SESSION_COOKIE)
    return session if session and session.area == "staff" else None


def _set_hq_access(request: Request, enabled: bool) -> bool:
    # Grant access only to this staff login, without extending it or elevating ledger rights.
    token = request.cookies.get(STAFF_SESSION_COOKIE)
    with _lock:
        session = _sessions.get(token)
        if not session or session.area != "staff" or session.expires_at <= time.time():
            return False
        _sessions[token] = replace(session, hq_access=enabled)
        return True


def grant_hq(request: Request) -> bool:
    return _set_hq_access(request, True)


def revoke_hq(request: Request) -> bool:
    return _set_hq_access(request, False)


def has_hq_access(request: Request) -> bool:
    session = staff_session(request)
    return bool(session and session.hq_access)


def clear_session(request, cookie, area):
    token = request.cookies.get(cookie)
    with _lock:
        session = _sessions.get(token)
        if session and session.area == area:
            _sessions.pop(token)


def require_catalog(request: Request):
    session = _session(request, CATALOG_SESSION_COOKIE)
    if not session or session.area != "catalog" or not session.manager:
        raise HTTPException(403, "권한이 없습니다")


def require_phone(request: Request):
    session = _session(request, PHONE_SESSION_COOKIE)
    if not session or session.area != "phone":
        raise HTTPException(401, "인증불가")
    return session


def require_phone_manager(request: Request):
    session = require_phone(request)
    if not session.manager:
        raise HTTPException(403, "권한이 없습니다")
    return session


def require_partner(request: Request):
    session = _session(request, PARTNER_SESSION_COOKIE)
    if not session or session.area != "partner":
        raise HTTPException(401, "인증불가")
    return session


def require_partner_manager(request: Request):
    if not require_partner(request).manager:
        raise HTTPException(403, "권한이 없습니다")


def ledger_session(request: Request):
    session = _session(request, STAFF_SESSION_COOKIE)
    if not session or session.area not in ("ledger", "staff"):
        return None
    if session.ledger_manager or (session.ledger_key_id is not None and database.ledger_key_exists(session.ledger_key_id)):
        return session
    return None


def require_ledger(request: Request):
    session = ledger_session(request)
    if not session:
        raise HTTPException(401, "가계부 인증이 필요합니다.")
    return session


def require_ledger_manager(request: Request):
    if not require_ledger(request).ledger_manager:
        raise HTTPException(403, "가계부 관리 권한이 필요합니다.")
