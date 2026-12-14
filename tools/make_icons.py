#!/usr/bin/env python3
"""Draws the AI Hub icon (two overlapping account circles on a dark tile) as PNGs. No dependencies."""
import struct, zlib, os, sys

BG = (28, 27, 25); A = (217, 119, 87); B = (79, 124, 255)

def blend(c1, c2, t): return tuple(round(c1[i] * (1 - t) + c2[i] * t) for i in range(3))

def render(size, maskable=False, ss=4):
    S = size * ss
    pad = 0 if maskable else 0.06 * S
    radius = 0.0 if maskable else 0.22 * S
    scale = 0.78 if maskable else 1.0  # keep artwork inside the maskable safe zone
    cx, cy, r = S / 2, S / 2, 0.22 * S * scale
    ca, cb = (cx - 0.12 * S * scale, cy), (cx + 0.12 * S * scale, cy)
    rows = []
    for y in range(size):
        row = bytearray([0])
        for x in range(size):
            acc = [0, 0, 0, 0]
            for sy in range(ss):
                for sx in range(ss):
                    px, py = x * ss + sx + .5, y * ss + sy + .5
                    # rounded-rect tile
                    lo, hi = pad, S - pad
                    qx = min(max(px, lo + radius), hi - radius); qy = min(max(py, lo + radius), hi - radius)
                    if not (lo <= px <= hi and lo <= py <= hi) or (px - qx) ** 2 + (py - qy) ** 2 > radius ** 2 + 1e-9:
                        continue
                    ina = (px - ca[0]) ** 2 + (py - ca[1]) ** 2 <= r * r
                    inb = (px - cb[0]) ** 2 + (py - cb[1]) ** 2 <= r * r
                    c = blend(A, B, .5) if ina and inb else A if ina else B if inb else BG
                    if ina and inb: c = blend(c, (255, 255, 255), .25)
                    acc[0] += c[0]; acc[1] += c[1]; acc[2] += c[2]; acc[3] += 255
            n = ss * ss
            a = acc[3] / n
            if a: row += bytes([round(acc[0] / (acc[3] / 255)), round(acc[1] / (acc[3] / 255)), round(acc[2] / (acc[3] / 255)), round(a)])
            else: row += bytes(4)
        rows.append(bytes(row))
    raw = b''.join(rows)
    def chunk(t, d): return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b'')

root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
out = {
    'server/public/img/icon-32.png': (32, False), 'server/public/img/icon-192.png': (192, False),
    'server/public/img/icon-512.png': (512, False), 'server/public/img/icon-maskable-512.png': (512, True),
    'server/public/img/apple-touch-icon.png': (180, True),
    'extension/icons/icon-16.png': (16, False), 'extension/icons/icon-32.png': (32, False),
    'extension/icons/icon-48.png': (48, False), 'extension/icons/icon-128.png': (128, False),
}
for path, (size, mask) in out.items():
    p = os.path.join(root, path); os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, 'wb') as f: f.write(render(size, mask, ss=4 if size <= 192 else 2))
    print(path)
