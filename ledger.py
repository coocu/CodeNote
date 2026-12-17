from datetime import date, datetime
from typing import Annotated, Literal
from urllib.parse import quote
from uuid import UUID
from zoneinfo import ZoneInfo

from fastapi import BackgroundTasks, APIRouter, Depends, HTTPException, Path, Query, Request
from fastapi.responses import HTMLResponse, RedirectResponse, Response
from fastapi.templating import Jinja2Templates
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

import homepage
from ledger_mobile import full_admin
from ledger_push import enqueue, wake
from database import connect
from ledger_export import export_year
from staff_sessions import ledger_session, require_ledger, require_ledger_manager

router = APIRouter()
templates = Jinja2Templates(directory="templates")
KOREA = ZoneInfo("Asia/Seoul")
PRIVATE = {"Cache-Control": "private, no-store"}
Amount = Annotated[int, Field(strict=True, ge=0, le=999_999_999_999)]
Year = Annotated[int, Path(ge=1901, le=9998)]
Month = Annotated[int, Path(ge=1, le=12)]


def today_kst():
    return datetime.now(KOREA).date()


class Entry(BaseModel):
    model_config = ConfigDict(extra="forbid")
    item: str = Field(min_length=1, max_length=250)
    amounts: list[Amount | None] = Field(min_length=6, max_length=6)

    @field_validator("item")
    @classmethod
    def clean_item(cls, item):
        item = item.strip()
        if not item or any(ord(c) < 32 or 0xD800 <= ord(c) <= 0xDFFF or c in "\ufffe\uffff" for c in item):
            raise ValueError("항목을 확인해 주세요.")
        return item

    @field_validator("amounts")
    @classmethod
    def check_amounts(cls, amounts):
        if all(amount is None for amount in amounts):
            raise ValueError("금액을 한 칸 이상 입력해 주세요.")
        return amounts


class NewEntry(Entry):
    id: UUID
    entry_date: date | None = Field(default=None, ge=date(1901, 1, 1), le=date(9998, 12, 31))
    expected_date: date | None = None

    @model_validator(mode="after")
    def check_date_selection(self):
        if (self.entry_date is None) == (self.expected_date is None):
            raise ValueError("거래일을 선택해 주세요.")
        return self


class EditedEntry(Entry):
    revision: int = Field(ge=1)


class Review(BaseModel):
    decision: Literal["approve", "reject"]


class SafeboxTransfer(BaseModel):
    model_config = ConfigDict(extra="forbid")
    change: int = Field(strict=True, ge=-999_999_999_999, le=999_999_999_999)
    expected_balance: int = Field(strict=True, ge=0)
    expected_cash: int = Field(strict=True)


def entries_between(start, end, include_pending=False):
    """Read opening balances and transactions from the same database snapshot."""
    with connect() as db:
        db.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
        opening = db.execute("""
            SELECT COALESCE(SUM(amounts[1]), 0) - COALESCE(SUM(amounts[4]), 0) AS transfer,
                   COALESCE(SUM(amounts[2]), 0) - COALESCE(SUM(amounts[5]), 0) AS card,
                   COALESCE(SUM(amounts[3]), 0) - COALESCE(SUM(amounts[6]), 0) AS cash,
                   COALESCE((SELECT SUM(net_deposit) FROM codenote_ledger_safebox
                             WHERE month_start < %s), 0) AS box_opening,
                   COALESCE((SELECT SUM(net_deposit) FROM codenote_ledger_safebox
                             WHERE month_start < %s), 0) AS box_balance
            FROM codenote_ledger
            WHERE NOT deleted AND approval_status = 'approved' AND entry_date < %s
        """, (start, end, start)).fetchone()
        rows = db.execute("""
            SELECT id, entry_date, item, amounts, revision, approval_status FROM codenote_ledger
            WHERE NOT deleted AND (
                (approval_status = 'approved' AND entry_date >= %s AND entry_date < %s)
                OR (%s AND approval_status = 'pending')
            )
            ORDER BY entry_date, created_at, id
        """, (start, end, include_pending)).fetchall()
    balances = [int(opening[key]) for key in ("transfer", "card", "cash")]
    box = {"opening": int(opening["box_opening"]), "balance": int(opening["box_balance"])}
    return balances, rows, box


@router.get("/staff/ledger")
def ledger_page(request: Request):
    session = ledger_session(request)
    if not session:
        return RedirectResponse("/?contact=ledger", status_code=303, headers=PRIVATE)
    html = templates.get_template("ledger.html").render(
        request=request, manager=session.ledger_manager, today=today_kst().isoformat())
    page = "ledger" if session.ledger_manager else "ledger_user"
    return HTMLResponse(homepage.public_html(page, html), headers=PRIVATE)


@router.get("/api/staff/ledger/{year}/{month}")
def staff_month(year: Year, month: Month, response: Response, session=Depends(require_ledger)):
    return month_entries(year, month, response, session.ledger_manager)


