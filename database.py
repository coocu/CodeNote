"""Shared PostgreSQL storage for the staff ledger and public site settings."""
import hashlib
import os
from pathlib import Path
from uuid import uuid4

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
            CREATE TABLE IF NOT EXISTS codenote_key_catalog (
                id INTEGER PRIMARY KEY, product JSONB NOT NULL,
                revision INTEGER NOT NULL DEFAULT 1
            )
        """)
        # The original table used explicit IDs. Install the identity once, preserving
        # existing IDs and never importing the seed again after the last deletion.
        if not db.execute("""
            SELECT pg_get_serial_sequence('codenote_key_catalog', 'id') AS seq
        """).fetchone()["seq"]:
            if not db.execute("SELECT 1 FROM codenote_key_catalog LIMIT 1").fetchone():
                source = Path(__file__).parent / "resources" / "key_catalog.json"
                db.execute("""
                    INSERT INTO codenote_key_catalog (id, product)
                    SELECT n, item FROM jsonb_array_elements(%s::jsonb) WITH ORDINALITY AS seed(item, n)
                """, (source.read_text(encoding="utf-8"),))
            db.execute("ALTER TABLE codenote_key_catalog ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY")
            db.execute("""
                SELECT setval(pg_get_serial_sequence('codenote_key_catalog', 'id'),
                              COALESCE(MAX(id), 0) + 1, false) FROM codenote_key_catalog
            """)
        db.execute("""
            CREATE TABLE IF NOT EXISTS codenote_partner_files (
                id UUID PRIMARY KEY, filename TEXT NOT NULL,
                size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0),
                uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now()
            )
        """)
        # Pre-folder installations can contain several files with the same name.
        # Keep their names and IDs intact at the root, including when importing a v1/v2 ZIP.
        db.execute("""
            ALTER TABLE codenote_partner_files
                ADD COLUMN IF NOT EXISTS parent_id UUID REFERENCES codenote_partner_files(id) ON DELETE CASCADE,
                ADD COLUMN IF NOT EXISTS is_folder BOOLEAN NOT NULL DEFAULT FALSE
                    CHECK (NOT is_folder OR size_bytes = 0)
        """)
        db.execute("""
            CREATE UNIQUE INDEX IF NOT EXISTS codenote_partner_sibling_name_idx
            ON codenote_partner_files (parent_id, filename)
        """)
        db.execute("""
            CREATE UNIQUE INDEX IF NOT EXISTS codenote_partner_root_folder_idx
            ON codenote_partner_files (filename) WHERE parent_id IS NULL AND is_folder
        """)
        db.execute("""
            CREATE TABLE IF NOT EXISTS codenote_partner_chunks (
                file_id UUID NOT NULL REFERENCES codenote_partner_files(id) ON DELETE CASCADE,
                part INTEGER NOT NULL CHECK (part >= 0), content BYTEA NOT NULL,
                PRIMARY KEY (file_id, part)
            )
        """)
        db.execute("""
            CREATE TABLE IF NOT EXISTS codenote_phone_files (
                id UUID PRIMARY KEY,
                parent_id UUID REFERENCES codenote_phone_files(id) ON DELETE CASCADE,
                filename TEXT NOT NULL, is_folder BOOLEAN NOT NULL,
                size_bytes BIGINT NOT NULL CHECK (size_bytes >= 0 AND (NOT is_folder OR size_bytes = 0)),
                uploaded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
                CHECK (parent_id <> id), UNIQUE (parent_id, filename)
            )
        """)
        # A NULL parent denotes the root and isn't covered by the sibling constraint.
        db.execute("""
            CREATE UNIQUE INDEX IF NOT EXISTS codenote_phone_root_name_idx
            ON codenote_phone_files (filename) WHERE parent_id IS NULL
        """)
        db.execute("""
            CREATE TABLE IF NOT EXISTS codenote_phone_chunks (
                file_id UUID NOT NULL REFERENCES codenote_phone_files(id) ON DELETE CASCADE,
                part INTEGER NOT NULL CHECK (part >= 0), content BYTEA NOT NULL,
                PRIMARY KEY (file_id, part)
            )
        """)
        db.execute("""
            CREATE TABLE IF NOT EXISTS codenote_site_state (
                id SMALLINT PRIMARY KEY CHECK (id = 1),
                enabled BOOLEAN NOT NULL, notice_enabled BOOLEAN NOT NULL,
                notice_content TEXT NOT NULL
            )
        """)
        db.execute("""
            CREATE TABLE IF NOT EXISTS codenote_homepage (
                id SMALLINT PRIMARY KEY CHECK (id = 1),
                revision UUID NOT NULL, pages JSONB NOT NULL
            )
        """)
        db.execute("""
            INSERT INTO codenote_homepage (id, revision, pages)
            VALUES (1, %s, '{}'::jsonb) ON CONFLICT (id) DO NOTHING
        """, (uuid4(),))
        db.execute("""
            CREATE TABLE IF NOT EXISTS codenote_homepage_images (
                id UUID PRIMARY KEY, mime TEXT NOT NULL, content BYTEA NOT NULL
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
        db.execute("""ALTER TABLE codenote_site_state ADD COLUMN IF NOT EXISTS
            ledger_key_salt UUID NOT NULL DEFAULT gen_random_uuid()""")
        db.execute("""CREATE TABLE IF NOT EXISTS codenote_ledger_access_keys (
            id UUID PRIMARY KEY, verifier BYTEA UNIQUE NOT NULL, label TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now())""")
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
        # Internal cash transfers never appear as ledger income or expenses.
        db.execute("""CREATE TABLE IF NOT EXISTS codenote_ledger_safebox (
            month_start DATE PRIMARY KEY CHECK (EXTRACT(DAY FROM month_start) = 1),
            net_deposit BIGINT NOT NULL)""")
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


def _ledger_key_verifier(db, code):
    salt = db.execute("SELECT ledger_key_salt FROM codenote_site_state WHERE id = 1").fetchone()
    return hashlib.pbkdf2_hmac("sha256", code.encode("utf-8"), salt["ledger_key_salt"].bytes, 600_000)


def register_ledger_key(code, label):
    with connect() as db:
        return db.execute("""
            INSERT INTO codenote_ledger_access_keys (id, verifier, label) VALUES (%s, %s, %s)
            ON CONFLICT (verifier) DO NOTHING RETURNING id
        """, (uuid4(), _ledger_key_verifier(db, code), label)).fetchone() is not None


def lookup_ledger_key(code):
    with connect() as db:
        row = db.execute("SELECT id FROM codenote_ledger_access_keys WHERE verifier = %s",
                         (_ledger_key_verifier(db, code),)).fetchone()
        return row["id"] if row else None


def ledger_key_exists(key_id):
    with connect() as db:
        return db.execute("SELECT 1 FROM codenote_ledger_access_keys WHERE id = %s", (key_id,)).fetchone() is not None


def list_ledger_keys():
    with connect() as db:
        return db.execute("SELECT id, label, created_at FROM codenote_ledger_access_keys ORDER BY created_at, id").fetchall()


def remove_ledger_key(key_id):
    with connect() as db:
        db.execute("DELETE FROM codenote_ledger_access_keys WHERE id = %s", (key_id,))
