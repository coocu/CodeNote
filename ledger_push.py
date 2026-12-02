"""Deliver committed changes to currently authorized native app installations."""
import base64
import json
import logging
import os
import threading
import time
from functools import lru_cache
from uuid import uuid4

import httpx
import jwt
from cryptography.fernet import InvalidToken
from fastapi import HTTPException
from google.auth.transport.requests import Request as GoogleRequest
from google.oauth2 import service_account

from database import connect
from ledger_mobile import session_cipher, verify_full

wake = threading.Event()
log = logging.getLogger(__name__)
labels = {"create": "등록", "update": "수정", "delete": "삭제"}


def enqueue(db, row, operation):
    db.execute("""INSERT INTO codenote_ledger_notifications (event_id, device_id, month, operation)
        SELECT %s, id, %s, %s FROM codenote_ledger_devices""",
               (uuid4(), row["entry_date"].strftime("%Y-%m"), operation))


@lru_cache(maxsize=1)
def apple_jwt(period):
    key = base64.b64decode(os.environ["APNS_PRIVATE_KEY_BASE64"]).decode()
    return jwt.encode({"iss": os.environ["APNS_TEAM_ID"], "iat": int(time.time())}, key,
                      algorithm="ES256", headers={"kid": os.environ["APNS_KEY_ID"]})


@lru_cache(maxsize=1)
def google_credentials():
    info = json.loads(base64.b64decode(os.environ["FCM_SERVICE_ACCOUNT_JSON_BASE64"]))
    return service_account.Credentials.from_service_account_info(
        info, scopes=["https://www.googleapis.com/auth/firebase.messaging"])


def send(client, row):
    month = row["month"]
    prefix = f"{int(month[5:])}월 가계부"
    if row["operation"] == "request":
        body = f"{prefix}에 승인할 거래가 있습니다."
    elif row["operation"] == "approve":
        body = f"{prefix}에 승인된 거래가 반영되었습니다."
    else:
        body = f"{prefix} 거래가 {labels[row['operation']]}되었습니다."
    data = {"type": "ledger_change", "month": month, "event_id": str(row["event_id"])}
    if row["platform"] == "ios":
        host = "api.sandbox.push.apple.com" if row["environment"] == "sandbox" else "api.push.apple.com"
        response = client.post(f"https://{host}/3/device/{row['token']}", headers={
            "authorization": "bearer " + apple_jwt(int(time.time()) // 2400),
            "apns-topic": os.environ["APNS_BUNDLE_ID"], "apns-push-type": "alert",
            "apns-priority": "10", "apns-collapse-id": str(row["event_id"]),
        }, json={"aps": {"alert": {"title": "CodeNote 가계부", "body": body}, "sound": "default"}, **data})
        if response.status_code == 410 or (response.status_code == 400 and
                response.json().get("reason") == "BadDeviceToken"):
            return False
    else:
        creds = google_credentials()
        if not creds.valid:
            creds.refresh(lambda **kw: GoogleRequest()(**{**kw, "timeout": 10}))
        project = os.environ["FCM_PROJECT_ID"]
        response = client.post(f"https://fcm.googleapis.com/v1/projects/{project}/messages:send",
                               headers={"Authorization": "Bearer " + creds.token},
                               json={"message": {"token": row["token"], "android": {"priority": "high"},
                                                 "data": {**data, "title": "CodeNote 가계부", "body": body}}})
        if response.status_code == 404 and any(d.get("errorCode") == "UNREGISTERED"
                for d in response.json().get("error", {}).get("details", [])):
            return False
    response.raise_for_status()
    return True


def deliver_one(client):
    with connect() as db:
        row = db.execute("""SELECT n.*, d.platform, d.proof, d.token, d.environment
            FROM codenote_ledger_notifications n JOIN codenote_ledger_devices d ON d.id=n.device_id
            WHERE n.due_at<=now() ORDER BY n.due_at LIMIT 1 FOR UPDATE OF n SKIP LOCKED FOR NO KEY UPDATE OF d SKIP LOCKED""").fetchone()
        if not row:
            delay = db.execute("""SELECT extract(epoch FROM min(due_at)-now()) AS delay
                                  FROM codenote_ledger_notifications""").fetchone()["delay"]
            return 1800 if delay is None else max(1, min(float(delay), 1800))
        try:
            token = session_cipher().decrypt(row["proof"].encode()).decode()
            verify_full(row["platform"], token)
            valid = send(client, row)
        except InvalidToken:
            valid = False
        except HTTPException as exc:
            if exc.status_code in (401, 403):
                valid = False
            else:
                valid = None
        except Exception as exc:
            # Provider exceptions can include device tokens in URLs. Log only the error class.
            log.warning("Ledger delivery deferred (%s, %s)", row["platform"], type(exc).__name__)
            valid = None
        key = (row["event_id"], row["device_id"])
        if valid is False:
            db.execute("DELETE FROM codenote_ledger_devices WHERE id=%s", (row["device_id"],))
        elif valid or row["attempts"] >= 11:
            db.execute("DELETE FROM codenote_ledger_notifications WHERE event_id=%s AND device_id=%s", key)
        else:
            delay = min(3600, 10 * 2 ** row["attempts"])
            db.execute("""UPDATE codenote_ledger_notifications SET attempts=attempts+1,
                due_at=now()+%s*interval '1 second' WHERE event_id=%s AND device_id=%s""", (delay, *key))
    return 0


def run(stop):
    with httpx.Client(http2=True, timeout=10) as client:
        while not stop.is_set():
            wake.clear()
            try:
                delay = deliver_one(client)
            except Exception as exc:
                log.warning("Ledger notification queue unavailable (%s)", type(exc).__name__)
                delay = 30
            if delay and not stop.is_set():
                wake.wait(delay)
