#!/usr/bin/env python3
"""Builds src/data/cbre-company-suppliers.json from the Priority supplier report.

Usage: python3 scripts/build_cbre_suppliers.py <report.xlsx>

Columns used: A = company name, B = supplier name, C = vendor number.
Numbers may carry a suffix ("300155/1"); rows without a single digit (e.g.
"www", an "internet distribution" placeholder) are skipped.
"""
import json
import re
import sys
import zipfile
from pathlib import Path
from xml.etree import ElementTree

NS = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"

with zipfile.ZipFile(sys.argv[1]) as book:
    strings = [
        "".join(t.text or "" for t in item.iter(NS + "t"))
        for item in ElementTree.fromstring(book.read("xl/sharedStrings.xml"))
    ]
    sheet = ElementTree.fromstring(book.read("xl/worksheets/sheet1.xml"))

companies = {}
skipped = 0
for index, row in enumerate(sheet.iter(NS + "row")):
    cells = {}
    for cell in row.findall(NS + "c"):
        value = cell.find(NS + "v")
        if value is None:
            continue
        text = strings[int(value.text)] if cell.get("t") == "s" else value.text
        cells[re.sub(r"\d", "", cell.get("r"))] = text.strip()
    if index == 0:
        if (cells.get("A"), cells.get("B"), cells.get("C")) != ("שם חברה", "שם ספק", "Vendor Number"):
            sys.exit(f"Unexpected header row: {cells}")
        continue
    company, name, number = cells.get("A"), cells.get("B"), cells.get("C", "")
    if not company or not name or not re.search(r"\d", number):
        skipped += 1
        continue
    companies.setdefault(company, {})[number] = name

out = Path(__file__).resolve().parent.parent / "src/data/cbre-company-suppliers.json"
out.write_text(
    json.dumps(
        {company: list(suppliers.items()) for company, suppliers in sorted(companies.items())},
        ensure_ascii=False,
        separators=(",", ":"),
    )
    + "\n",
    encoding="utf-8",
)
print(f"{len(companies)} companies, {sum(map(len, companies.values()))} suppliers, {skipped} rows skipped")
