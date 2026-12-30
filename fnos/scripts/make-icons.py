#!/usr/bin/env python3
"""Generate the fnOS app icons for FN Tunnel Gateway.

fnOS icon requirements (https://developer.fnnas.com/docs/core-concepts/icon/):
  * PNG, sRGB, <= 1024 KB
  * square canvas, rounded-square subject with padding (not a full-bleed square)
  * ICON.PNG is 64x64, ICON_256.PNG is 256x256
  * desktop entry icons live in app/ui/images/icon_{64,256}.png

Run from anywhere:  python scripts/make-icons.py
"""

from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parent.parent
SUPERSAMPLE = 4
BASE = 256 * SUPERSAMPLE

FONT_CANDIDATES = [
    Path(r"C:\Windows\Fonts\segoeuib.ttf"),
    Path(r"C:\Windows\Fonts\seguisb.ttf"),
    Path("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"),
    Path("/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf"),
    Path("/System/Library/Fonts/Supplemental/Arial Bold.ttf"),
]


def load_font(size: int) -> ImageFont.FreeTypeFont:
    for candidate in FONT_CANDIDATES:
        if candidate.exists():
            return ImageFont.truetype(str(candidate), size)
    raise SystemExit(
        "No bold system font found; install DejaVu Sans Bold or edit FONT_CANDIDATES."
    )


def gradient(size: int, start: tuple[int, int, int], end: tuple[int, int, int]) -> Image.Image:
    image = Image.new("RGB", (size, size))
    pixels = image.load()
    for y in range(size):
        for x in range(size):
            t = (x + y) / (2 * size - 2)
            pixels[x, y] = tuple(round(start[i] + (end[i] - start[i]) * t) for i in range(3))
    return image


def rounded_mask(size: int, box: tuple[int, int, int, int], radius: int) -> Image.Image:
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle(box, radius=radius, fill=255)
    return mask


def render_base() -> Image.Image:
    canvas = Image.new("RGBA", (BASE, BASE), (0, 0, 0, 0))
    margin = round(BASE * 0.055)
    box = (margin, margin, BASE - margin, BASE - margin)
    radius = round((BASE - 2 * margin) * 0.235)

    # Soft drop shadow under the rounded square.
    shadow = Image.new("RGBA", (BASE, BASE), (0, 0, 0, 0))
    shadow_mask = rounded_mask(BASE, (box[0], box[1] + round(BASE * 0.018), box[2], box[3] + round(BASE * 0.018)), radius)
    shadow.paste((10, 30, 80, 110), (0, 0), shadow_mask)
    shadow = shadow.filter(ImageFilter.GaussianBlur(round(BASE * 0.022)))
    canvas.alpha_composite(shadow)

    # Rounded-square body with a diagonal blue -> cyan gradient.
    body_mask = rounded_mask(BASE, box, radius)
    body = gradient(BASE, (37, 99, 235), (6, 182, 212)).convert("RGBA")
    body.putalpha(body_mask)
    canvas.alpha_composite(body)

    # Subtle highlight arc at the top-left for depth.
    highlight = Image.new("RGBA", (BASE, BASE), (0, 0, 0, 0))
    highlight_mask = rounded_mask(
        BASE,
        (box[0] + round(BASE * 0.012), box[1] + round(BASE * 0.012), box[2] - round(BASE * 0.012), box[3] - round(BASE * 0.012)),
        max(1, radius - round(BASE * 0.012)),
    )
    ImageDraw.Draw(highlight).rounded_rectangle(
        (box[0] + 2, box[1] + 2, box[2] - 2, box[3] - 2), radius=radius, outline=(255, 255, 255, 70), width=round(BASE * 0.010)
    )
    canvas.alpha_composite(highlight)

    # White "FN" monogram, optically centred inside the rounded square.
    draw = ImageDraw.Draw(canvas)
    font = load_font(round(BASE * 0.34))
    text = "FN"
    left, top, right, bottom = draw.textbbox((0, 0), text, font=font)
    text_w, text_h = right - left, bottom - top
    x = (BASE - text_w) / 2 - left
    y = (BASE - text_h) / 2 - top - round(BASE * 0.006)
    draw.text((round(x), round(y)), text, font=font, fill=(255, 255, 255, 245))

    # A short underline bar reads as the "tunnel" opening at small sizes.
    bar_w = round(BASE * 0.30)
    bar_h = round(BASE * 0.034)
    bar_x = (BASE - bar_w) // 2
    bar_y = round(y + text_h + BASE * 0.075)
    draw.rounded_rectangle((bar_x, bar_y, bar_x + bar_w, bar_y + bar_h), radius=bar_h // 2, fill=(255, 255, 255, 230))

    return canvas


def main() -> None:
    base = render_base()
    targets = {
        256: [ROOT / "ICON_256.PNG", ROOT / "app" / "ui" / "images" / "icon_256.png"],
        64: [ROOT / "ICON.PNG", ROOT / "app" / "ui" / "images" / "icon_64.png"],
    }
    for size, paths in targets.items():
        icon = base.resize((size, size), Image.LANCZOS)
        for path in paths:
            path.parent.mkdir(parents=True, exist_ok=True)
            # fnOS specifies sRGB PNG; RGB with alpha keeps the rounded corners transparent.
            icon.save(path, format="PNG", optimize=True)
            print(f"wrote {path.relative_to(ROOT)} ({path.stat().st_size} bytes, {size}x{size})")


if __name__ == "__main__":
    main()
