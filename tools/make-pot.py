#!/usr/bin/env python3
"""Extracts _('...') strings into a .pot. xgettext works too; this keeps `make pot` free of a gettext dependency."""
import pathlib, re
root = pathlib.Path(__file__).resolve().parent.parent / 'src'
seen = {}
for f in sorted(root.rglob('*.js')):
    for n, line in enumerate(f.read_text().splitlines(), 1):
        for m in re.finditer(r"\b_\('((?:[^'\\]|\\.)*)'\)", line):
            seen.setdefault(m.group(1).replace("\\'", "'"), []).append(f"{f.relative_to(root)}:{n}")
print('msgid ""\nmsgstr ""\n"Content-Type: text/plain; charset=UTF-8\\n"\n')
for s, refs in seen.items():
    print('#: ' + ' '.join(refs))
    print('msgid "%s"' % s.replace('"', '\\"'))
    print('msgstr ""\n')
