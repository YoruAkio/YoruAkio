#!/usr/bin/env python3
"""Generate dark & light colored ASCII art from assets/avatar.jpg into assets/portrait.json."""

import json
import math
from collections import deque
from pathlib import Path
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
AVATAR_PATH = ROOT / "assets" / "avatar.jpg"
OUT_PATH = ROOT / "assets" / "portrait.json"

COLS = 82
FONT_SIZE = 7.2
CHAR_W = 4.15
LINE_H = 7.7


def rgb_dist(a, b):
    return math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2)


def is_bg_candidate(rgb, bg_colors):
    r, g, b = rgb
    sat = max(r, g, b) - min(r, g, b)
    if sat >= 22:
        return False
    return any(rgb_dist(rgb, bg) < 32 for bg in bg_colors)


def remove_background(img: Image.Image):
    """4-neighbor BFS flood-fill from image border to remove flat gray background."""
    w, h = img.size
    px = img.load()
    corners = [px[0, 0], px[w - 1, 0]]
    # Also sample bottom corners if similar gray
    bg_colors = list(corners)

    bg_mask = [[False] * w for _ in range(h)]
    q = deque()

    def try_push(x, y):
        if 0 <= x < w and 0 <= y < h and not bg_mask[y][x]:
            if is_bg_candidate(px[x, y], bg_colors):
                bg_mask[y][x] = True
                q.append((x, y))

    for x in range(w):
        try_push(x, 0)
        try_push(x, h - 1)
    for y in range(h):
        try_push(0, y)
        try_push(w - 1, y)

    while q:
        x, y = q.popleft()
        try_push(x - 1, y)
        try_push(x + 1, y)
        try_push(x, y - 1)
        try_push(x, y + 1)

    return bg_mask


def find_bbox(bg_mask, w, h, pad_ratio=0.03):
    min_x, min_y = w, h
    max_x, max_y = -1, -1
    for y in range(h):
        row = bg_mask[y]
        for x in range(w):
            if not row[x]:
                if x < min_x:
                    min_x = x
                if x > max_x:
                    max_x = x
                if y < min_y:
                    min_y = y
                if y > max_y:
                    max_y = y
    if max_x < min_x:
        return 0, 0, w, h
    bw = max_x - min_x + 1
    bh = max_y - min_y + 1
    pad_x = int(bw * pad_ratio)
    pad_y = int(bh * pad_ratio)
    return (
        max(0, min_x - pad_x),
        max(0, min_y - pad_y),
        min(w, max_x + 1 + pad_x),
        min(h, max_y + 1 + pad_y),
    )


def luminance(r, g, b):
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def classify_cell(r, g, b, is_edge, dark_ratio, theme):
    """Map an average cell color to (glyph, hex_color) for GitHub Dark or GitHub Light theme."""
    L = luminance(r, g, b)
    sat = max(r, g, b) - min(r, g, b)

    if theme == "dark":
        # Vivid pink (right eye, hairpin)
        if r > 150 and (r - g) > 38 and b > 60:
            if r > 195 and (r - g) > 65:
                return ("@" if L > 125 else "#"), "#ff6b9d"
            return ("#" if L > 110 else "%"), "#f778ba"
        # Vivid purple (left eye, hair ties)
        if b > 95 and r > 70 and (b - g) > 28:
            if b > 125 and (b - g) > 45:
                return ("@" if L > 95 else "#"), "#a371f7"
            return ("#" if L > 100 else "%"), "#d2a8ff"
        # Dark outlines (thin anime lineart: eyes, mouth, fish smile, bangs)
        if dark_ratio >= 0.20 and is_edge:
            if dark_ratio > 0.60:
                return "x", "#8b949e"
            if dark_ratio > 0.38:
                return "+", "#6e7681"
            return ":", "#6e7681"
        if L < 70 and is_edge:
            return ("+" if L < 45 else "-"), "#8b949e"
        # Solid dark shirt interior
        if L < 60:
            if L < 30:
                return "=", "#484f58"
            if L < 45:
                return "+", "#57606a"
            return "o", "#57606a"
        if L < 140:
            if sat > 18 and r > b:
                return "=", "#e8d8dc"
            if sat > 18 and b >= r:
                return "=", "#d2c5e6"
            return "+", "#8b949e"
        # Hair & pale skin (140 <= L < 235)
        if L < 235:
            if (b - g) > 8:
                glyph = "o" if L > 195 else ("x" if L > 165 else "=")
                return glyph, "#d2c5e6"
            elif (r - b) > 4:
                glyph = "o" if L > 205 else ("+" if L > 175 else "=")
                return glyph, "#e8d8dc"
            else:
                glyph = "x" if L > 210 else ("o" if L > 180 else "+")
                return glyph, "#c9d1d9"
        # Bright white fish hat (L >= 235)
        if L >= 248:
            return "W", "#f0f6fc"
        if L >= 242:
            return "#", "#e6edf3"
        return "M", "#e6edf3"
    else:
        # GitHub Light theme (transparent over #ffffff)
        # Vivid pink (right eye, hairpin)
        if r > 150 and (r - g) > 38 and b > 60:
            if r > 195 and (r - g) > 65:
                return "@", "#cf222e"
            return "#", "#bf3989"
        # Vivid purple (left eye, hair ties)
        if b > 95 and r > 70 and (b - g) > 28:
            if b > 125 and (b - g) > 45:
                return "@", "#6639ba"
            return "#", "#8250df"
        # Dark outlines & black shirt
        if dark_ratio >= 0.20 and is_edge:
            if dark_ratio > 0.58:
                return "#", "#1f2328"
            if dark_ratio > 0.36:
                return "M", "#32383f"
            return "+", "#32383f"
        if L < 70:
            if L < 30:
                return "@", "#1f2328"
            if L < 48:
                return "#", "#32383f"
            return "W", "#32383f"
        if L < 140:
            if sat > 18 and b >= r:
                return "=", "#8b7a9e"
            return "+", "#6e7781"
        # Hair & pale skin
        if L < 235:
            if (b - g) > 8:
                glyph = "o" if L > 195 else ("+" if L > 170 else "=")
                return glyph, "#8b7a9e"
            elif (r - b) > 4:
                glyph = "o" if L > 205 else ("+" if L > 180 else "=")
                return glyph, "#a3737c"
            else:
                glyph = "+" if L > 200 else "o"
                return glyph, "#6e7781"
        # Bright white fish hat interior: subtle light texture so dark outlines frame it
        if L >= 248:
            return ".", "#d0d7de"
        if L >= 242:
            return ".", "#afb8c1"
        return ":", "#afb8c1"


