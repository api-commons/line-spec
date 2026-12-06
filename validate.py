#!/usr/bin/env python3
"""Validate every example against its schema, and confirm every file in tests/invalid is rejected.

    pip install jsonschema pyyaml referencing
    python3 validate.py
"""
import json, pathlib, sys
import yaml
from jsonschema import Draft202012Validator
from referencing import Registry, Resource

ROOT = pathlib.Path(__file__).parent
schemas = {p.name: json.loads(p.read_text()) for p in (ROOT / "schema").glob("*.schema.json")}
registry = Registry().with_resources(
    [(s["$id"], Resource.from_contents(s)) for s in schemas.values()]
    + [(name, Resource.from_contents(s)) for name, s in schemas.items()])

def schema_for(doc):
    return schemas["boundary.schema.json" if "boundary" in doc and "floor" in doc else "line.schema.json"]

def errors(path):
    doc = yaml.safe_load(path.read_text())
    v = Draft202012Validator(schema_for(doc), registry=registry)
    return [f"{'/'.join(map(str, e.absolute_path)) or '(root)'}: {e.message}" for e in v.iter_errors(doc)]

failed = 0
for p in sorted((ROOT / "examples").glob("*")):
    errs = errors(p)
    print(("ok      " if not errs else "INVALID ") + str(p.relative_to(ROOT)))
    for e in errs: print("          " + e)
    failed += bool(errs)
for p in sorted((ROOT / "tests" / "invalid").glob("*")):
    errs = errors(p)
    print(("rejected" if errs else "ACCEPTED") + " " + str(p.relative_to(ROOT)) + (f"  ({errs[0]})" if errs else ""))
    failed += not errs
sys.exit(1 if failed else 0)
