#!/usr/bin/env python3
"""Prints what setup needs to know about the wheel, as JSON: its hash, and a hash of what it depends on. With that, an update that only changes
our own code can replace just that package, with nothing downloaded."""
import glob, hashlib, json, sys, zipfile

wheel = glob.glob(sys.argv[1] + "/*.whl")[0]
with zipfile.ZipFile(wheel) as z:
    meta = z.read(next(n for n in z.namelist() if n.endswith(".dist-info/METADATA"))).decode()
deps = sorted(l.strip() for l in meta.splitlines() if l.startswith(("Requires-Dist:", "Requires-Python:")))
print(json.dumps({"sha256": hashlib.sha256(open(wheel, "rb").read()).hexdigest(), "requires": hashlib.sha256("\n".join(deps).encode()).hexdigest()}))
