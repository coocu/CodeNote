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


def fill_sheet(xml, year, month, entries):
    sheet = ET.fromstring(xml)
    grid = sheet.find(NS + "sheetData")
    rows = {int(row.get("r")): row for row in grid}
    value(rows[1].find(f"{NS}c[@r='G1']"), f"{year}년 {month}월", "str")
    totals = [0] * 6
    last = max(513, 13 + len(entries))

    for number, entry in enumerate(entries, 14):
        if number in rows:
            row = rows[number]
        else:
            row = deepcopy(rows[14 + number % 2])
            row.set("r", str(number))
            for column, cell in zip("ABCDEFGHI", row):
                cell.set("r", f"{column}{number}")
                for child in list(cell):
                    cell.remove(child)
                cell.attrib.pop("t", None)
            ET.SubElement(row[8], NS + "f").text = (
                f'IF(COUNT(C{number}:H{number})=0,"",SUM(C{number}:E{number})-SUM(F{number}:H{number}))'
            )
            grid.append(row)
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
            if last > 513:
                formula = cell.find(NS + "f")
                formula.text = formula.text.replace("513)", f"{last})")
    if last > 513:
        sheet.find(f".//{NS}dataValidation").set("sqref", f"C14:H{last}")
    return ET.tostring(sheet, encoding="utf-8", xml_declaration=True)


def export_year(year, entries):
    by_month = defaultdict(list)
    for entry in entries:
        by_month[entry["entry_date"].month].append(entry)
    out = BytesIO()
    with ZipFile(TEMPLATE) as source, ZipFile(out, "w") as result:
        sheets = {f"xl/worksheets/sheet{m}.xml": m for m in range(1, 13)}
        for info in source.infolist():
            data = source.read(info)
            month = sheets.get(info.filename)
            if month:
                data = fill_sheet(data, year, month, by_month[month])
            elif info.filename == "xl/styles.xml":
                data = data.replace(b'm&quot;/&quot;d', 'm&quot;월 &quot;d&quot;일&quot;'.encode())
            result.writestr(info, data)
    return out.getvalue()
