"""Checks shared with the TypeScript SDK: the table definitions must match
schema-shape.json, and validation must report exactly what schema-cases.json
expects. The TypeScript tests write the shape (NTSH_WRITE_SCHEMA_SHAPE=1)."""
import json
import unittest
from pathlib import Path

from ntsh import TABLES, ValidationError, validate_columns, validate_payload

ROOT = Path(__file__).resolve().parents[2]
SHAPE = json.loads((ROOT / "schema-shape.json").read_text(encoding="utf-8"))
CASES = json.loads((ROOT / "schema-cases.json").read_text(encoding="utf-8"))


def shape(field):
    kind = field["kind"]
    if kind == "integer":
        return {"kind": kind, "min": field["min"]}
    if kind == "pattern":
        return {"kind": kind, "pattern": field["pattern"].pattern, "description": field["description"]}
    if kind == "enum":
        return {"kind": kind, "values": list(field["values"])}
    if kind == "array":
        return {"kind": kind, "items": shape(field["items"]), "max_items": field["max_items"], "unique": field["unique"]}
    if kind == "object":
        return {"kind": kind, "fields": {name: shape(f) for name, f in field["fields"].items()},
                "checked": field["check"] is not None}
    return {"kind": kind}


def column(spec):
    return {"kind": spec["kind"], "required": spec["required"], "nullable": spec["nullable"],
            "create_only": spec["create_only"], "values": list(spec["values"])}


def expand(value):
    """Expands {"$repeat": [text, count]} into the repeated text."""
    if isinstance(value, list):
        return [expand(item) for item in value]
    if isinstance(value, dict):
        if "$repeat" in value:
            text, count = value["$repeat"]
            return text * count
        return {key: expand(item) for key, item in value.items()}
    return value


def problems_of(check):
    try:
        check()
    except ValidationError as err:
        return err.problems
    return []


class SharedSchemaTests(unittest.TestCase):
    def test_table_definitions_match_the_shared_shape(self):
        tables = {table: {"payload": shape(d["payload"]), "columns": {n: column(s) for n, s in d["columns"].items()}}
                  for table, d in TABLES.items()}
        self.assertEqual(tables, SHAPE)

    def test_payloads(self):
        wrong = [{"name": c["name"], "expected": c["problems"], "got": got} for c in CASES["payloads"]
                 if (got := problems_of(lambda c=c: validate_payload(TABLES[c["table"]], expand(c["payload"]))))
                 != c["problems"]]
        self.assertEqual(wrong, [])

    def test_columns(self):
        wrong = [{"name": c["name"], "expected": c["problems"], "got": got} for c in CASES["columns"]
                 if (got := problems_of(lambda c=c: validate_columns(TABLES[c["table"]], c["columns"], c["mode"])))
                 != c["problems"]]
        self.assertEqual(wrong, [])


if __name__ == "__main__":
    unittest.main()
