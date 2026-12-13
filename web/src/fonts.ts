// Terminal font families.
//
// Every family ships as a webfont because the device that renders the terminal
// is the user's browser (phones have no JetBrains Mono installed), and because
// the font has to satisfy one hard metric: a glyph advances exactly as many
// cells as the terminal reserves for it (East-Asian Wide/Fullwidth = 2, rest =
// 1). Coding fonts have no CJK, so each family here pairs a Latin face with a
// CJK face on the same 0.6 em cell — see web/fonts/build-font.py.
//
// Adding a family: add it to FAMILIES, to build-font.py's FAMILIES, and to the
// `<select>` in index.html.

export interface FontFamily {
  /** Persisted id, also the `data-font` attribute used by the CSS. */
  id: string;
  label: string;
  /** CSS family name + fallbacks, used for the terminal and the UI chrome. */
  stack: string;
  /** Family name to wait for with document.fonts.load ("" = no webfont). */
  webfont: string;
}

export const FAMILIES: FontFamily[] = [
  {
    id: "jb",
    label: "JetBrains Mono",
    stack: '"oterm mono jb", ui-monospace, SFMono-Regular, Menlo, monospace',
    webfont: "oterm mono jb",
  },
  {
    id: "maple",
    label: "Maple Mono",
    stack: '"oterm mono maple", ui-monospace, SFMono-Regular, Menlo, monospace',
    webfont: "oterm mono maple",
  },
  {
    id: "system",
    label: "System mono",
    stack: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
    webfont: "",
  },
];

export const DEFAULT_FONT_ID = "jb";
// v2 on purpose: every earlier build wrote its own default into `oterm_font`
// on startup, so that value is not a user choice and must not pin anyone to the
// old family. Only explicit picks are stored from here on.
const STORAGE_KEY = "oterm_font_v2";

export function storedFontId(): string {
  try {
    const id = localStorage.getItem(STORAGE_KEY);
    if (id && FAMILIES.some((f) => f.id === id)) return id;
  } catch {
    // storage disabled
  }
  return DEFAULT_FONT_ID;
}

export function fontById(id: string): FontFamily {
  return FAMILIES.find((f) => f.id === id) ?? FAMILIES[0];
}

/** Waits for the family's webfont so xterm measures the right cell width. */
export async function loadFontFamily(f: FontFamily): Promise<void> {
  if (!f.webfont) return;
  const fonts = (document as Document & { fonts?: FontFaceSet }).fonts;
  if (!fonts) return;
  try {
    await Promise.all([
      fonts.load(`400 16px "${f.webfont}"`),
      fonts.load(`700 16px "${f.webfont}"`),
    ]);
  } catch {
    // Unavailable: the stack falls back to the system monospace.
  }
}

export function applyFontId(id: string): void {
  try {
    localStorage.setItem(STORAGE_KEY, id);
  } catch {
    // ignore
  }
  document.documentElement.dataset.font = id;
}
