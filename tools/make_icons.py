#!/usr/bin/env python3
"""Generate the Khatkhan launcher icons (a page with one highlighted line).

Writes PNGs into app/res/. Run by build.sh when the icons are missing
(they are not kept in the repository); requires Pillow (pip install pillow).
"""
import os

from PIL import Image, ImageDraw

BASE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "app", "res")
DARK = (23, 21, 18, 255)
PAGE = (255, 250, 240, 255)
FOLD = (232, 220, 196, 255)
INK = (23, 21, 18, 255)
HIGHLIGHT = (245, 197, 24, 255)
DOT = (232, 130, 12, 255)


def draw(size, path, bg=True):
    s = size * 4  # supersample, then downscale for smooth edges
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    if bg:
        d.rounded_rectangle([0, 0, s - 1, s - 1], radius=int(s * 0.22), fill=DARK)
    # Page
    x0, y0, x1, y1 = s * 0.24, s * 0.14, s * 0.76, s * 0.86
    r = s * 0.045
    d.rounded_rectangle([x0, y0, x1, y1], radius=r, fill=PAGE)
    # Folded top corner (top-right)
    fold = s * 0.13
    d.polygon([(x1 - fold, y0), (x1, y0 + fold), (x1 - fold, y0 + fold)], fill=FOLD)
    # Text lines; the second one is highlighted, like an unsure word.
    lx0, lx1 = s * 0.34, s * 0.66
    lh = s * 0.035
    lines = [(0.34, 0.34, 0.66), (0.47, 0.34, 0.66),
             (0.60, 0.34, 0.66), (0.73, 0.43, 0.66)]
    for i, (cy, start, stop) in enumerate(lines):
        y = s * cy
        end = s * stop
        if i == 1:
            pad = s * 0.035
            d.rounded_rectangle(
                [lx0 - pad, y - lh * 1.15, lx1 + pad, y + lh * 1.15],
                radius=lh * 1.15, fill=HIGHLIGHT)
        d.rounded_rectangle([s * start, y - lh / 2, end, y + lh / 2],
                            radius=lh / 2, fill=INK)
    # Orange dot beside the last line
    dr = s * 0.032
    cx, cy = s * 0.345, s * 0.73
    d.ellipse([cx - dr, cy - dr, cx + dr, cy + dr], fill=DOT)
    img = img.resize((size, size), Image.LANCZOS)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    img.save(path)


def main():
    for name, size in [("mipmap-mdpi", 48), ("mipmap-hdpi", 72),
                       ("mipmap-xhdpi", 96), ("mipmap-xxhdpi", 144),
                       ("mipmap-xxxhdpi", 192)]:
        draw(size, os.path.join(BASE, name, "ic_launcher.png"), bg=True)
    # Adaptive-icon foreground: transparent, artwork inside the safe zone.
    canvas = 432
    img = Image.new("RGBA", (canvas, canvas), (0, 0, 0, 0))
    tmp = os.path.join(BASE, "drawable-xxxhdpi", "_fg_tmp.png")
    draw(300, tmp, bg=False)
    fg = Image.open(tmp)
    img.paste(fg, ((canvas - 300) // 2, (canvas - 300) // 2), fg)
    os.makedirs(os.path.join(BASE, "drawable-xxxhdpi"), exist_ok=True)
    img.save(os.path.join(BASE, "drawable-xxxhdpi",
                          "ic_launcher_foreground.png"))
    os.remove(tmp)
    print("icons ok")


if __name__ == "__main__":
    main()
