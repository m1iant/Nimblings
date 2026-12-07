"""Read the official XLSX using only Python's standard library; emit no customer identifiers."""
import csv
import platform
import sys
from xml.etree import ElementTree as ET
from zipfile import ZipFile

if platform.machine() != platform.uname().machine:
    raise RuntimeError("Use native-architecture Python.")

namespace = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
selected = set(sys.argv[2:])
with ZipFile(sys.argv[1]) as archive:
    if sys.argv[1].endswith(".zip"):
        from io import BytesIO
        archive = ZipFile(BytesIO(archive.read("Online Retail.xlsx")))
    strings = ["".join(node.itertext()) for _, node in ET.iterparse(
        archive.open("xl/sharedStrings.xml"), events=("end",)) if node.tag == namespace + "si"]
    writer = csv.writer(sys.stdout, lineterminator="\n")
    writer.writerow(["InvoiceNo", "StockCode", "Description", "Quantity", "UnitPrice", "Country"])
    for _, node in ET.iterparse(archive.open("xl/worksheets/sheet1.xml"), events=("end",)):
        if node.tag != namespace + "row":
            continue
        values = {}
        for cell in node.findall(namespace + "c"):
            column = "".join(c for c in cell.attrib["r"] if c.isalpha())
            if column not in ("A", "B", "C", "D", "F", "H"):
                continue
            value = cell.findtext(namespace + "v", "")
            values[column] = strings[int(value)] if cell.attrib.get("t") == "s" else value
        node.clear()
        if values.get("B") in selected:
            writer.writerow(values.get(column, "") for column in ("A", "B", "C", "D", "F", "H"))
