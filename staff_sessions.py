import secrets
import threading
import time
from dataclasses import dataclass

from fastapi import HTTPException, Request

STAFF_SESSION_COOKIE = "codenote_staff_session"
STAFF_SESSION_SECONDS = 30 * 60


@dataclass(frozen=True)
class StaffSession:
    expires_at: float
    ledger_manager: bool


_sessions = {}
_lock = threading.Lock()


def issue_staff_session(approved_code):
    now = time.time()
    token = secrets.token_urlsafe(32)
    with _lock:
        for expired in [key for key, value in _sessions.items() if value.expires_at <= now]:
            del _sessions[expired]
        _sessions[token] = StaffSession(now + STAFF_SESSION_SECONDS, "codenote" in approved_code.lower())
    return token


def staff_session(request: Request):
    with _lock:
        session = _sessions.get(request.cookies.get(STAFF_SESSION_COOKIE))
        return session if session and session.expires_at > time.time() else None


def require_staff(request: Request):
    session = staff_session(request)
    if not session:
        raise HTTPException(401, "직원 인증이 필요합니다.")
    return session


def require_ledger_manager(request: Request):
    if not require_staff(request).ledger_manager:
        raise HTTPException(403, "가계부 관리 권한이 필요합니다.")
