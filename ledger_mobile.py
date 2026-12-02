"""Authorize native app sessions using the existing Poket admin service."""
import base64
import hashlib
import os
import re
from functools import lru_cache
from typing import Literal
from uuid import UUID

import httpx
from cryptography.fernet import Fernet
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from database import connect

router = APIRouter(prefix="/api/mobile/ledger")
PROVIDERS = {
    "ios": ("X-Apple-Session", "/apple-admin/session"),
    "android": ("X-Android-Session", "/android-admin/session"),
}


def identity(request: Request):
    found = [(platform, request.headers[header]) for platform, (header, _) in PROVIDERS.items()
             if request.headers.get(header)]
    if len(found) != 1 or len(found[0][1]) > 1024:
        raise HTTPException(401, "인증 앱 로그인이 필요합니다.")
    return found[0]


def verify_full(platform, session):
    header, path = PROVIDERS[platform]
    try:
        response = httpx.get("https://poketserver.onrender.com" + path,
                             headers={header: session}, timeout=10)
        if response.status_code in (401, 403):
            raise HTTPException(response.status_code, "전체 관리자 로그인을 확인해 주세요.")
        response.raise_for_status()
        profile = response.json()["profile"]
        if not isinstance(profile, dict) or profile.get("allowedCategory") != "전체":
            raise HTTPException(403, "전체 관리자만 가계부를 이용할 수 있습니다.")
    except (httpx.HTTPError, ValueError, KeyError, TypeError) as exc:
        raise HTTPException(503, "인증 서버에서 현재 권한을 확인할 수 없습니다.") from exc


def full_admin(credentials=Depends(identity)):
    verify_full(*credentials)
    return credentials


@lru_cache(maxsize=1)
def session_cipher():
    # Keep reusable Poket sessions out of plaintext database backups.
    secret = os.environ["DATABASE_URL"].encode()
    key = hashlib.pbkdf2_hmac("sha256", secret, b"codenote/ledger-device/session/v1", 200_000)
    return Fernet(base64.urlsafe_b64encode(key))


class Device(BaseModel):
    installation: UUID
    token: str = Field(min_length=16, max_length=4096, pattern=r"^[!-~]+$")
    environment: Literal["sandbox", "production"] = "production"


@router.put("/device")
def register_device(device: Device, credentials=Depends(identity)):
    platform, session = credentials
    try:
        verify_full(platform, session)
    except HTTPException as exc:
        if exc.status_code == 403:
            # The same installation and OS token may now belong to a different, restricted login.
            with connect() as db:
                db.execute("DELETE FROM codenote_ledger_devices WHERE id=%s AND platform=%s AND token=%s",
                           (device.installation, platform, device.token))
        raise
    if platform == "ios" and not re.fullmatch(r"(?:[0-9a-fA-F]{2})+", device.token):
        raise HTTPException(422, "아이폰 알림 등록 정보를 확인해 주세요.")
    proof = session_cipher().encrypt(session.encode()).decode()
    session_id = hashlib.sha256(session.encode()).hexdigest()
    with connect() as db:
        db.execute("SELECT pg_advisory_xact_lock(680549133)")
        db.execute("DELETE FROM codenote_ledger_devices WHERE id=%s AND session_id<>%s",
                   (device.installation, session_id))
        db.execute("""DELETE FROM codenote_ledger_devices WHERE platform=%s AND token=%s AND id<>%s""",
                   (platform, device.token, device.installation))
        db.execute("""INSERT INTO codenote_ledger_devices (id, platform, token, environment, proof, session_id)
            VALUES (%s,%s,%s,%s,%s,%s) ON CONFLICT (id) DO UPDATE SET platform=EXCLUDED.platform,
            token=EXCLUDED.token, environment=EXCLUDED.environment, proof=EXCLUDED.proof,
            session_id=EXCLUDED.session_id""",
                   (device.installation, platform, device.token, device.environment, proof, session_id))
    return {"status": "ok"}


@router.delete("/device/{installation}")
def forget_device(installation: UUID, credentials=Depends(identity)):
    platform, session = credentials
    with connect() as db:
        db.execute("DELETE FROM codenote_ledger_devices WHERE id=%s AND platform=%s AND session_id=%s",
                   (installation, platform, hashlib.sha256(session.encode()).hexdigest()))
    return {"status": "ok"}
