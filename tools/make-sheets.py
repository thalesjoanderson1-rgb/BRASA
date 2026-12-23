#!/usr/bin/env python
"""
BRASA - capas em folhas (sprite sheets) para caber no APK.
118 mil arquivos estouram o limite de 65.535 entradas do zip do APK.
entao cada folha 10x10 = 100 capas 160x90 empacotadas num unico webp 1600x900.

le .cache/thumbs-manifest.json -> [[id, caminho_origem], ...]
gera thumbs-sheets/sheet_0000.webp ...
e .cache/thumbs-map.json -> {id: indice}

uso: python tools/make-sheets.py [processos]
"""
import json
import os
import sys
from multiprocessing import Pool

from PIL import Image, ImageDraw, ImageOps

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'thumbs-sheets')
MANIFEST = os.path.join(ROOT, '.cache', 'thumbs-manifest.json')
MAPFILE = os.path.join(ROOT, '.cache', 'thumbs-map.json')

W, H, Q = 160, 90, 35
COLS, ROWS = 10, 10
PER = COLS * ROWS
BG = (20, 20, 29)


def build_sheet(job):
    sheet_no, entries = job
    dst = os.path.join(OUT, 'sheet_%04d.webp' % sheet_no)
    canvas = Image.new('RGB', (W * COLS, H * ROWS), BG)
    ok = 0

    for cell, (ident, rel) in enumerate(entries):
        src = os.path.join(ROOT, rel)
        try:
            im = Image.open(src)
            im = ImageOps.exif_transpose(im).convert('RGB')
            im = ImageOps.fit(im, (W, H), Image.LANCZOS, centering=(0.5, 0.4))
            x = (cell % COLS) * W
            y = (cell // COLS) * H
            canvas.paste(im, (x, y))
            ok += 1
        except Exception:
            pass

    canvas.save(dst, 'WEBP', quality=Q, method=4)
    return sheet_no, ok


def main():
    procs = int(sys.argv[1]) if len(sys.argv) > 1 else max(2, (os.cpu_count() or 4))
    os.makedirs(OUT, exist_ok=True)

    with open(MANIFEST, 'r', encoding='utf-8') as f:
        rows = json.load(f)

    # índice determinístico: ordem do manifesto
    mapping = {}
    for i, (ident, _rel) in enumerate(rows):
        mapping[ident] = i

    with open(MAPFILE, 'w', encoding='utf-8') as f:
        json.dump(mapping, f)

    jobs = []
    for s in range((len(rows) + PER - 1) // PER):
        jobs.append((s, rows[s * PER:(s + 1) * PER]))

    print('%d capas · %d folhas · %d processos' % (len(rows), len(jobs), procs), flush=True)

    done = 0
    ok = 0
    with Pool(procs) as pool:
        for n, (sheet_no, got) in enumerate(pool.imap_unordered(build_sheet, jobs, chunksize=4), 1):
            done += 1
            ok += got
            if n % 100 == 0:
                print('  %d/%d folhas' % (n, len(jobs)), flush=True)

    size = sum(os.path.getsize(os.path.join(OUT, f)) for f in os.listdir(OUT))
    print('ok %d folhas · %d capas validas · %.1f MB' % (done, ok, size / 1048576))


if __name__ == '__main__':
    main()
