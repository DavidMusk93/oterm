#!/usr/bin/env python3
"""Build oterm's terminal webfont: a CJK monospace whose *every* glyph advances
exactly as many cells as the terminal reserves for it.

Why this is not just "pick a nice font"
---------------------------------------
xterm reserves cells from the Unicode width table (`unicode-width`/wcwidth:
East-Asian Wide + Fullwidth = 2 cells, everything else = 1) and then paints each
glyph into that box. Any font whose advance disagrees shows up as either a gap
(glyph narrower than its cells) or ink spilling over the neighbouring cell and
off the right edge — the "the right side swallows characters" report.

Measured on the old stack (Noto Sans Mono + WenQuanYi fallback, 14 px, cell
8.404 px): 中/。/、/「 = 1.666 cells instead of 2, braille spinner = 1.22,
★ = 1.49, ✓/✻/➜ = 1.40. pi draws braille spinners and those marks, so its
right-hand column was partly outside the grid.

Sarasa Mono SC is the right base (Latin 0.5 em, CJK 1.0 em, box drawing 0.5 em,
full glyph coverage incl. braille), but a CJK-first font renders East-Asian
*Ambiguous* codepoints (— … ★ ✓ → ①) at full width, while width tables call them
1 cell. So this script:

  1. takes Sarasa Mono SC (Regular + Bold),
  2. horizontally rescales every glyph whose advance disagrees with its width
     table entry so the advance becomes exactly 1 or 2 cells,
  3. subsets to ASCII + Latin-1 + punctuation + arrows + box/blocks + shapes +
     braille + CJK punctuation + kana + fullwidth + GB2312 hanzi,
  4. emits woff2 into web/fonts/ (committed; the build copies it to dist/fonts/).

Usage: python3 web/fonts/build-font.py [--src DIR] [--out DIR] [--no-bold]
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

HALF = 500  # units for one cell (Sarasa: Latin = 0.5 em, CJK = 1.0 em = 2 cells)


def gb2312_chars() -> list[str]:
    """Every character GB2312 can encode (6763 hanzi + symbols)."""
    out: list[str] = []
    for lead in range(0xB0, 0xF8):
        for trail in range(0xA1, 0xFF):
            try:
                out.append(bytes([lead, trail]).decode("gb2312"))
            except UnicodeDecodeError:
                pass
    return out


def wanted_codepoints() -> list[int]:
    cps: set[int] = set()
    for lo, hi in [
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
    ]:
        cps.update(range(lo, hi + 1))
    cps.update(ord(c) for c in gb2312_chars())
    return sorted(cps)


def expected_advance(cp: int) -> int:
    """Cells the terminal reserves, in font units."""
    return 1000 if unicodedata.east_asian_width(chr(cp)) in ("W", "F") else HALF


def fix_advances(font: TTFont, cps: list[int]) -> tuple[int, int]:
    """Rescale each glyph (advance + outline) to the width the grid expects."""
    upm = font["head"].unitsPerEm
    scale = HALF / 500.0  # font units per cell, relative to Sarasa's 0.5 em
    cmap = font.getBestCmap()
    hmtx = font["hmtx"]
    glyf = font["glyf"]
    glyph_set = font.getGlyphSet()

    # A glyph shared by codepoints with different expectations cannot satisfy
    # both; report them instead of silently breaking one of them.
    by_glyph: dict[str, set[int]] = {}
    for cp in cps:
        g = cmap.get(cp)
        if g is None:
            continue
        by_glyph.setdefault(g, set()).add(expected_advance(cp))

    fixed = 0
    conflicts = 0
    for gname, wants in by_glyph.items():
        if len(wants) > 1:
            conflicts += 1
            continue
        want = next(iter(wants)) * upm // 1000
        have = hmtx[gname][0]
        if have == want or have == 0:
            continue  # already right, or a combining mark (0 advance)
        factor = want / have
        pen = TTGlyphPen(glyph_set)
        # Composite glyphs are flattened by the pen, so the transform applies to
        # every contour instead of fighting component offsets.
        glyph_set[gname].draw(TransformPen(pen, (factor * scale / scale, 0, 0, 1, 0, 0)))
        glyf[gname] = pen.glyph()
        hmtx[gname] = (want, int(hmtx[gname][1] * factor))
        fixed += 1
    return fixed, conflicts


def build_fallback(src: pathlib.Path, out_dir: pathlib.Path, cps: list[int]) -> None:
    """Rescale DejaVu Sans Mono to the 0.5 em cell and subset to `cps`."""
    upm_scale = 0.5  # DejaVu unitsPerEm is 2048, cells must land on 0.5 em
    for weight, name in ((400, "Regular"), (700, "Bold")):
        fname = "DejaVuSansMono.ttf" if weight == 400 else f"DejaVuSansMono-{name}.ttf"
        path = pathlib.Path("/usr/share/fonts/truetype/dejavu") / fname
        if not path.exists():
            print(f"skip fallback {name}: {path} missing", file=sys.stderr)
            continue
        font = TTFont(path)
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
            want = expected_advance(cp) * upm // 1000
            have = hmtx[g][0]
            if have == want or have == 0:
                continue
            pen = TTGlyphPen(glyph_set)
            glyph_set[g].draw(TransformPen(pen, (want / have, 0, 0, 1, 0, 0)))
            glyf[g] = pen.glyph()
            hmtx[g] = (want, int(hmtx[g][1] * want / have))
            fixed += 1
        opts = subset.Options()
        opts.layout_features = []
        opts.name_IDs = ["*"]
        opts.notdef_outline = True
        sub = subset.Subsetter(options=opts)
        sub.populate(unicodes=cps)
        sub.subset(font)
        target = out_dir / (
            "oterm-mono-fallback.woff2" if weight == 400 else "oterm-mono-fallback-bold.woff2"
        )
        font.flavor = "woff2"
        font.save(target)
        print(
            f"{target.name}: {target.stat().st_size/1e3:.0f} KB, "
            f"{len(font.getBestCmap())} codepoints, rescaled {fixed}"
        )


def build_symbol_fallback(src: pathlib.Path, out_dir: pathlib.Path, cps: list[int]) -> None:
    """Last-resort face for symbols neither shipped face carries.

    Those codepoints are 1 cell by the width table, so a proportional glyph is
    squeezed horizontally to exactly one cell: distorted beats overflowing the
    neighbouring cell (which is what clips the right edge).
    """
    have: set[int] = set()
    for f in ("oterm-mono-cjk.woff2", "oterm-mono-fallback.woff2"):
        p = out_dir / f
        if p.exists():
            have |= set(TTFont(p).getBestCmap())
    todo = [cp for cp in cps if cp not in have]
    if not todo:
        return
    for weight, name in ((400, "Book"), (700, "Bold")):
        fname = "DejaVuSans.ttf" if weight == 400 else f"DejaVuSans-{name}.ttf"
        path = pathlib.Path("/usr/share/fonts/truetype/dejavu") / fname
        if not path.exists():
            print(f"skip symbols {name}: {path} missing", file=sys.stderr)
            continue
        font = TTFont(path)
        upm = font["head"].unitsPerEm
        cmap = font.getBestCmap()
        hmtx = font["hmtx"]
        glyf = font["glyf"]
        glyph_set = font.getGlyphSet()
        for cp in todo:
            g = cmap.get(cp)
            if g is None:
                continue
            want = expected_advance(cp) * upm // 1000
            have_adv = hmtx[g][0]
            if have_adv == want or have_adv == 0:
                continue
            pen = TTGlyphPen(glyph_set)
            glyph_set[g].draw(TransformPen(pen, (want / have_adv, 0, 0, 1, 0, 0)))
            glyf[g] = pen.glyph()
            hmtx[g] = (want, int(hmtx[g][1] * want / have_adv))
        opts = subset.Options()
        opts.layout_features = []
        opts.name_IDs = ["*"]
        opts.notdef_outline = True
        sub = subset.Subsetter(options=opts)
        sub.populate(unicodes=todo)
        sub.subset(font)
        target = out_dir / (
            "oterm-mono-symbols.woff2" if weight == 400 else "oterm-mono-symbols-bold.woff2"
        )
        font.flavor = "woff2"
        font.save(target)
        print(f"{target.name}: {target.stat().st_size/1e3:.0f} KB, {len(font.getBestCmap())} codepoints")


def build(src: pathlib.Path, out_dir: pathlib.Path, with_bold: bool) -> int:
    cps = wanted_codepoints()
    out_dir.mkdir(parents=True, exist_ok=True)
    # A same-metric fallback for codepoints the CJK font does not carry (DejaVu
    # Sans Mono has them, but at 0.6 em, so it is rescaled to the same 0.5 em
    # cell). Without it those glyphs fall back to a system font whose advance
    # disagrees with the grid — one over-wide glyph at the last column is enough
    # to clip the right edge again.
    build_fallback(src, out_dir, cps)
    build_symbol_fallback(src, out_dir, cps)

    for weight, name in ((400, "Regular"), (700, "Bold")):
        if weight == 700 and not with_bold:
            continue
        path = src / f"SarasaMonoSC-{name}.ttf"
        if not path.exists():
            print(f"skip {name}: {path} missing", file=sys.stderr)
            continue
        font = TTFont(path)
        font["head"].unitsPerEm = 1000
        fixed, conflicts = fix_advances(font, cps)
        opts = subset.Options()
        opts.flavor = "woff2"
        opts.layout_features = ["*"]
        opts.name_IDs = ["*"]
        opts.name_legacy = True
        opts.notdef_outline = True
        opts.recalc_bounds = True
        opts.drop_tables += ["DSIG"]
        sub = subset.Subsetter(options=opts)
        sub.populate(unicodes=cps)
        sub.subset(font)
        prefix = "oterm-mono-cjk"
        target = out_dir / (f"{prefix}.woff2" if weight == 400 else f"{prefix}-bold.woff2")
        font.flavor = "woff2"
        font.save(target)
        print(
            f"{target.name}: {target.stat().st_size/1e6:.2f} MB, "
            f"{len(font.getBestCmap())} codepoints, rescanned {fixed} glyph widths, "
            f"{conflicts} shared-glyph conflicts"
        )
    return 0


def main() -> int:
    here = pathlib.Path(__file__).resolve().parent
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", default=str(here / ".src"), help="dir with SarasaMonoSC-*.ttf")
    ap.add_argument("--out", default=str(here), help="output dir for the woff2 files")
    ap.add_argument("--no-bold", action="store_true")
    a = ap.parse_args()
    return build(pathlib.Path(a.src), pathlib.Path(a.out), not a.no_bold)


if __name__ == "__main__":
    raise SystemExit(main())
