"""Shared PostgreSQL storage for the staff ledger and public site settings."""
import os

import psycopg
from psycopg.rows import dict_row


def connect():
    url = os.environ.get("DATABASE_URL")
    if not url:
        raise RuntimeError("Neon 연결 주소를 DATABASE_URL에 설정해 주세요.")
    return psycopg.connect(url, row_factory=dict_row, connect_timeout=12)


def initialize():
    with connect() as db:
        # Keep concurrent starts from racing during table creation.
        db.execute("SELECT pg_advisory_xact_lock(680549132)")
        db.execute("""
            CREATE TABLE IF NOT EXISTS codenote_site_state (
                id SMALLINT PRIMARY KEY CHECK (id = 1),
                enabled BOOLEAN NOT NULL, notice_enabled BOOLEAN NOT NULL,
                notice_content TEXT NOT NULL
            )
        """)
        db.execute("""
            CREATE TABLE IF NOT EXISTS codenote_ledger (
                id UUID PRIMARY KEY, entry_date DATE NOT NULL,
                item TEXT NOT NULL, amounts BIGINT[] NOT NULL
                    CHECK (cardinality(amounts) = 6),
                revision INTEGER NOT NULL DEFAULT 1,
                deleted BOOLEAN NOT NULL DEFAULT FALSE,
                created_at TIMESTAMPTZ NOT NULL DEFAULT now()
            )
        """)
        # Historical entries were posted immediately. Preserve that status across deployments.
        db.execute("""ALTER TABLE codenote_ledger ADD COLUMN IF NOT EXISTS
            approval_status TEXT NOT NULL DEFAULT 'approved'
            CHECK (approval_status IN ('pending', 'approved', 'rejected'))""")
        db.execute("""CREATE INDEX IF NOT EXISTS codenote_ledger_pending_idx
            ON codenote_ledger (entry_date, created_at, id) WHERE approval_status='pending' AND NOT deleted""")
        db.execute("""
            CREATE INDEX IF NOT EXISTS codenote_ledger_date_idx
            ON codenote_ledger (entry_date, created_at, id) WHERE NOT deleted
        """)
        db.execute("""CREATE TABLE IF NOT EXISTS codenote_ledger_devices (
            id UUID PRIMARY KEY, platform TEXT NOT NULL, token TEXT NOT NULL, environment TEXT NOT NULL,
            proof TEXT NOT NULL, session_id TEXT NOT NULL, UNIQUE(platform,token))""")
        db.execute("""CREATE TABLE IF NOT EXISTS codenote_ledger_notifications (
            event_id UUID NOT NULL, device_id UUID NOT NULL REFERENCES codenote_ledger_devices(id) ON DELETE CASCADE,
            month TEXT NOT NULL, operation TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
            due_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY(event_id,device_id))""")
        db.execute("""
            INSERT INTO codenote_site_state (id, enabled, notice_enabled, notice_content)
            VALUES (1, FALSE, FALSE, '') ON CONFLICT (id) DO NOTHING
        """)


def site_state():
    with connect() as db:
        state = db.execute("""
            SELECT enabled, notice_enabled, notice_content FROM codenote_site_state WHERE id = 1
        """).fetchone()
        if state is None:
            raise RuntimeError("공지·채용 설정 행을 찾지 못했습니다.")
        return state


def set_recruit(enabled):
    with connect() as db:
        return db.execute("""
            UPDATE codenote_site_state SET enabled = %s WHERE id = 1 RETURNING enabled
        """, (enabled,)).fetchone()["enabled"]


def set_notice(enabled, content):
    with connect() as db:
        return db.execute("""
            UPDATE codenote_site_state SET notice_enabled = %s, notice_content = %s
            WHERE id = 1 RETURNING notice_enabled AS enabled, notice_content AS content
        """, (enabled, content)).fetchone()
