#!/usr/bin/env python
"""
BRASA - miniaturas para caber no APK.
le .cache/thumbs-manifest.json ([[id, caminho_origem], ...]) e gera
thumbs-webp/<id>.webp   (160x90, webp q35).

uso: python tools/make-thumbs.py [processos]
"""
import io
import json
import os
import sys
from multiprocessing import Pool

from PIL import Image, ImageOps

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, 'thumbs-webp')
MANIFEST = os.path.join(ROOT, '.cache', 'thumbs-manifest.json')

W, H, Q = 160, 90, 35


def work(job):
    ident, src = job
    dst = os.path.join(OUT, ident + '.webp')
    if os.path.exists(dst) and os.path.getsize(dst) > 0:
        return 0
    try:
        im = Image.open(src)
        im = ImageOps.exif_transpose(im).convert('RGB')
        im = ImageOps.fit(im, (W, H), Image.LANCZOS, centering=(0.5, 0.4))
        im.save(dst, 'WEBP', quality=Q, method=4)
        return 1
    except Exception:
        try:
            if os.path.exists(dst):
                os.remove(dst)
        except Exception:
            pass
        return -1


def main():
    procs = int(sys.argv[1]) if len(sys.argv) > 1 else max(2, (os.cpu_count() or 4))
    os.makedirs(OUT, exist_ok=True)

    with open(MANIFEST, 'r', encoding='utf-8') as f:
        jobs = [(i, os.path.join(ROOT, p)) for i, p in json.load(f)]

    print(f'{len(jobs)} capas · {procs} processos', flush=True)

    done = fail = skip = 0
    total = len(jobs)
    with Pool(procs) as pool:
        for n, r in enumerate(pool.imap_unordered(work, jobs, chunksize=200), 1):
            if r > 0:
                done += 1
            elif r == 0:
                skip += 1
            else:
                fail += 1
            if n % 10000 == 0:
                print(f'  {n}/{total}  novas {done}  falhas {fail}', flush=True)

    size = sum(os.path.getsize(os.path.join(OUT, f)) for f in os.listdir(OUT))
    print(f'ok {done} geradas, {skip} já existiam, {fail} falhas · {size / 1048576:.1f} MB')


if __name__ == '__main__':
    main()

