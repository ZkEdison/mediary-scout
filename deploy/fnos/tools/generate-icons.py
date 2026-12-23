#!/usr/bin/env python3
"""Generate the fnOS package / desktop entry icons for mediary-scout-test.

Usage (from the repository root):
    python deploy/fnos/tools/generate-icons.py

Needs Pillow (PIL). The build itself does not need Python; the generated PNGs
are committed in deploy/fnos. Brand: Mediary Scout green tile + dark aperture
(the same mark used by docs/images/hero.svg and site/assets/icon-32.png),
with a TEST corner dot so the test package is distinguishable at 256 px.
"""
from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
SUPERSAMPLE = 4
SIZE = 256

GREEN_TOP = (44, 229, 116)      # #2CE574
GREEN_BOTTOM = (19, 178, 84)    # #13B254
GREEN_BRAND = (30, 215, 96)     # #1ED760 (hero.svg)
INK = (10, 32, 23)              # dark aperture, matches the brand's dark ink
AMBER = (255, 190, 70)          # small TEST indicator


def rounded_mask(size: int, radius: int) -> Image.Image:
    mask = Image.new("L", (size * SUPERSAMPLE, size * SUPERSAMPLE), 0)
    d = ImageDraw.Draw(mask)
    d.rounded_rectangle(
        (0, 0, size * SUPERSAMPLE - 1, size * SUPERSAMPLE - 1),
        radius=radius * SUPERSAMPLE,
        fill=255,
    )
    return mask.resize((size, size), Image.Resampling.LANCZOS)


def make_master(size: int = SIZE) -> Image.Image:
    ss = SUPERSAMPLE
    s = size * ss
    canvas = Image.new("RGBA", (s, s), (0, 0, 0, 0))

    # Rounded-rect tile with an opaque vertical green gradient, inset to leave
    # the transparent breathing room fnOS expects around app icons.
    margin = round(8 * ss)
    radius = round(54 * ss)
    tile = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    grad = Image.new("RGBA", (s, s))
    gd = ImageDraw.Draw(grad)
    top = margin
    bottom = s - margin - 1
    for y in range(top, bottom + 1):
        t = (y - top) / max(1, bottom - top)
        color = tuple(
            round(GREEN_TOP[i] + (GREEN_BOTTOM[i] - GREEN_TOP[i]) * t) for i in range(3)
        ) + (255,)
        gd.line([(0, y), (s, y)], fill=color)
    tile_mask = Image.new("L", (s, s), 0)
    ImageDraw.Draw(tile_mask).rounded_rectangle(
        (margin, margin, s - margin - 1, s - margin - 1), radius=radius, fill=255
    )
    tile.paste(grad, (0, 0), tile_mask)
    canvas.alpha_composite(tile)

    d = ImageDraw.Draw(canvas)
    cx = cy = s / 2
    scale = 4.75 * ss
    # Aperture glyph from docs/images/hero.svg (24x24 viewBox, centre 12,12).
    def pt(x: float, y: float) -> tuple[float, float]:
        return (cx + (x - 12) * scale, cy + (y - 12) * scale)

    stroke = round(1.75 * scale)
    d.ellipse(
        (cx - 10 * scale, cy - 10 * scale, cx + 10 * scale, cy + 10 * scale),
        outline=INK,
        width=stroke,
    )
    # Slightly inset blade chords so the aperture reads as a camera iris at 64 px.
    scale_blades = 0.86
    lines = [
        ((14.31, 8), (20.05, 17.94)),
        ((9.69, 8), (21.17, 8)),
        ((7.38, 12), (13.12, 2.06)),
        ((9.69, 16), (3.95, 6.06)),
        ((14.31, 16), (2.83, 16)),
        ((16.62, 12), (10.88, 21.94)),
    ]
    for (x1, y1), (x2, y2) in lines:
        p1 = pt(
            12 + (x1 - 12) * scale_blades,
            12 + (y1 - 12) * scale_blades,
        )
        p2 = pt(
            12 + (x2 - 12) * scale_blades,
            12 + (y2 - 12) * scale_blades,
        )
        d.line([p1, p2], fill=INK, width=stroke)
        r = stroke / 2
        for px, py in (p1, p2):
            d.ellipse((px - r, py - r, px + r, py + r), fill=INK)

    # Small amber TEST dot in the top-right corner; keeps the test package
    # visually distinct without relying on tiny unreadable text.
    dot_r = round(11 * ss)
    dot_cx = s - margin - round(25 * ss)
    dot_cy = margin + round(25 * ss)
    d.ellipse(
        (dot_cx - dot_r, dot_cy - dot_r, dot_cx + dot_r, dot_cy + dot_r),
        fill=AMBER,
        outline=INK,
        width=round(2.2 * ss),
    )

    return canvas.resize((size, size), Image.Resampling.LANCZOS)


def save_png(img: Image.Image, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    kwargs: dict = {"optimize": True}
    try:
        from PIL import ImageCms

        kwargs["icc_profile"] = ImageCms.ImageCmsProfile(
            ImageCms.createProfile("sRGB")
        ).tobytes()
    except Exception:
        pass
    img.save(path, "PNG", **kwargs)


def main() -> None:
    master = make_master(SIZE)
    icon_256 = master
    icon_64 = master.resize((64, 64), Image.Resampling.LANCZOS)
    save_png(icon_256, ROOT / "ICON_256.PNG")
    save_png(icon_64, ROOT / "ICON.PNG")
    save_png(icon_256, ROOT / "app" / "ui" / "images" / "icon_256.png")
    save_png(icon_64, ROOT / "app" / "ui" / "images" / "icon_64.png")
    for p in (
        ROOT / "ICON_256.PNG",
        ROOT / "ICON.PNG",
        ROOT / "app" / "ui" / "images" / "icon_256.png",
        ROOT / "app" / "ui" / "images" / "icon_64.png",
    ):
        print(f"wrote {p.relative_to(ROOT)} ({p.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
