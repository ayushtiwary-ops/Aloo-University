#!/usr/bin/env python3
"""Generate the repository's social preview image (1280 x 640 PNG).

    pip install "pillow>=10.1"
    python scripts/make_social_preview.py            # writes docs/social-preview.png

GitHub has no API for social previews: upload the PNG once under
Settings > General > Social preview. Counts on the card are read from the
code (rules.json, the routes, the test files), never typed in by hand.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "docs" / "social-preview.png"
W, H = 1280, 640
NAVY, WHITE, SLATE, AMBER = "#0F4C81", "#FFFFFF", "#C9D6E3", "#D3831A"


def font(size: int, bold: bool = False) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    names = (["Inter-SemiBold.otf", "Inter-Bold.otf", "DejaVuSans-Bold.ttf"] if bold
             else ["Inter-Regular.otf", "DejaVuSans.ttf"])
    for name in names:
        for base in ("/usr/share/fonts/opentype/inter", "/usr/share/fonts/truetype/dejavu",
                     "/Library/Fonts", "C:/Windows/Fonts", ""):
            try:
                return ImageFont.truetype(str(Path(base) / name) if base else name, size)
            except OSError:
                continue
    return ImageFont.load_default(size=size)


def facts() -> list[tuple[str, str]]:
    rules = json.loads((ROOT / "src/config/rules.json").read_text(encoding="utf-8"))["rules"]
    route_re = re.compile(r"\b(?:app|\w+Router)\.(?:get|post|put|patch|delete)\(")
    route_files = [ROOT / "backend/src/server.js", *sorted((ROOT / "backend/src/routes").glob("*.js"))]
    routes = sum(len(route_re.findall(p.read_text(encoding="utf-8"))) for p in route_files)
    client_tests = sum(len(re.findall(r"^\s*(?:it|test)\(", p.read_text(encoding="utf-8"), re.M))
                       for p in (ROOT / "src/tests").glob("*.test.js"))
    return [
        (str(client_tests), "client tests"),
        (str(len(rules)), "validation rules"),
        (str(routes), "API routes"),
    ]


def main() -> None:
    img = Image.new("RGB", (W, H), NAVY)
    d = ImageDraw.Draw(img)
    pad = 80
    d.rectangle([pad, pad, pad + 96, pad + 8], fill=AMBER)
    d.text((pad, pad + 36), "AdmitGuard", font=font(84, bold=True), fill=WHITE)
    sub = font(34)
    d.text((pad, pad + 150), "Admission data validation: strict rules block,", font=sub, fill=SLATE)
    d.text((pad, pad + 196), "soft rules flag the record for review.", font=sub, fill=SLATE)
    d.text((pad, pad + 262), "Express + PostgreSQL API, JWT, bcrypt, rate limiting", font=font(28), fill=SLATE)

    x, y = pad, 430
    big, small = font(60, bold=True), font(26)
    for value, label in facts():
        d.text((x, y), value, font=big, fill=WHITE)
        d.text((x, y + 76), label, font=small, fill=SLATE)
        x += 300
    foot = font(24)
    d.text((pad, H - 56), "github.com/ayushtiwary-ops/Aloo-University", font=foot, fill=SLATE)
    d.text((W - pad, H - 56), "Ayush Tiwary", font=foot, fill=SLATE, anchor="ra")
    OUT.parent.mkdir(parents=True, exist_ok=True)
    img.save(OUT, optimize=True)
    print(f"wrote {OUT.relative_to(ROOT)} ({W}x{H})")


if __name__ == "__main__":
    main()
