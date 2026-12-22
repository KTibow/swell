#!/usr/bin/env python3
"""Test fixtures in the rig: tracks.json, art, and a pre-seeded lyrics cache so scenarios need no network.
Usage: fixtures.py OUT_DIR CACHE_DIR(=$XDG_CACHE_HOME/swell) DATA_DIR(=$XDG_DATA_HOME/swell)"""
import base64, hashlib, json, math, os, subprocess, sys, unicodedata, re, zlib
out, cache, data = sys.argv[1:4]
os.makedirs(out, exist_ok=True)

def art(name, spec):
    path = f"{out}/{name}.png"
    if not os.path.exists(path):
        subprocess.run(['ffmpeg', '-v', 'error', '-y', '-f', 'lavfi', '-i', spec, '-frames:v', '1', path], check=True)
    return 'file://' + path

ART = {
    'dusk': art('dusk', "gradients=s=300x300:c0=0xd9264f:c1=0xf59e2d:x0=0:y0=0:x1=300:y1=300:nb_colors=2"),
    'ocean': art('ocean', "gradients=s=300x300:c0=0x0b2a6f:c1=0x18b5c9:x0=0:y0=0:x1=300:y1=300:nb_colors=2"),
    'moss': art('moss', "gradients=s=300x300:c0=0x123b2a:c1=0x8fd14f:x0=300:y0=0:x1=0:y1=300:nb_colors=2"),
    'bw': art('bw', "color=c=0x303030:s=300x300,drawbox=x=60:y=60:w=180:h=180:color=0xe0e0e0:t=fill"),
}
def lyricsfile(title, artist, dur_ms, lines):
    y = ['version: "1.0"', 'metadata:', f'  title: {json.dumps(title)}', f'  artist: {json.dumps(artist)}', f'  duration_ms: {dur_ms}', 'lines:']
    for l in lines:
        y += [f'  - text: {json.dumps(l["text"], ensure_ascii=False)}', f'    start_ms: {l["t"]}', f'    end_ms: {l["end"]}']
        if l.get('words'):
            y.append('    words:')
            for w in l['words']:
                y += [f'      - text: {json.dumps(w[0], ensure_ascii=False)}', f'        start_ms: {w[1]}', f'        end_ms: {w[2]}']
    return '\n'.join(y) + '\n'

def timed(text, t, dur):
    """Word sync: spaces stay on the tokens, as Lyricsfile requires."""
    toks = re.findall(r'\S+\s*', text)
    # Time by length, except the line's last word, which is held the way singers hold line ends.
    wt = [len(x) * (2.6 if k == len(toks) - 1 and len(toks) > 2 else 1) for k, x in enumerate(toks)]
    n = sum(wt); cur = t; words = []
    for x, q in zip(toks, wt):
        d = int(dur * q / n); words.append((x, cur, cur + d)); cur += d
    return {'text': text, 't': t, 'end': t + dur, 'words': words}

beat = 60000 / 124; bar = 4 * beat
song = [
    ("I left the porch light on for no one", 2), ("every wire in this town is humming", 2),
    ("we were louder than the weather", 2), ("counting cars until the morning", 2),
    ("hold the note until it breaks (hold it, hold it)", 2), ("nothing here but radio and rain", 2),
    ("ooh ooh ooh", 4),
    ("this is the part you remember (you remember)", 2), ("everybody singing it back to you", 2),
    ("this is the part you remember (you remember)", 2), ("everybody singing it back to you", 2),
    ("and the whole room lifting up over the sound of it all as the lights come down and nobody wants to go home yet", 4),
    ("ah", 4),
]
lines = []; bars = 1.0
for repeat in range(2):
    for text, b in song:
        t = int(bars * bar); dur = int(b * bar * 0.92)
        lines.append(timed(text, t, dur)); bars += b
    bars += 2
