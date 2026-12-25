// Width-aware truncation for custom TUI widget content.
//
// pi-tui (>= ~0.75) throws "Rendered line N exceeds terminal width" when any
// rendered line is wider than the terminal — see issue #48. Custom widgets
// (subagent tracker, plan-mode status/indicator, branding header) MUST cap
// every line they emit to the active terminal width, or pi crashes the whole
// session when the widget happens to produce a long line (e.g. a failed
// sub-coder whose errorMessage runs ~200 chars).
//
// Widths come from pi-tui's own `visibleWidth`, the measurement its overflow
// check uses, so a line we cap can never be one pi-tui considers too wide. A
// hand-written East Asian Wide table (PR #133) fixed the CJK crash but still
// disagreed with pi-tui on ~11k code points (✅, ⭐, 🚀, Tangut, …). pi 0.79 to
// 0.83 nested pi-tui under pi so extensions could not import it; pi 1.x hoists
// it again, and pi's extension loader resolves it for us at runtime either way.
// This module adds ANSI-preserving truncation on top.

import { visibleWidth as piVisibleWidth } from "@earendil-works/pi-tui";

const SGR_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
const OSC_RE = /\x1b\][^\x07]*\x07/g;

export function stripAnsi(s: string): string {
  return s.replace(SGR_RE, "").replace(OSC_RE, "");
}

// Terminal column width of one code point (or grapheme), as pi-tui counts it:
// 0 for combining marks and zero-width characters, 2 for East Asian Wide /
// Fullwidth characters and emoji, 1 otherwise.
export function charWidth(ch: string): number {
  return piVisibleWidth(ch);
}

// Display width of an ANSI-stripped string, in terminal columns.
export function visibleWidth(s: string): number {
  return piVisibleWidth(stripAnsi(s));
}

// Truncate `line` so its visible width fits `maxWidth`. ANSI escapes are
// preserved verbatim; the visible portion is cut at maxWidth-1 to leave room
// for an ellipsis, and a final SGR reset is appended so a half-emitted color
// can't bleed into the next line. If maxWidth ≤ 0, returns "" (defensive).
export function truncateLineToWidth(line: string, maxWidth: number, ellipsis = "…"): string {
  if (maxWidth <= 0) return "";
  if (visibleWidth(line) <= maxWidth) return line;
  const cutAt = Math.max(0, maxWidth - visibleWidth(ellipsis));
  let visible = 0;
  let out = "";
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === "\x1b" && line[i + 1] === "[") {
      const m = line.slice(i).match(/^\x1b\[[0-9;]*[a-zA-Z]/);
      if (m) {
        out += m[0];
        i += m[0].length;
        continue;
      }
    }
    if (ch === "\x1b" && line[i + 1] === "]") {
      const end = line.indexOf("\x07", i);
      if (end >= 0) {
        out += line.slice(i, end + 1);
        i = end + 1;
        continue;
      }
    }
    const cp = line.codePointAt(i) ?? 0;
    const glyph = String.fromCodePoint(cp);
    const w = charWidth(glyph);
    if (visible + w > cutAt) break;
    out += glyph;
    visible += w;
    i += glyph.length;
  }
  return out + ellipsis + "\x1b[0m";
}

// Current terminal width, with a small safety margin for glyphs whose
// rendered width differs from charWidth's table (ambiguous-width symbols,
// newer emoji). Falls back to `fallback` columns when stdout isn't a TTY.
const SAFETY_MARGIN = 2;
export function terminalColumns(fallback = 80): number {
  const c = (process.stdout && (process.stdout as any).columns) | 0;
  const w = c > 0 ? c : fallback;
  return Math.max(20, w - SAFETY_MARGIN);
}
