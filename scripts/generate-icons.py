#!/usr/bin/env python3
"""
Generate Agent HUD for Meta Muse extension icons (16x16, 48x48, 128x128)
by compositing the official Muse logo with the Agent HUD badge in the bottom-right.

Usage:
  python3 scripts/generate-icons.py <muse_logo_png> <agent_hud_app_icon_png>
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


def main() -> None:
    base_src = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_BASE
    badge_src = sys.argv[2] if len(sys.argv) > 2 else DEFAULT_BADGE

    base_img = Image.open(base_src).convert("RGBA")
    badge_img = Image.open(badge_src).convert("RGBA")

    canvas_size = 512
    canvas = Image.new("RGBA", (canvas_size, canvas_size), (0, 0, 0, 0))

    main_size = 430
    main_resized = base_img.resize((main_size, main_size), Image.Resampling.LANCZOS)
    canvas.paste(main_resized, (12, 12), rounded_mask(main_size, 96))

    badge_outer = 216
    badge_pos = (canvas_size - badge_outer - 4, canvas_size - badge_outer - 4)
    ring = 14

    ring_tile = Image.new("RGBA", (badge_outer, badge_outer), (15, 23, 42, 255))
    canvas.paste(ring_tile, badge_pos, rounded_mask(badge_outer, 58))

    inner_size = badge_outer - 2 * ring
    badge_resized = badge_img.resize((inner_size, inner_size), Image.Resampling.LANCZOS)
    canvas.paste(
        badge_resized,
        (badge_pos[0] + ring, badge_pos[1] + ring),
        rounded_mask(inner_size, 44),
    )

    os.makedirs(OUT_DIR, exist_ok=True)
    for sz in (128, 48, 16):
        out_img = canvas.resize((sz, sz), Image.Resampling.LANCZOS)
        out_path = os.path.join(OUT_DIR, f"icon-{sz}.png")
        out_img.save(out_path, format="PNG", optimize=True)
        raw = open(out_path, "rb").read()
        data_url_len = len(base64.b64encode(raw)) + len("data:image/png;base64,")
        print(f"Saved {out_path} ({sz}x{sz}, {len(raw)} B, dataURL={data_url_len} B)")


if __name__ == "__main__":
    main()
