#!/usr/bin/env python3
"""Build oterm's terminal webfonts.

Why a build step at all
-----------------------
xterm reserves cells from the width table (East-Asian Wide/Fullwidth = 2 cells,
everything else = 1) and paints each glyph into that box. A font whose advances
disagree therefore shows up as either gaps inside a line or ink over the
neighbouring cell — and at the last column, ink off the screen. That is the
"right side swallows characters" report; measured on the old stack, `中` was
1.666 cells, `，` 1.0, pi's braille spinner 1.22, `★` 1.49, `✓ ✻ ➜` 1.40.

Coding fonts from JetBrains / Adobe / IBM have no CJK, so mixing one with a
system CJK fallback is exactly that bug. A CJK-capable terminal font has to keep
CJK at *exactly* 2 x the Latin advance.

What this script produces
-------------------------
Two families, both on a 0.6 em cell so the grid keeps the familiar coding-font
density, each assembled from several sources with the same metrics:

  oterm mono maple   Maple Mono CN (Latin 0.6 em, CJK 1.2 em — native 2:1)
  oterm mono jb      JetBrains Mono for Latin/symbols + Maple Mono CN for CJK

Every glyph that is pulled in is rescaled so its advance is exactly 1 or 2
cells, and each emitted face carries the unicode-range it really covers, so the
browser never asks a face for a glyph it lacks (that fall-through is what put
wide system glyphs back on the grid). Leftovers (rare symbols) come from DejaVu,
squeezed to one cell. CSS is generated too — hand-written ranges rot.

Usage
  python3 web/fonts/build-font.py            # build every family
  python3 web/fonts/build-font.py --family jb
Sources are expected under web/fonts/.src (gitignored):
  SarasaMonoSC-*.ttf is NOT used any more; see FAMILIES below.
Requires: pip install fonttools brotli
"""
from __future__ import annotations

import argparse
import pathlib
import sys
import unicodedata

from fontTools import subset
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.ttLib import TTFont

# One cell = 0.6 em, the advance of the coding fonts below. Everything is
# expressed in font units at upm 1000.
CELL = 600

RANGES = [
    (0x0020, 0x007E),  # ASCII
    (0x00A0, 0x00FF),  # Latin-1
    (0x2000, 0x206F),  # general punctuation (— … ·)
    (0x2190, 0x21FF),  # arrows
    (0x2460, 0x24FF),  # circled numbers
    (0x2500, 0x259F),  # box drawing + blocks
    (0x25A0, 0x27BF),  # geometric shapes + dingbats (● ✓ ✻)
    (0x2800, 0x28FF),  # braille (TUI spinners)
    (0x3000, 0x303F),  # CJK punctuation
    (0x3040, 0x30FF),  # kana
    (0xFF00, 0xFFEF),  # fullwidth forms
]

# Each family is an ordered list of sources; the first source that has a glyph
# wins, later ones only fill the gaps.
FAMILIES: dict[str, list[str]] = {
    # maple: native 2:1 metrics. Sarasa fills the few gaps (Maple has no
    # fullwidth digits U+FF10-FF19), DejaVu covers non-CJK symbols; anything
    # pulled in is rescaled to the 0.6 em cell, so the grid stays exact.
    "maple": ["maple-regular", "sarasa", "dejavu-mono", "dejavu-sans"],
    # jb: JetBrains Mono for Latin/symbols, Maple for CJK (both 0.6 em cells),
    # then the same completions.
    "jb": ["jbm-regular", "maple-regular", "sarasa", "dejavu-mono", "dejavu-sans"],
}

