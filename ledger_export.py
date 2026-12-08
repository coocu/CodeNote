"""Fill the original workbook, keeping its styles, formulas and cached totals."""
from collections import defaultdict
from copy import deepcopy
from datetime import date
from io import BytesIO
from pathlib import Path
from xml.etree import ElementTree as ET
from zipfile import ZipFile

TEMPLATE = Path(__file__).parent / "resources" / "ledger-template.xlsx"
NS = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
ET.register_namespace("x", NS[1:-1])


def value(cell, data, kind="n"):
    cell.set("t", kind)
    v = cell.find(NS + "v")
    if v is None:
        v = ET.SubElement(cell, NS + "v")
    v.text = str(data)


def summary_cell(cell, style, data, formula=None):
    # Replace the template's transaction formula before writing a summary cell.
    del cell[:]
    cell.set("s", str(style))
    if formula:
        ET.SubElement(cell, NS + "f").text = formula
    value(cell, data, "str" if isinstance(data, str) else "n")


def fill_summary(rows, year, month, totals, opening):
    carry, current, monthly = rows[12], rows[13], rows[16]
    summary_cell(monthly[1], 23, "당월 계")
    for i, ref in enumerate(("C4", "C5", "C6", "E4", "E5", "E6")):
        summary_cell(monthly[i + 2], 26 if i < 3 else 27, totals[i], ref)
    summary_cell(monthly[8], 28, sum(totals[:3]) - sum(totals[3:]), "G7")

    summary_cell(carry[0], 68, (date(year, month, 1) - date(1899, 12, 30)).days)
    summary_cell(carry[1], 10, "전월 이월")
    summary_cell(current[1], 23, "현재 잔액")
    closing = []
    for i, (method, col) in enumerate(zip(("계좌이체", "카드", "현금"), "DFH")):
        j = 2 + 2 * i
        previous = f"'{month - 1}월'!{col}13" if month > 1 else None
        closing.append(opening[i] + totals[i] - totals[i + 3])
        summary_cell(carry[j], 10, method)
        summary_cell(carry[j + 1], 15, opening[i], previous)
        summary_cell(current[j], 23, method)
        summary_cell(current[j + 1], 28, closing[i], f"{col}12+G{i + 4}")
    summary_cell(carry[8], 15, sum(opening), "SUM(D12,F12,H12)")
    summary_cell(current[8], 28, sum(closing), "SUM(D13,F13,H13)")
    return closing


def fill_sheet(xml, year, month, entries, opening):
    sheet = ET.fromstring(xml)
    grid = sheet.find(NS + "sheetData")
    rows = {int(row.get("r")): row for row in grid}
    # Place balances above the two template header rows, keeping transactions at row 17.
    grid[11:15] = [rows[14], rows[15], rows[12], rows[13]]
    for number, row in enumerate(grid[11:15], 12):
        rows[number] = row
        row.set("r", str(number))
        for column, cell in zip("ABCDEFGHI", row):
            cell.set("r", f"{column}{number}")
    for merge in sheet.find(NS + "mergeCells"):
        ref = merge.get("ref")
        if ref[1:3] == "12":
            merge.set("ref", ref.replace("12", "14").replace("13", "15"))
    value(rows[1].find(f"{NS}c[@r='G1']"), f"{year}년 {month}월", "str")
    totals = [0] * 6
    last = max(516, 16 + len(entries))
    sheet.find(f".//{NS}pane").attrib.update(ySplit="16", topLeftCell="A17")
    sheet.find(f".//{NS}selection").attrib.update(activeCell="B17", sqref="B17")
    sheet.find(f".//{NS}dataValidation").set("sqref", f"C17:H{last}")
    for column in sheet.find(NS + "cols"):
        if int(column.get("min")) >= 3:
            column.set("width", "21")

    for number in range(514, last + 1):
        row = deepcopy(rows[512 + number % 2])
        row.set("r", str(number))
        for column, cell in zip("ABCDEFGHI", row):
            cell.set("r", f"{column}{number}")
        row[8].find(NS + "f").text = (
            f'IF(COUNT(C{number}:H{number})=0,"",SUM(C{number}:E{number})-SUM(F{number}:H{number}))'
        )
        grid.append(row)
        rows[number] = row

    for number, entry in enumerate(entries, 17):
        row = rows[number]
        value(row[0], (entry["entry_date"] - date(1899, 12, 30)).days)
        value(row[1], entry["item"], "str")
        amounts = entry["amounts"]
        for i, amount in enumerate(amounts):
            if amount is not None:
                totals[i] += amount
                value(row[i + 2], amount)
        value(row[8], sum(v or 0 for v in amounts[:3]) - sum(v or 0 for v in amounts[3:]))

    for i in range(4):
        n = 4 + i
        income = totals[i] if i < 3 else sum(totals[:3])
        expense = totals[i + 3] if i < 3 else sum(totals[3:])
        for column, amount in zip("CEG", (income, expense, income - expense)):
            cell = rows[n].find(f"{NS}c[@r='{column}{n}']")
            value(cell, amount)
        if i < 3:
            for target, col in (("C", "CDE"[i]), ("E", "FGH"[i])):
                cell = rows[n].find(f"{NS}c[@r='{target}{n}']")
                cell.find(NS + "f").text = f"SUM({col}17:{col}{last})"
    closing = fill_summary(rows, year, month, totals, opening)
    return ET.tostring(sheet, encoding="utf-8", xml_declaration=True), closing


def export_year(year, entries, opening=(0, 0, 0)):
    by_month = defaultdict(list)
    for entry in entries:
        by_month[entry["entry_date"].month].append(entry)
    out = BytesIO()
    with ZipFile(TEMPLATE) as source, ZipFile(out, "w") as result:
        # Calculate in calendar order, independent of ZIP member order.
        sheets = {}
        for month in range(1, 13):
            path = f"xl/worksheets/sheet{month}.xml"
            sheets[path], opening = fill_sheet(source.read(path), year, month, by_month[month], opening)
        for info in source.infolist():
            data = sheets[info.filename] if info.filename in sheets else source.read(info)
            if info.filename == "xl/styles.xml":
                data = data.replace(b'm&quot;/&quot;d', 'm&quot;월 &quot;d&quot;일&quot;'.encode())
            result.writestr(info, data)
    return out.getvalue()