def bucket_cells(grid_rows):
    """Convert grid rows of (glyph, hex_color) into {hex_color: [[col, row, glyph], ...]}."""
    buckets = {}
    for ry, row in enumerate(grid_rows):
        for rx, (glyph, color) in enumerate(row):
            if glyph == " ":
                continue
            buckets.setdefault(color, []).append([rx, ry, glyph])
    return buckets


def generate_grid(img, bg_mask, bbox, cols, rows, theme):
    x0, y0, x1, y1 = bbox
    cw = x1 - x0
    ch = y1 - y0
    px = img.load()

    # Precompute dark pixel map for edge detection
    dark_px = [[False] * x1 for _ in range(y1)]
    for y in range(y0, y1):
        for x in range(x0, x1):
            if not bg_mask[y][x]:
                r, g, b = px[x, y]
                if luminance(r, g, b) < 75:
                    dark_px[y][x] = True

    grid = []
    for ry in range(rows):
        sy0 = y0 + int(ry * ch / rows)
        sy1 = y0 + int((ry + 1) * ch / rows)
        if sy1 <= sy0:
            sy1 = min(y1, sy0 + 1)

        row_cells = []
        for rx in range(cols):
            sx0 = x0 + int(rx * cw / cols)
            sx1 = x0 + int((rx + 1) * cw / cols)
            if sx1 <= sx0:
                sx1 = min(x1, sx0 + 1)

            total = 0
            fg_count = 0
            dark_count = 0
            bright_count = 0
            vivid_r = vivid_g = vivid_b = vivid_count = 0
            sum_r = sum_g = sum_b = 0

            for py in range(sy0, sy1):
                for pxx in range(sx0, sx1):
                    total += 1
                    if bg_mask[py][pxx]:
                        continue
                    r, g, b = px[pxx, py]
                    fg_count += 1
                    sum_r += r
                    sum_g += g
                    sum_b += b
                    L = luminance(r, g, b)
                    if L < 75:
                        dark_count += 1
                    elif L > 140:
                        bright_count += 1
                    sat = max(r, g, b) - min(r, g, b)
                    if sat > 38:
                        vivid_count += 1
                        vivid_r += r
                        vivid_g += g
                        vivid_b += b

            coverage = fg_count / total if total else 0.0
            if coverage < 0.22:
                row_cells.append((" ", "#000000"))
                continue

            dark_ratio = dark_count / fg_count
            # Edge cell if cell mixes dark lineart with bright fill or borders background
            is_edge = (bright_count > 0 and dark_count > 0) or (coverage < 0.92 and dark_count > 0)

            # Prioritize vivid eye/hairpin pixels so small colorful details pop!
            if vivid_count >= max(2, int(fg_count * 0.14)):
                ar = vivid_r / vivid_count
                ag = vivid_g / vivid_count
                ab = vivid_b / vivid_count
            else:
                ar = sum_r / fg_count
                ag = sum_g / fg_count
                ab = sum_b / fg_count

            # If a cell is thin lineart (some dark + mostly bright), give dark slightly more weight
            if dark_ratio >= 0.22 and is_edge and vivid_count < max(2, int(fg_count * 0.14)):
                # Keep edge classification accurate
                pass

            glyph, color = classify_cell(ar, ag, ab, is_edge, dark_ratio, theme)
            row_cells.append((glyph, color))

        grid.append(row_cells)
    return bucket_cells(grid)


def main():
    img = Image.open(AVATAR_PATH).convert("RGB")
    w, h = img.size
    bg_mask = remove_background(img)
    bbox = find_bbox(bg_mask, w, h, pad_ratio=0.03)
    crop_w = bbox[2] - bbox[0]
    crop_h = bbox[3] - bbox[1]
    rows = round(COLS * (crop_h / crop_w) * (CHAR_W / LINE_H))

    print(f"Avatar: {w}x{h}, bbox: {bbox} ({crop_w}x{crop_h}), grid: {COLS}x{rows}")

    dark_buckets = generate_grid(img, bg_mask, bbox, COLS, rows, "dark")
    light_buckets = generate_grid(img, bg_mask, bbox, COLS, rows, "light")

    fg_total = sum(len(cells) for cells in dark_buckets.values())
    print(f"Generated dark ({len(dark_buckets)} colors) & light ({len(light_buckets)} colors), {fg_total} visible chars")

    data = {
        "cols": COLS,
        "rows": rows,
        "fontSize": FONT_SIZE,
        "charWidth": CHAR_W,
        "lineHeight": LINE_H,
        "dark": dark_buckets,
        "light": light_buckets,
    }
    OUT_PATH.write_text(json.dumps(data, separators=(",", ":")), encoding="utf-8")
    print(f"Wrote {OUT_PATH} ({OUT_PATH.stat().st_size:,} bytes)")


if __name__ == "__main__":
    main()