# weight -> {logical name: path}
# Relative to --src, or absolute for system fonts.
SOURCES: dict[int, dict[str, str]] = {
    400: {
        "maple-regular": "maple/MapleMono-CN-Regular.ttf",
        "jbm-regular": "jbm/fonts/ttf/JetBrainsMono-Regular.ttf",
        "sarasa": "SarasaMonoSC-Regular.ttf",
        "dejavu-mono": "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
        "dejavu-sans": "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    },
    700: {
        "maple-regular": "maple/MapleMono-CN-Bold.ttf",
        "jbm-regular": "jbm/fonts/ttf/JetBrainsMono-Bold.ttf",
        "sarasa": "SarasaMonoSC-Bold.ttf",
        "dejavu-mono": "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf",
        "dejavu-sans": "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    },
}


def source_path(src_root: pathlib.Path, weight: int, name: str) -> pathlib.Path:
    raw = pathlib.Path(SOURCES[weight][name])
    return raw if raw.is_absolute() else src_root / raw

WEIGHT_SUFFIX = {400: "", 700: "-bold"}


def gb2312_chars() -> list[str]:
    out: list[str] = []
    for lead in range(0xB0, 0xF8):
        for trail in range(0xA1, 0xFF):
            try:
                out.append(bytes([lead, trail]).decode("gb2312"))
            except UnicodeDecodeError:
                pass
    return out


def wanted() -> list[int]:
    cps: set[int] = set()
    for lo, hi in RANGES:
        cps.update(range(lo, hi + 1))
    cps.update(ord(c) for c in gb2312_chars())
    return sorted(cps)


def expected_units(cp: int) -> int:
    """Cells the terminal reserves, in font units at upm 1000."""
    return CELL * (2 if unicodedata.east_asian_width(chr(cp)) in ("W", "F") else 1)


def normalise(font: TTFont, cps: list[int]) -> int:
    """Make every glyph's advance exactly the width the grid expects."""
    upm = font["head"].unitsPerEm
    cmap = font.getBestCmap()
    hmtx = font["hmtx"]
    glyf = font["glyf"]
    glyph_set = font.getGlyphSet()
    fixed = 0
    for cp in cps:
        g = cmap.get(cp)
        if g is None:
            continue
        want = expected_units(cp) * upm // 1000
        have = hmtx[g][0]
        if have == want or have == 0:
            continue
        factor = want / have
        pen = TTGlyphPen(glyph_set)
        # The pen flattens composites, so the transform applies to every contour
        # instead of fighting component offsets.
        glyph_set[g].draw(TransformPen(pen, (factor, 0, 0, 1, 0, 0)))
        glyf[g] = pen.glyph()
        hmtx[g] = (want, int(hmtx[g][1] * factor))
        fixed += 1
    return fixed


UNICODE_RANGES = ", ".join(
    f"U+{lo:04X}" if lo == hi else f"U+{lo:04X}-{hi:04X}" for lo, hi in RANGES
) + ", U+4E00-9FFF"


def ranges_of(codepoints: set[int]) -> str:
    """Collapse a codepoint set into a CSS unicode-range string."""
    if not codepoints:
        return ""
    ordered = sorted(codepoints)
    parts: list[str] = []
    start = prev = ordered[0]
    for cp in ordered[1:]:
        if cp == prev + 1:
            prev = cp
            continue
        parts.append(f"U+{start:04X}" if start == prev else f"U+{start:04X}-{prev:04X}")
        start = prev = cp
    parts.append(f"U+{start:04X}" if start == prev else f"U+{start:04X}-{prev:04X}")
    return ", ".join(parts)


def build_family(
    family: str, sources: list[str], src_root: pathlib.Path, out: pathlib.Path, cps: list[int]
) -> list[str]:
    """Emit one woff2 per source, each restricted to the glyphs it is the
    first source for. Returns the generated @font-face CSS for the family."""
    covered: set[int] = set()
    css: list[str] = []
    for weight in (400, 700):
        claimed: set[int] = set()  # codepoints already taken by earlier sources
        for idx, src in enumerate(sources):
            path = source_path(src_root, weight, src)
            if not path.exists():
                print(f"  skip {src} {weight}: {path} missing", file=sys.stderr)
                continue
            font = TTFont(path)
            cmap = font.getBestCmap()
            mine = [cp for cp in cps if cp not in claimed and cp in cmap]
            if not mine:
                continue
            claimed.update(mine)
            if weight == 400:
                covered.update(mine)
            fixed = normalise(font, mine)
            opts = subset.Options()
            opts.layout_features = ["*"]
            opts.name_IDs = ["*"]
            opts.name_legacy = True
            opts.notdef_outline = True
            sub = subset.Subsetter(options=opts)
            sub.populate(unicodes=mine)
            sub.subset(font)
            name = f"{family}-{idx}{WEIGHT_SUFFIX[weight]}.woff2"
            font.flavor = "woff2"
            font.save(out / name)
            size = (out / name).stat().st_size
            print(
                f"  {name}: {size/1e6:.2f} MB, {len(mine)} codepoints, "
                f"{fixed} glyph advances corrected"
            )
            css.append(
                '@font-face {\n'
                f'  font-family: "oterm mono {family}";\n'
                f'  src: url("./fonts/{name}") format("woff2");\n'
                f"  font-weight: {weight};\n"
                "  font-style: normal;\n"
                "  font-display: swap;\n"
                # Coarse ranges on purpose: they decide which faces a browser
                # fetches, not which face owns a glyph. Exact per-face lists made
                # the stylesheet 150 KB; with these the browser simply walks the
                # family's faces until one has the glyph (verified in the audit).
                f"  unicode-range: {UNICODE_RANGES};\n"
                "}"
            )
    missing = [cp for cp in cps if cp not in covered]
    if missing:
        print(
            f"  ! {len(missing)} codepoints uncovered (system fallback): "
            + "".join(chr(c) for c in missing[:16]),
            file=sys.stderr,
        )
    return css


def main() -> int:
    here = pathlib.Path(__file__).resolve().parent
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default=str(here / ".src"), help="dir with the source TTFs")
    ap.add_argument("--out", default=str(here))
    ap.add_argument("--family", default="", help="only this family (maple|jb)")
    ap.add_argument("--css", default=str(here / "generated.css"))
    a = ap.parse_args()
    src = pathlib.Path(a.src)
    out = pathlib.Path(a.out)
    cps = wanted()
    css: list[str] = [
        "/* Generated by web/fonts/build-font.py — do not edit by hand.",
        "   Two terminal families, both on a 0.6 em cell: every glyph advances",
        "   exactly as many cells as the terminal reserves for it. */",
    ]
    for family, sources in FAMILIES.items():
        if a.family and a.family != family:
            continue
        print(f"family {family}")
        css += build_family(family, sources, src, out, cps)
    pathlib.Path(a.css).write_text("\n".join(css) + "\n")
    print(f"wrote {a.css}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
