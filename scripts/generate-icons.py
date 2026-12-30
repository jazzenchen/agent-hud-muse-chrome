#!/usr/bin/env python3
"""
Generate Agent HUD for Meta Muse extension icons (16x16, 48x48, 128x128)
on a fully transparent RGBA canvas:
- Smoothly knocks out the white background of the official Muse logo (exact
  color un-premultiplication against white for zero white halo).
- Places the Agent HUD badge cleanly in the bottom-right corner.

Usage:
  python3 scripts/generate-icons.py [muse_logo_png] [agent_hud_app_icon_png]
"""

import base64
import os
import sys
from PIL import Image, ImageDraw

REPO_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT_DIR = os.path.join(REPO_DIR, "extension", "icons")

DEFAULT_BASE = "/tmp/muse-official-180.png"
DEFAULT_BADGE = os.path.join(
    os.path.dirname(REPO_DIR),
    "agent-hud-open",
    "src",
    "packages",
    "app",
    "src",
    "assets",
    "app-icon.png",
)


def rounded_mask(size: int, radius: int) -> Image.Image:
    mask = Image.new("L", (size, size), 0)
    draw = ImageDraw.Draw(mask)
    draw.rounded_rectangle((0, 0, size - 1, size - 1), radius=radius, fill=255)
    return mask


def knockout_white_bg(img: Image.Image) -> Image.Image:
    """Recover true foreground RGB + smooth alpha from a colored mark on pure white."""
    rgba = img.convert("RGBA")
    w, h = rgba.size
    src = rgba.load()
    out = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    dst = out.load()

    for y in range(h):
        for x in range(w):
            r, g, b, a_in = src[x, y]
            if a_in == 0:
                continue
            # Distance from white determines exact alpha for a mark composited on #FFFFFF
            alpha = max(255 - r, 255 - g, 255 - b) / 255.0
            if alpha <= 0.01:
                continue
            # Boost near-opaque core slightly so the vivid blue stroke stays 100% solid
            eff_a = min(1.0, alpha * 1.04)
            inv = 1.0 - eff_a
            fg_r = int(round(max(0.0, min(255.0, (r - inv * 255.0) / eff_a))))
            fg_g = int(round(max(0.0, min(255.0, (g - inv * 255.0) / eff_a))))
            fg_b = int(round(max(0.0, min(255.0, (b - inv * 255.0) / eff_a))))
            final_a = int(round(eff_a * (a_in / 255.0) * 255.0))
            dst[x, y] = (fg_r, fg_g, fg_b, final_a)

    return out


def main() -> None:
    base_src = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_BASE
    badge_src = sys.argv[2] if len(sys.argv) > 2 else DEFAULT_BADGE

    base_img = knockout_white_bg(Image.open(base_src))
    badge_img = Image.open(badge_src).convert("RGBA")

    canvas_size = 512
    canvas = Image.new("RGBA", (canvas_size, canvas_size), (0, 0, 0, 0))

    # Main Muse mark (~84% of canvas at top-left, no background tile)
    main_size = 430
    main_resized = base_img.resize((main_size, main_size), Image.Resampling.LANCZOS)
    canvas.alpha_composite(main_resized, (12, 12))

    # Bottom-right Agent HUD badge: 210x210 at (298, 298), rounded-square masked
    badge_size = 210
    badge_pos = (298, 298)
    badge_resized = badge_img.resize((badge_size, badge_size), Image.Resampling.LANCZOS)
    badge_masked = Image.new("RGBA", (badge_size, badge_size), (0, 0, 0, 0))
    badge_masked.paste(badge_resized, (0, 0), rounded_mask(badge_size, 52))
    canvas.alpha_composite(badge_masked, badge_pos)

    os.makedirs(OUT_DIR, exist_ok=True)
    for sz in (128, 48, 16):
        out_img = canvas.resize((sz, sz), Image.Resampling.LANCZOS)
        out_path = os.path.join(OUT_DIR, f"icon-{sz}.png")
        out_img.save(out_path, format="PNG", optimize=True)
        raw = open(out_path, "rb").read()
        data_url_len = len(base64.b64encode(raw)) + len("data:image/png;base64,")
        corner_alpha = out_img.getpixel((0, 0))[3]
        print(
            f"Saved {out_path} ({sz}x{sz}, corner_alpha={corner_alpha}, "
            f"{len(raw)} B, dataURL={data_url_len} B)"
        )


if __name__ == "__main__":
    main()
