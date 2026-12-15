"""Editable reference list, independent of the rules that validate live keys."""
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel, ConfigDict, Field

import database
from staff_sessions import require_catalog

router = APIRouter(prefix="/api/key-catalog", dependencies=[Depends(require_catalog)])


class KeyRule(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    feature: str = Field(default="", max_length=240)
    key: str = Field(min_length=1, max_length=512)
    platform: str = Field(min_length=1, max_length=120)


class ProductEdit(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    revision: int = Field(strict=True, ge=1)
    name: str = Field(min_length=1, max_length=160)
    category: Literal["어플", "프로그램", "서버"]
    rules: list[KeyRule] = Field(min_length=1, max_length=100)


@router.get("")
def catalog(response: Response):
    response.headers["Cache-Control"] = "private, no-store"
    with database.connect() as db:
        products = db.execute("SELECT id, revision, product FROM codenote_key_catalog ORDER BY id").fetchall()
    return {"products": products}


@router.put("/{product_id:int}")
def edit_product(product_id: int, edit: ProductEdit, response: Response):
    response.headers["Cache-Control"] = "private, no-store"
    if len({(rule.feature, rule.key, rule.platform) for rule in edit.rules}) != len(edit.rules):
        raise HTTPException(422, "같은 내용의 행이 두 개 있습니다.")
    content = edit.model_dump_json(exclude={"revision"})
    if "\\u0000" in content:
        raise HTTPException(422, "입력 내용을 확인해 주세요.")
    with database.connect() as db:
        row = db.execute("""
            UPDATE codenote_key_catalog SET product = %s::jsonb, revision = revision + 1
            WHERE id = %s AND revision = %s RETURNING id, revision, product
        """, (content, product_id, edit.revision)).fetchone()
        if not row:
            raise HTTPException(409, "다른 곳에서 변경된 항목입니다. 목록을 새로 불러와 주세요.")
    return row