LENGTH = 100
syll = [("Dis", 3000, 3400), ("tant ", 3400, 3800), ("dreams ", 3800, 4600), ("of ", 4600, 4900), ("sep", 4900, 5300), ("a", 5300, 5500), ("ra", 5500, 5900), ("tion", 5900, 6500)]
cjk = ["夜明けの街を走り抜けて", "君の声がまだ聞こえる", "繰り返す日々の中で", "光の方へ歩いていく", "何度でも歌うよ"]
rtl = ["אני הולך הביתה בלילה", "والليل يطول على القلب", "כל הדרכים מובילות אלייך", "سأبقى هنا حتى الصباح"]
tracks = [
    dict(key='main', title='Low Tide Arcade', artist='Mirela Vos', album='Neon Orchard', length_s=LENGTH, art=ART['dusk'], lf=lyricsfile('Low Tide Arcade', 'Mirela Vos', LENGTH*1000, lines)),
    dict(key='syllables', title='Distant Dreams', artist='CHYL & k?d', album='Syllables', length_s=40, art=ART['ocean'], lf=lyricsfile('Distant Dreams', 'CHYL & k?d', 40000, [{'text': 'Distant dreams of separation', 't': 3000, 'end': 6500, 'words': syll}])),
    dict(key='cjk', title='夜明けの街 (Daybreak)', artist='ヨルノカタ', album='', length_s=60, art=ART['moss'], lf=lyricsfile('夜明けの街 (Daybreak)', 'ヨルノカタ', 60000, [timed(x, 2000 + i * 5000, 4500) for i, x in enumerate(cjk)])),
    dict(key='rtl', title='שיר הלילה', artist='נועה', album='', length_s=60, art=ART['bw'], lf=lyricsfile('שיר הלילה', 'נועה', 60000, [{'text': x, 't': 2000 + i * 6000, 'end': 7000 + i * 6000} for i, x in enumerate(rtl)])),
    dict(key='long', title='A Very Long Track Title That Goes On And On Through Several Movements And Then Some More (Extended Twelve Inch Club Mix)', artist='The Band With The Equally Long Name And Several Featured Guests', album='x', length_s=50, art=None, lf=None),
    dict(key='inst', title='Shake Shake', artist='Geoxor', album='x', length_s=136, art=ART['ocean'], instrumental=True, lf=None),
]
os.makedirs(f'{cache}/blobs', exist_ok=True); os.makedirs(f'{cache}/idx', exist_ok=True)
# must match lib/matching.js normalize() for these fixtures
def norm(s):
    s = unicodedata.normalize('NFKC', s).lower().replace('’', "'")
    s = re.sub(r'\s*&\s*', ' and ', s)
    s = re.sub(r"['\".,!?:;·•…~\-–—_/\\*#@()\[\]{}<>|+=^%$]", ' ', s)
    return re.sub(r'\s+', ' ', s).strip()
sha = lambda s: hashlib.sha256(s.encode()).hexdigest()
for i, t in enumerate(tracks):
    if t['lf'] is None and not t.get('instrumental'):
        continue
    rec = dict(id=9000 + i, trackName=t['title'], artistName=t['artist'], albumName=t['album'], duration=t['length_s'], instrumental=bool(t.get('instrumental')),
               hasWordSync=bool(t['lf']), plainLyrics=None, syncedLyrics=None, lyricsfile=t['lf'])
    blob = sha(f"seed{i}")
    json.dump(rec, open(f'{cache}/blobs/{blob}.json', 'w'), ensure_ascii=False)
    # lyricsStore.js layout: idx/<sha256 of trackIdentity(artist, title)>/<id>.json, one entry per file
    key = sha(f"{norm(t['artist'])}\n{norm(t['title'])}")
    os.makedirs(f'{cache}/idx/{key}', exist_ok=True)
    json.dump(dict(id=rec['id'], duration=rec['duration'], blob=blob, word=rec['hasWordSync'], synced=False, plain=False, instrumental=rec['instrumental']), open(f'{cache}/idx/{key}/{rec["id"]}.json', 'w'))

def swaying(seconds):
    """A background that sways, as prep/swell_prep/tracks.py would store it: enough to see it move and stand still."""
    source = open(os.path.join(os.path.dirname(os.path.abspath(__file__)), '../src/lib/field.js')).read()
    still = {name: [float(x) for x in body.split(',')] for name, body in re.findall(r'^    (\w+): \[([^\]]*)\],$', source, re.M)}
    frames, step, out = seconds * 60, 0.002, []
    for name, values in still.items():
        for v in values:
            sway = 0.1 if name == 'bump' else 0
            row = [round((v + sway * math.sin(f / 60 * math.pi)) / step) for f in range(frames)]
            slopes = [b - a for a, b in zip([0] + row, row)]
            out += [d << 1 if d >= 0 else (-d << 1) - 1 for d in (b - a for a, b in zip([0] + slopes, slopes))]
    packed = zlib.compress(bytes(v & 255 for v in out) + bytes(v >> 8 for v in out))
    return dict(hz=60, frames=frames, of={name: [len(v), 1, step] for name, v in still.items()}, data=base64.b64encode(packed).decode())
first = tracks[0]
os.makedirs(f'{data}/tracks', exist_ok=True)
json.dump(dict(version=1, match=dict(artist=first['artist'], title=first['title'], duration_s=first['length_s']), analysis=dict(tracks=swaying(first['length_s']))),
          open(f"{data}/tracks/{sha(norm(first['artist']) + chr(10) + norm(first['title']))[:32]}.json", 'w'))
for t in tracks:
    t.pop('lf', None); t.pop('instrumental', None)
json.dump(tracks, open(f'{out}/tracks.json', 'w'), ensure_ascii=False, indent=1)
