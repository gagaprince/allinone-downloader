#!/usr/bin/env python3
"""Generate DangLouDe desktop and extension icons from one deterministic master."""

from __future__ import annotations

import subprocess
import tempfile
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter


ROOT = Path(__file__).resolve().parents[1]
BUILD_DIR = ROOT / "apps" / "desktop" / "build"
EXTENSION_ICON_DIR = ROOT / "apps" / "extension" / "public" / "icons"
RENDERER_PUBLIC_DIR = ROOT / "apps" / "desktop" / "src" / "renderer" / "public"
SIZE = 1024


def rounded_mask(size: int, radius: int) -> Image.Image:
    mask = Image.new("L", (size, size), 0)
    draw = ImageDraw.Draw(mask)
    draw.rounded_rectangle((0, 0, size - 1, size - 1), radius=radius, fill=255)
    return mask


def draw_download_mark(draw: ImageDraw.ImageDraw, fill: tuple[int, int, int, int]) -> None:
    draw.line(
        [(318, 420), (512, 614), (706, 420)],
        fill=fill,
        width=92,
        joint="curve",
    )
    draw.rounded_rectangle((466, 226, 558, 590), radius=46, fill=fill)
    draw.rounded_rectangle((270, 724, 754, 806), radius=41, fill=fill)


def draw_live_badge(draw: ImageDraw.ImageDraw) -> None:
    draw.ellipse((660, 114, 924, 378), fill=(255, 255, 255, 255))
    draw.ellipse((682, 136, 902, 356), fill=(224, 61, 55, 255))
    draw.ellipse((704, 150, 858, 238), fill=(255, 126, 105, 70))
    draw.polygon([(772, 194), (772, 298), (858, 246)], fill=(255, 255, 255, 255))


def create_master() -> Image.Image:
    image = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))

    gradient = Image.new("RGBA", (SIZE, SIZE))
    gradient_draw = ImageDraw.Draw(gradient)
    top = (23, 163, 103)
    bottom = (9, 74, 51)
    for y in range(SIZE):
        ratio = y / (SIZE - 1)
        color = tuple(round(top[index] + (bottom[index] - top[index]) * ratio) for index in range(3))
        gradient_draw.line([(0, y), (SIZE, y)], fill=(*color, 255))
    image.alpha_composite(gradient)

    glow = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    glow_draw = ImageDraw.Draw(glow)
    glow_draw.ellipse((-190, -270, 770, 520), fill=(255, 255, 255, 38))
    glow = glow.filter(ImageFilter.GaussianBlur(86))
    image.alpha_composite(glow)

    shade = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    shade_draw = ImageDraw.Draw(shade)
    shade_draw.ellipse((110, 650, 1120, 1210), fill=(0, 31, 21, 48))
    shade = shade.filter(ImageFilter.GaussianBlur(96))
    image.alpha_composite(shade)

    glyph_shadow = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    shadow_draw = ImageDraw.Draw(glyph_shadow)
    draw_download_mark(shadow_draw, (0, 24, 16, 115))
    glyph_shadow = glyph_shadow.filter(ImageFilter.GaussianBlur(18))
    shadow_offset = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    shadow_offset.alpha_composite(glyph_shadow, (0, 20))
    image.alpha_composite(shadow_offset)

    glyph = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    draw_download_mark(ImageDraw.Draw(glyph), (255, 255, 255, 255))
    image.alpha_composite(glyph)

    badge_shadow = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    badge_shadow_draw = ImageDraw.Draw(badge_shadow)
    badge_shadow_draw.ellipse((660, 128, 924, 392), fill=(0, 24, 16, 105))
    badge_shadow = badge_shadow.filter(ImageFilter.GaussianBlur(16))
    image.alpha_composite(badge_shadow)
    draw_live_badge(ImageDraw.Draw(image))

    image.putalpha(rounded_mask(SIZE, 230))
    return image


def save_ico(master: Image.Image) -> None:
    master.save(
        BUILD_DIR / "icon.ico",
        format="ICO",
        sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)],
    )


def save_icns(master: Image.Image) -> None:
    iconset_names = [
        (16, "icon_16x16.png"),
        (32, "icon_16x16@2x.png"),
        (32, "icon_32x32.png"),
        (64, "icon_32x32@2x.png"),
        (128, "icon_128x128.png"),
        (256, "icon_128x128@2x.png"),
        (256, "icon_256x256.png"),
        (512, "icon_256x256@2x.png"),
        (512, "icon_512x512.png"),
        (1024, "icon_512x512@2x.png"),
    ]
    with tempfile.TemporaryDirectory(prefix="dangloude-icons-") as temporary:
        iconset = Path(temporary) / "DangLouDe.iconset"
        iconset.mkdir()
        for size, name in iconset_names:
            master.resize((size, size), Image.Resampling.LANCZOS).save(iconset / name)
        subprocess.run(
            ["iconutil", "-c", "icns", str(iconset), "-o", str(BUILD_DIR / "icon.icns")],
            check=True,
        )


def save_png_assets(master: Image.Image) -> None:
    master.save(BUILD_DIR / "icon-source.png")

    EXTENSION_ICON_DIR.mkdir(parents=True, exist_ok=True)
    for size in (16, 48, 128):
        master.resize((size, size), Image.Resampling.LANCZOS).save(
            EXTENSION_ICON_DIR / f"icon-{size}.png"
        )

    RENDERER_PUBLIC_DIR.mkdir(parents=True, exist_ok=True)
    master.resize((128, 128), Image.Resampling.LANCZOS).save(
        RENDERER_PUBLIC_DIR / "app-icon.png"
    )


def main() -> None:
    BUILD_DIR.mkdir(parents=True, exist_ok=True)
    master = create_master()
    save_png_assets(master)
    save_ico(master)
    save_icns(master)
    print("Generated DangLouDe icons")


if __name__ == "__main__":
    main()
