from datetime import date, datetime
from typing import Annotated
from urllib.parse import quote
from uuid import UUID
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Request
from fastapi.responses import RedirectResponse, Response
from fastapi.templating import Jinja2Templates
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from database import connect
from ledger_export import export_year
from staff_sessions import require_ledger_manager, require_staff, staff_session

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


def entries_between(start, end):
    with connect() as db:
        return db.execute("""
            SELECT id, entry_date, item, amounts, revision FROM codenote_ledger
            WHERE entry_date >= %s AND entry_date < %s AND NOT deleted
            ORDER BY entry_date, created_at, id
        """, (start, end)).fetchall()


@router.get("/staff/ledger")
def ledger_page(request: Request):
    session = staff_session(request)
    if not session:
        return RedirectResponse("/?staff=auth", status_code=303, headers=PRIVATE)
    return templates.TemplateResponse(request=request, name="ledger.html", headers=PRIVATE, context={
        "manager": session.ledger_manager, "today": today_kst().isoformat(),
    })


@router.get("/api/staff/ledger/{year}/{month}", dependencies=[Depends(require_ledger_manager)])
def month_entries(year: Year, month: Month, response: Response):
    start = date(year, month, 1)
    end = date(year + month // 12, month % 12 + 1, 1)
    response.headers.update(PRIVATE)
    return {"today": today_kst(), "entries": entries_between(start, end)}


@router.post("/api/staff/ledger", dependencies=[Depends(require_staff)])
def create_entry(entry: NewEntry):
    today = today_kst()
    selected = entry.entry_date or entry.expected_date
    stale_default = entry.expected_date is not None and entry.expected_date != today
    with connect() as db:
        if not stale_default:
            row = db.execute("""
                INSERT INTO codenote_ledger (id, entry_date, item, amounts)
                VALUES (%s, %s, %s, %s) ON CONFLICT (id) DO NOTHING
                RETURNING id, entry_date, revision
            """, (entry.id, selected, entry.item, entry.amounts)).fetchone()
            if row:
                return row
        # A retry after a lost response (including after midnight) must not add a second row.
        saved = db.execute("""
            SELECT id, entry_date, revision FROM codenote_ledger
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


@router.put("/api/staff/ledger/{entry_id}", dependencies=[Depends(require_ledger_manager)])
def edit_entry(entry_id: UUID, entry: EditedEntry):
    with connect() as db:
        return check_revision(db.execute("""
            UPDATE codenote_ledger SET item = %s, amounts = %s, revision = revision + 1
            WHERE id = %s AND revision = %s AND NOT deleted RETURNING id, revision
        """, (entry.item, entry.amounts, entry_id, entry.revision)).fetchone())


@router.delete("/api/staff/ledger/{entry_id}", dependencies=[Depends(require_ledger_manager)])
def delete_entry(entry_id: UUID, revision: Annotated[int, Query(ge=1)]):
    with connect() as db:
        return check_revision(db.execute("""
            UPDATE codenote_ledger SET deleted = TRUE, revision = revision + 1
            WHERE id = %s AND revision = %s AND NOT deleted RETURNING id, revision
        """, (entry_id, revision)).fetchone())


@router.get("/staff/ledger/export/{year}", dependencies=[Depends(require_ledger_manager)])
def download_ledger(year: Year):
    rows = entries_between(date(year, 1, 1), date(year + 1, 1, 1))
    name = quote(f"CodeNote 가계부 {year}년.xlsx")
    return Response(export_year(year, rows),
                    media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    headers={**PRIVATE, "Content-Disposition": f"attachment; filename*=UTF-8''{name}"})