@router.get("/api/staff/ledger/calendar/{year}/{month}", dependencies=[Depends(require_ledger)])
def staff_calendar(year: Year, month: Month, response: Response):
    start = date(year, month, 1)
    end = date(year + month // 12, month % 12 + 1, 1)
    response.headers.update(PRIVATE)
    with connect() as db:
        days = db.execute("""
            SELECT entry_date,
                   SUM(COALESCE(amounts[1], 0) + COALESCE(amounts[2], 0) + COALESCE(amounts[3], 0)) AS income,
                   SUM(COALESCE(amounts[4], 0) + COALESCE(amounts[5], 0) + COALESCE(amounts[6], 0)) AS expense
            FROM codenote_ledger
            WHERE approval_status = 'approved' AND NOT deleted AND entry_date >= %s AND entry_date < %s
            GROUP BY entry_date ORDER BY entry_date
        """, (start, end)).fetchall()
    return {"today": today_kst(), "days": [
        {"date": row["entry_date"], "income": str(row["income"]), "expense": str(row["expense"])}
        for row in days
    ]}


@router.get("/api/mobile/ledger/{year:int}/{month:int}", dependencies=[Depends(full_admin)])
def mobile_month(year: Year, month: Month, response: Response):
    return month_entries(year, month, response, True)


def month_entries(year, month, response, include_pending):
    start = date(year, month, 1)
    end = date(year + month // 12, month % 12 + 1, 1)
    response.headers.update(PRIVATE)
    opening, rows, box = entries_between(start, end, include_pending)
    approved = [r for r in rows if r["approval_status"] == "approved"]
    box["cash"] = opening[2] + sum((r["amounts"][2] or 0) - (r["amounts"][5] or 0) for r in approved)
    return {"today": today_kst(), "opening": opening, "safebox": box,
            "entries": approved,
            "pending": [r for r in rows if r["approval_status"] == "pending"]}


@router.post("/api/staff/ledger/safebox/{year}/{month}", dependencies=[Depends(require_ledger_manager)])
@router.post("/api/mobile/ledger/safebox/{year:int}/{month:int}", dependencies=[Depends(full_admin)])
def transfer_safebox(year: Year, month: Month, transfer: SafeboxTransfer, response: Response):
    if not transfer.change:
        raise HTTPException(422, "1원 이상 입력해 주세요.")
    start = date(year, month, 1)
    response.headers.update(PRIVATE)
    with connect() as db:
        # Serialize transfers, including edits to different months that share a carry-over.
        db.execute("LOCK TABLE codenote_ledger_safebox IN EXCLUSIVE MODE")
        db.execute("LOCK TABLE codenote_ledger IN SHARE MODE")
        row = db.execute("""
            SELECT COALESCE(SUM(amounts[3]), 0) - COALESCE(SUM(amounts[6]), 0) AS cash,
                   COALESCE((SELECT SUM(net_deposit) FROM codenote_ledger_safebox
                             WHERE month_start < %s), 0) AS opening,
                   COALESCE((SELECT SUM(net_deposit) FROM codenote_ledger_safebox
                             WHERE month_start <= %s), 0) AS balance
            FROM codenote_ledger
            WHERE NOT deleted AND approval_status = 'approved' AND entry_date < %s
        """, (start, start, date(year + month // 12, month % 12 + 1, 1))).fetchone()
        cash, balance = int(row["cash"]), int(row["balance"])
        if cash != transfer.expected_cash or balance != transfer.expected_balance:
            raise HTTPException(409, "현금 잔액이 변경됐습니다. 다시 불러온 뒤 확인해 주세요.")
        updated = balance + transfer.change
        if updated < 0:
            raise HTTPException(422, "세이프박스 잔액보다 많이 꺼낼 수 없습니다.")
        if transfer.change > 0 and updated > cash:
            raise HTTPException(422, "시재보다 많이 넣을 수 없습니다.")
        if transfer.change < 0:
            # A backdated withdrawal must leave enough for all later withdrawals.
            future = db.execute("""
                SELECT MIN(running) AS lowest FROM (
                    SELECT SUM(net_deposit) OVER (ORDER BY month_start) AS running
                    FROM codenote_ledger_safebox WHERE month_start > %s
                ) AS later
            """, (start,)).fetchone()
            if updated + int(future["lowest"] or 0) < 0:
                raise HTTPException(422, "이후 월에 이미 꺼낸 금액을 확인해 주세요.")
        db.execute("""
            INSERT INTO codenote_ledger_safebox (month_start, net_deposit) VALUES (%s, %s)
            ON CONFLICT (month_start) DO UPDATE
            SET net_deposit = codenote_ledger_safebox.net_deposit + EXCLUDED.net_deposit
        """, (start, transfer.change))
    return {"opening": int(row["opening"]), "balance": updated, "cash": cash}


@router.post("/api/staff/ledger")
def staff_create(entry: NewEntry, tasks: BackgroundTasks, session=Depends(require_ledger)):
    return create_entry(entry, tasks, session.ledger_manager)


@router.post("/api/mobile/ledger", dependencies=[Depends(full_admin)])
def mobile_create(entry: NewEntry, tasks: BackgroundTasks):
    return create_entry(entry, tasks, True)


def create_entry(entry, tasks, can_post):
    today = today_kst()
    selected = entry.entry_date or entry.expected_date
    stale_default = entry.expected_date is not None and entry.expected_date != today
    with connect() as db:
        if not stale_default:
            row = db.execute("""
                INSERT INTO codenote_ledger (id, entry_date, item, amounts, approval_status)
                VALUES (%s, %s, %s, %s, %s) ON CONFLICT (id) DO NOTHING
                RETURNING id, entry_date, revision, approval_status
            """, (entry.id, selected, entry.item, entry.amounts, "approved" if can_post else "pending")).fetchone()
            if row:
                enqueue(db, row, "create" if can_post else "request")
                tasks.add_task(wake.set)
                return row
        # A retry after a lost response (including after midnight) must not add a second row.
        saved = db.execute("""
            SELECT id, entry_date, revision, approval_status FROM codenote_ledger
            WHERE id = %s AND entry_date = %s AND item = %s
            AND amounts = %s::bigint[] AND revision = 1 AND NOT deleted
        """, (entry.id, selected, entry.item, entry.amounts)).fetchone()
        if saved:
            return saved
        if stale_default:
            raise HTTPException(409, detail={"code": "date_changed", "today": today.isoformat()})
        raise HTTPException(409, "이미 처리된 거래입니다. 내역을 확인해 주세요.")


def check_revision(row):
    if not row:
        raise HTTPException(409, "다른 직원이 수정하거나 삭제했습니다. 다시 불러와 확인해 주세요.")
    return row


@router.post("/api/staff/ledger/{entry_id}/review", dependencies=[Depends(require_ledger_manager)])
@router.post("/api/mobile/ledger/{entry_id:uuid}/review", dependencies=[Depends(full_admin)])
def review_entry(entry_id: UUID, review: Review, tasks: BackgroundTasks):
    approved = review.decision == "approve"
    with connect() as db:
        row = db.execute("""
            UPDATE codenote_ledger SET approval_status = %s
            WHERE id = %s AND approval_status = 'pending' AND NOT deleted
            RETURNING id, entry_date, item, amounts, revision, approval_status
        """, ("approved" if approved else "rejected", entry_id)).fetchone()
        if not row:
            raise HTTPException(409, "이미 처리되었거나 승인 대기 중인 거래를 찾을 수 없습니다.")
        if approved:
            enqueue(db, row, "approve")
            tasks.add_task(wake.set)
        return row


@router.put("/api/staff/ledger/{entry_id}", dependencies=[Depends(require_ledger_manager)])
@router.put("/api/mobile/ledger/{entry_id:uuid}", dependencies=[Depends(full_admin)])
def edit_entry(entry_id: UUID, entry: EditedEntry, tasks: BackgroundTasks):
    with connect() as db:
        row = check_revision(db.execute("""
            UPDATE codenote_ledger SET item = %s, amounts = %s, revision = revision + 1
            WHERE id = %s AND revision = %s AND approval_status = 'approved' AND NOT deleted
            RETURNING id, revision, entry_date
        """, (entry.item, entry.amounts, entry_id, entry.revision)).fetchone())
        enqueue(db, row, "update")
        tasks.add_task(wake.set)
        return {"id": row["id"], "revision": row["revision"]}


@router.delete("/api/staff/ledger/{entry_id}", dependencies=[Depends(require_ledger_manager)])
@router.delete("/api/mobile/ledger/{entry_id:uuid}", dependencies=[Depends(full_admin)])
def delete_entry(entry_id: UUID, revision: Annotated[int, Query(ge=1)], tasks: BackgroundTasks):
    with connect() as db:
        row = check_revision(db.execute("""
            UPDATE codenote_ledger SET deleted = TRUE, revision = revision + 1
            WHERE id = %s AND revision = %s AND approval_status = 'approved' AND NOT deleted
            RETURNING id, revision, entry_date
        """, (entry_id, revision)).fetchone())
        enqueue(db, row, "delete")
        tasks.add_task(wake.set)
        return {"id": row["id"], "revision": row["revision"]}


@router.get("/staff/ledger/export/{year}", dependencies=[Depends(require_ledger_manager)])
@router.get("/api/mobile/ledger/export/{year}", dependencies=[Depends(full_admin)])
def download_ledger(year: Year):
    opening, rows, _ = entries_between(date(year, 1, 1), date(year + 1, 1, 1))
    name = quote(f"CodeNote 가계부 {year}년.xlsx")
    return Response(export_year(year, rows, opening),
                    media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    headers={**PRIVATE, "Content-Disposition": f"attachment; filename*=UTF-8''{name}"})
