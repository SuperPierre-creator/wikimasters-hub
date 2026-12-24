"""Lecture seule du stockage chrome.storage.local d'une extension (journal LevelDB .log, non compacté)."""
import sys, json, glob, struct
def varint(b, i):
    r = s = 0
    while True:
        c = b[i]; i += 1; r |= (c & 0x7f) << s; s += 7
        if c < 0x80: return r, i
def records(path):
    data = open(path, 'rb').read(); i = 0; buf = b''
    while i + 7 <= len(data):
        blk_left = 32768 - (i % 32768)
        if blk_left < 7: i += blk_left; continue
        ln, typ = struct.unpack('<H', data[i+4:i+6])[0], data[i+6]
        frag = data[i+7:i+7+ln]; i += 7 + ln
        if typ == 1: yield frag
        elif typ == 2: buf = frag
        elif typ == 3: buf += frag
        elif typ == 4: buf += frag; yield buf; buf = b''
        elif typ == 0: i += blk_left - 7 - ln if False else 0
def load(d):
    store = {}
    for f in sorted(glob.glob(d + '/*.log')):
        for rec in records(f):
            if len(rec) < 12: continue
            cnt = struct.unpack('<I', rec[8:12])[0]; i = 12
            for _ in range(cnt):
                t = rec[i]; i += 1
                kl, i = varint(rec, i); k = rec[i:i+kl].decode('utf-8', 'replace'); i += kl
                if t == 1:
                    vl, i = varint(rec, i); v = rec[i:i+vl]; i += vl
                    try: store[k] = json.loads(v.decode('utf-8'))
                    except Exception: store[k] = None
                else: store.pop(k, None)
    return store
if __name__ == '__main__':
    print(json.dumps(sorted(load(sys.argv[1]).keys())))
