import type { ChordAnnotation } from "../../domain/songs/types.js";
import type { Song, SongSection, LyricLine } from "../../domain/songs/types.js";
import { parseChord } from "../../domain/chords/parse.js";
import { uuidv7 } from "../../ids.js";

/** One extracted text run — from the PDF text layer or from OCR word boxes. */
export interface PdfTextSpan {
  text: string;
  /** Left edge, in PDF-ish units with origin at the TOP of the page. */
  x: number;
  /** Top edge, distance from page top. */
  y: number;
  width: number;
  height: number;
  /** Rendered font size when known (text layer); else approximated by height. */
  size?: number | undefined;
  /** OCR engines already segment words into visual lines — when every span
   *  carries a key, group by it instead of re-clustering on y (wavy scan
   *  baselines otherwise split one printed line into several). */
  lineKey?: string | undefined;
  /** Tesseract word confidence (0-100) — OCR spans only. */
  confidence?: number | undefined;
}

export interface PdfPageText {
  /** 1-based page number. */
  page: number;
  width: number;
  height: number;
  spans: PdfTextSpan[];
  /** True when spans came from OCR instead of the embedded text layer. */
  ocr?: boolean | undefined;
}

export interface PdfSongDraft {
  title: string;
  authors: string[];
  defaultKey: string | null;
  capo: number | null;
  tempo: string | null;
  ccliNumber: string | null;
  copyright: string | null;
  song: Song;
  /** 1-based pages this song's content was found on. */
  pages: number[];
  warnings: string[];
}

interface Token {
  text: string;
  x: number;
  w: number;
}

interface DocLine {
  page: number;
  /** Page height — bottom-of-page lines get footer-boilerplate handling. */
  pageH: number;
  x0: number;
  x1: number;
  y: number;
  height: number;
  /** Largest span size on the line — titles stand out this way. */
  size: number;
  text: string;
  tokens: Token[];
}

const CHORD_TOKEN =
  /^[A-G](?:#{1,2}|b{1,2}|x)?(?:maj|min|m|sus|add|dim|aug|alt|no|o|°|ø)?[\d()#b+/,.*-]*$/i;
// Extensions spelled out inside parens: "F2(no3)", "C(add9)", "G(sus4)".
// Letters inside the parens fail CHORD_TOKEN's tail but are still chords.
const CHORD_PAREN = /^[A-G](?:#{1,2}|b{1,2}|x)?[\d#b+,.]*\([0-9a-z#b+,. -]*\)$/i;

/** A token that reads as a chord (G, Em7, D/F#, Cadd9, A7sus4, F#m7b5, Bb…). */
function isChordLike(t: string): boolean {
  if (t.length > 14) return false;
  if (CHORD_PAREN.test(t)) return true;
  const slash = t.split("/");
  if (!CHORD_TOKEN.test(slash[0]!)) return false;
  // Reject words that accidentally fit (e.g. "Ab" is a chord, "Amen" is not —
  // the regex already blocks the trailing "en").
  if (slash.length > 1 && !CHORD_TOKEN.test(slash.slice(1).join("/"))) return false;
  return true;
}

// Bar lines and parenthesized directionals ("(To Pre-Chorus)") coexist with
// chords on a chord row — they don't vote on the row's classification.
const BAR_TOKEN = /^[|¦‖:]+$/;
type TokKind = "chord" | "bar" | "note" | "other";

// Real short words protected from the low-confidence OCR drop — junk reads
// are almost never these. Meta keywords likewise (tempo/time/key lines).
const COMMON_SHORT = new Set(
  "a i o am an as at be by do go he if in is it me my no of oh on or so to up us we ye all and are but can day for god had has her him his how its joy let lot man may men new nor not now off old one our out own put ran say see she son the thy too two use war was way who why yet you his king lord love name come sing life holy here hear near down into upon will with your".split(
    " ",
  ),
);
const META_WORD =
  /^(tempo|time|key|ccli|license|songselect|copyright|verse|chorus|bridge|intro|outro|ending|instrumental|interlude|pre-?chorus|tag|reprise)$/i;

/**
 * Classify a row token, normalizing the font quirks this sheet family
 * produces: "¢"→"C", "ICsus"→"Csus" (bar glyph fused to the chord),
 * "Cc"→"C" (doubled-letter artifact — restricted to C/F so real flats
 * like Bb/Eb survive), and "0"→"o" inside parens ("F2(n03)"→"F2(no3)").
 */
function chordTok(raw: string): { kind: TokKind; text: string } {
  const t = raw.trim();
  if (t === "") return { kind: "other", text: t };
  if (BAR_TOKEN.test(t)) return { kind: "bar", text: t };
  const norm = (s: string): string => {
    if (s === "¢" || s === "©") s = "C";
    if (/^([CF])\1$/i.test(s)) s = s[0]!.toUpperCase();
    return s.replace(/\(([^)]*)\)/g, (_m, inner: string) => `(${inner.replace(/0/g, "o")})`);
  };
  // Bars fused to chords misread as "l"/"1"/"I"/"[": "lC"→"C", "1G"→"G".
  for (const cand of [t, t.replace(/^[|I[{]+/, ""), t.replace(/^[l1](?=[A-G])/, "")]) {
    const n = norm(cand);
    if (n !== "" && isChordLike(n)) return { kind: "chord", text: n };
  }
  // A paren piece that isn't a chord ("(To", "Pre-Chorus)") is a
  // directional note — chords like "F2(no3)" matched above first. "(10"/
  // "(t0" are OCR's "(To" misreads.
  if (t.startsWith("(") || t.endsWith(")")) {
    return { kind: "note", text: t.replace(/^\((?:[1Ii]0|t0)/, "(To") };
  }
  return { kind: "other", text: t };
}

// Word alternations must be non-capturing — a captured word lands in
// m[1] and leaks into the label ("Intro" → "I" + "Intro" = "IIntro").
const SECTION_WORDS: [RegExp, string][] = [
  [/^verse\s*(\d+[a-z]?)?/i, "V"],
  [/^chorus\s*(\d+[a-z]?)?/i, "C"],
  [/^(?:refrain|reprise)\s*(\d+[a-z]?)?/i, "C"],
  [/^pre[\s-]?chorus\s*(\d+[a-z]?)?/i, "P"],
  [/^(?:the\s+)?instrumental(?:\s+bridge)?/i, "I"],
  [/^bridge\s*(\d+[a-z]?)?/i, "B"],
  [/^tag\s*(\d+[a-z]?)?/i, "T"],
  [/^(?:intro|instrumental)\s*(\d+[a-z]?)?/i, "I"],
  [/^(?:outro|ending|interlude|vamp)\s*(\d+[a-z]?)?/i, "O"],
];

// Compact one-letter markers used by many charts: V, V1, C, B, P2, T.
// Letter+digit only for non-chord initials — "C2" reads as a C-add-2
// chord. A bare "C"/"B" biases to the section label: a lone single-chord
// row is far rarer than a chorus/bridge marker.
const COMPACT_LABEL = /^([vtp]\d*|[cb])$/i;

function sectionLabel(text: string): string | null {
  // Leading bar glyphs are OCR noise on boxed section headers ("| BRIDGE1").
  const t = text
    .replace(/^[|¦‖\s:]+/, "")
    .replace(/[()[\]]/g, "")
    .trim();
  for (const [re, label] of SECTION_WORDS) {
    const m = re.exec(t);
    // m[0]'s trailing "\s*" is padding, not coverage — "Chorus G" must not
    // claim the line and swallow the chord.
    if (m !== null && m[0].trimEnd().length >= t.replace(/\s*\d+\s*$/, "").trim().length - 1) {
      const num = (m[1] ?? m[2] ?? "").trim();
      return label + num;
    }
  }
  const cm = COMPACT_LABEL.exec(t);
  if (cm !== null) return t.toUpperCase();
  return null;
}

// "ccli license/#" boilerplate only when nothing follows — a numbered line
// ("CCLI Song # 1037882") must reach readMeta/readTailMeta for capture.
const FOOTER_RE =
  /^\s*(page\s+\d+(\s+of\s+\d+)?|\d+\s+of\s+\d+|ccli\s+(song\s+)?(license|#|no\.?)\s*$|printed\s+|\d+\s*$)/i;

/** Cluster spans into visual lines (y-tolerant grouping). */
function linesOf(page: PdfPageText): DocLine[] {
  const spans = page.spans
    .filter((s) => s.text.trim() !== "")
    .sort((a, b) => a.y - b.y || a.x - b.x);
  if (spans.length === 0) return [];
  const heights = spans.map((s) => s.height || s.size || 10).sort((a, b) => a - b);
  const medH = heights[Math.floor(heights.length / 2)] ?? 10;
  const tol = Math.max(1.5, medH * 0.5);

  let lines: { y: number; spans: PdfTextSpan[] }[];
  if (spans.every((s) => s.lineKey !== undefined && s.lineKey !== "")) {
    const byKey = new Map<string, PdfTextSpan[]>();
    for (const s of spans) {
      const arr = byKey.get(s.lineKey!);
      if (arr !== undefined) arr.push(s);
      else byKey.set(s.lineKey!, [s]);
    }
    lines = [...byKey.values()].map((ls) => ({ y: Math.min(...ls.map((s) => s.y)), spans: ls }));
    lines.sort((a, b) => a.y - b.y);
  } else {
    lines = [];
    for (const s of spans) {
      const last = lines[lines.length - 1];
      if (last !== undefined && Math.abs(s.y - last.y) <= tol) last.spans.push(s);
      else lines.push({ y: s.y, spans: [s] });
    }
  }

  return lines.map(({ y, spans: ls }) => {
    ls.sort((a, b) => a.x - b.x);
    const tokens: Token[] = [];
    for (const s of ls) {
      const charW = s.text.length > 0 ? s.width / s.text.length : 0;
      let off = 0;
      const parts = s.text.split(/(\s+)/);
      for (const p of parts) {
        if (p === "") continue;
        if (/^\s+$/.test(p)) {
          off += p.length;
        } else {
          // OCR noise: a lone "0" is never meaningful (not a Nashville
          // number); tokens with no alphanumeric or bar character are
          // photocopy speckle ("©", "~~"); 2-4-char consonant clusters that
          // aren't chords are speckle-dot reads ("ET", "SRR", "Ks"); and
          // low-confidence short tokens that aren't words/chords are scan
          // noise ("RE", "Fon", "ELA" — the diagram-box region).
          const junk =
            page.ocr === true &&
            (/^0+$/.test(p) ||
              // "¢"/"©" survive — they're C-chord reads remapped downstream.
              !/[A-Za-z0-9|¢©]/.test(p) ||
              // Digit-bearing clusters ("1b", "(10") are section numbers
              // and directionals, not speckle.
              (/^[^aeiouyAEIOUY\d\s]{2,4}$/.test(p) &&
                !/^\(/.test(p) &&
                !isChordLike(p) &&
                !BAR_TOKEN.test(p)) ||
              ((s.confidence ?? 100) < 60 &&
                p !== "¢" &&
                p !== "©" &&
                !isChordLike(p) &&
                !BAR_TOKEN.test(p) &&
                !/^[\d./]+$/.test(p) &&
                !/^\d+(x|st|nd|rd|th)?$/i.test(p) &&
                !META_WORD.test(p) &&
                !COMMON_SHORT.has(p.toLowerCase().replace(/[^a-z]/g, "")) &&
                (p.length <= 4 ||
                  // Longer junk reads carry digits or are mostly caps
                  // ("6CREEL.", "CREEL."); real fused words are lowercase.
                  (p.length <= 8 &&
                    (/^\d/.test(p) ||
                      (() => {
                        const alpha = p.replace(/[^A-Za-z]/g, "").length;
                        return alpha >= 4 && p.replace(/[^A-Z]/g, "").length / alpha >= 0.6;
                      })())))));
          if (!junk) {
            tokens.push({ text: p, x: s.x + charW * off, w: charW * p.length });
          }
          off += p.length;
        }
      }
    }
    // Rejoin words the sheet split across a chord gap with a U+2010
    // continuation hyphen (SongML dashStart): "A ‐ mazing" is one source word.
    const merged: Token[] = [];
    let glue = false;
    for (const t of tokens) {
      const clean = t.text.replace(/\u2010/g, "");
      const endsDash = /\u2010\s*$/.test(t.text);
      const prev = merged[merged.length - 1];
      if (clean === "") {
        glue = prev !== undefined;
        continue;
      }
      if (glue && prev !== undefined) {
        prev.text += clean;
        prev.w = t.x + t.w - prev.x;
      } else {
        merged.push({ ...t, text: clean });
      }
      glue = endsDash;
    }
    // OCR misreads bar glyphs constantly ("l", "1", "I", "!", "[" …) — on a
    // row that already has a real "|", where every token is a lone
    // ambiguous glyph, or where non-chord tokens are all lone glyphs
    // ("l C l l Csus l l"), they are bars. "¢"/"©" stay out: those are
    // C-chord reads, handled by chordTok's normalization.
    const loneGlyph = /^[|lI1i!¡[\]{}]$/;
    const hasBar = merged.some((t) => BAR_TOKEN.test(t.text));
    const allGlyph =
      merged.length > 0 &&
      merged.every((t) => /^[|lI1i!¡[\]{}¢©¦‖]$/.test(t.text));
    const chordsAndGlyphs =
      merged.length > 1 &&
      merged.some((t) => chordTok(t.text).kind === "chord") &&
      merged.every((t) => loneGlyph.test(t.text) || chordTok(t.text).kind === "chord");
    if (hasBar || allGlyph || chordsAndGlyphs) {
      for (const t of merged) {
        t.text = t.text.replace(/^[lI1i!¡[\]{}]+/, "|");
      }
    }
    const x0 = Math.min(...ls.map((s) => s.x));
    const x1 = Math.max(...ls.map((s) => s.x + s.width));
    const size = Math.max(...ls.map((s) => s.size ?? s.height));
    return {
      page: page.page,
      pageH: page.height,
      x0,
      x1,
      y,
      height: Math.max(...ls.map((s) => s.height || s.size || 8)),
      size,
      text: merged.map((t) => t.text).join(" "),
      tokens: merged,
    };
  });
}

/** Median of the most common line size — the body text size. */
function bodySize(lines: DocLine[]): number {
  const counts = new Map<number, number>();
  for (const l of lines) counts.set(l.size, (counts.get(l.size) ?? 0) + 1);
  let best = 10;
  let bestN = 0;
  for (const [s, n] of counts) {
    if (n > bestN) {
      best = s;
      bestN = n;
    }
  }
  return best;
}

/**
 * Find the x of a vertical column boundary (two-column sheet layout).
 * Sweep x through the page; a column boundary is where almost no text
 * crosses — words sit strictly left or right. This tolerates speckle-junk
 * words floating in the gutter that a "widest empty band" search rejects.
 */
function columnSplit(page: PdfPageText): number | null {
  const body = page.spans.filter((s) => s.text.trim() !== "");
  if (body.length < 24) return null;
  const ys = body.map((s) => s.y);
  const top = Math.min(...ys);
  const bottom = Math.max(...body.map((s) => s.y + s.height));
  if (bottom - top < page.height * 0.3) return null;
  const W = page.width;
  // Score only mid-page spans — titles, logos and footers legitimately
  // cross the gutter and would poison the count.
  const span = bottom - top;
  const zone = body.filter(
    (s) => s.y + s.height > top + span * 0.12 && s.y < bottom - span * 0.06,
  );
  const scored = zone.length >= 16 ? zone : body;
  const maxCross = Math.max(2, scored.length * 0.04);

  // x-coverage: number of scored spans covering each x. A column boundary
  // minimizes coverage. Sweep via start/end edge events.
  const ev: { x: number; d: number }[] = [];
  for (const s of scored) {
    ev.push({ x: s.x, d: 1 }, { x: s.x + s.width, d: -1 });
  }
  ev.sort((a, b) => a.x - b.x || b.d - a.d);
  let cov = 0;
  let ei = 0;
  // A gutter is a SUSTAINED low-coverage region, not a point — take the
  // longest contiguous run of qualifying x positions and split at its
  // middle. Junk words at the gutter edges can't shrink it.
  let runStart = -1;
  let best: { x: number; w: number } | null = null;
  const step = Math.max(2, W / 200);
  for (let x = W * 0.3; x <= W * 0.7 + step; x += step) {
    if (x <= W * 0.7) {
      while (ei < ev.length && ev[ei]!.x <= x) {
        cov += ev[ei]!.d;
        ei++;
      }
    }
    const ok =
      x <= W * 0.7 &&
      cov <= maxCross &&
      scored.filter((s) => s.x + s.width <= x).length >= 8 &&
      scored.filter((s) => s.x >= x).length >= 8;
    if (ok) {
      if (runStart < 0) runStart = x;
    } else if (runStart >= 0) {
      const w = x - step - runStart;
      if (best === null || w > best.w) best = { x: (runStart + x - step) / 2, w };
      runStart = -1;
    }
  }
  if (best === null || best.w < W * 0.03) return null;
  // Both sides must hold real content across multiple y-levels — not a
  // single sparse row gap.
  const rows = (side: PdfTextSpan[]) =>
    new Set(side.map((s) => Math.round(s.y / 10))).size;
  const leftS = scored.filter((s) => s.x + s.width <= best.x);
  const rightS = scored.filter((s) => s.x >= best.x);
  if (rows(leftS) < 3 || rows(rightS) < 3) return null;
  return best.x;
}

/** Split a draft's body text into (title, authors, metadata, lyric-lines). */
function sectionTypeOf(label: string): SongSection["type"] {
  switch (label.charAt(0).toUpperCase()) {
    case "V": return "verse";
    case "C": return "chorus";
    case "P": return "prechorus";
    case "B": return "bridge";
    case "T": return "tag";
    case "I": return "intro";
    case "O": return "outro";
    default: return "other";
  }
}

interface Meta {
  authors: string[];
  key: string | null;
  capo: number | null;
  tempo: string | null;
  timeSignature: string | null;
  ccli: string | null;
  copyright: string | null;
}

function readMeta(text: string, meta: Meta): boolean {
  const t = text.trim();
  let m: RegExpExecArray | null;
  if ((m = /^(?:words(?:\s+and\s+music)?|music|arr(?:anged|angement)?|by)\s*(?:by)?\s*:?\s*(.+)$/i.exec(t))) {
    meta.authors.push(
      ...m[1]!.split(/\s*(?:,|;|\band\b|&|\|)\s*/).map((a) => a.trim()).filter((a) => a !== ""),
    );
    return true;
  }
  if ((m = /\bkey\s*(?:of|:|=|-)\s*([A-G][#b]?m?)\b/i.exec(t))) {
    meta.key = m[1]!;
    return true;
  }
  if ((m = /\bcapo\s*(?:fret\s*)?(\d+)/i.exec(t))) {
    meta.capo = Number(m[1]);
    return true;
  }
  if ((m = /\btempo\s*[:=-]?\s*(\d{2,3})\b/i.exec(t)) ?? (m = /\b(\d{2,3})\s*bpm\b/i.exec(t))) {
    meta.tempo = m[1]!;
    return true;
  }
  if ((m = /\btime\s*[:=-]?\s*(\d\s*[/／]\s*\d)\b/i.exec(t))) {
    meta.timeSignature = m[1]!.replace(/\s+/g, "");
    return true;
  }
  if ((m = /\bccli[^0-9]*(\d{4,})/i.exec(t))) {
    // "CCLI License #" is the church's license, never the song's number —
    // consume the line without capturing.
    if (!/\blicen[cs]e\b/i.test(t) && (meta.ccli === null || /\bsong\b/i.test(t)))
      meta.ccli = m[1]!;
    return true;
  }
  if (/(?:©|\(c\)|copyright)/i.test(t) && t.length < 160) {
    meta.copyright = t.replace(/^(?:copyright\s*)?(?:©|\(c\))\s*/i, "");
    return true;
  }
  return false;
}

/** Footer-zone metadata — safe anywhere: the loose author rule would steal lyrics. */
function readTailMeta(text: string, meta: Meta): boolean {
  // OCR mangles the boilerplate ("CCLlI") — normalize just for matching.
  const t = text.trim().replace(/\bc[c1l][l1i][i1l]+\b/gi, "CCLI");
  let m: RegExpExecArray | null;
  if ((m = /^(?:copyright\s*)?(?:©|\(c\))\s*(.+)$/i.exec(t))) {
    meta.copyright = m[1]!.trim();
    return true;
  }
  if (/^copyright\b/i.test(t) && t.length < 160) {
    meta.copyright = t.replace(/^copyright\s*/i, "");
    return true;
  }
  if ((m = /\bccli[^0-9]*(\d{4,})/i.exec(t))) {
    if (!/\blicen[cs]e\b/i.test(t) && (meta.ccli === null || /\bsong\b/i.test(t)))
      meta.ccli = m[1]!;
    return true;
  }
  // Attribution line in the footer ("Words and music by X") — feed the
  // author list instead of dropping it.
  if (
    (m = /^(?:words(?:\s+and\s+music)?|music|arr(?:anged|angement)?|written)\s+by\s*:?\s*(.+)$/i.exec(t))
  ) {
    meta.authors.push(
      ...m[1]!.split(/\s*(?:,|;|\band\b|&|\|)\s*/).map((a) => a.trim()).filter((a) => a !== ""),
    );
    return true;
  }
  // Boilerplate footers that carry no metadata — dropped so they can't
  // append to the last section as phantom lyric lines.
  if (
    /\ball rights? reserved\b/i.test(t) ||
    /\bused\s+by\s+(?:permission|license)\b/i.test(t) ||
    /\bsongselect\b/i.test(t) ||
    /\bterms of use\b/i.test(t) ||
    /\badmin(?:istered|istration)?[.\s]+by\b/i.test(t) ||
    /\bpermission\s+to\s+(?:print|duplicate|copy|reproduce)\b/i.test(t) ||
    /\bunauthori[sz]ed\b/i.test(t) ||
    /\bduplicat(?:e|ion)\s+(?:of|is\s+not)\b/i.test(t) ||
    /\bno\s+part\s+of\s+this\b/i.test(t) ||
    /\bwww\.[a-z0-9]/i.test(t) ||
    /^https?:\/\/\S+$/i.test(t)
  ) {
    return true;
  }
  return false;
}

/** Printers often shout titles (caps_song_title); restore mixed case. */
function deshout(s: string): string {
  const t = s.trim();
  if (t.length < 4 || t !== t.toUpperCase() || !/[A-Z]/.test(t)) return t;
  return t.toLowerCase().replace(/(^|[\s(['"-])\S/g, (c) => c.toUpperCase());
}

interface Draft {
  title: string;
  titleSize: number;
  /** The detected title line, kept so a false-positive boundary can be folded back. */
  titleLine: DocLine | null;
  lines: DocLine[];
  pages: Set<number>;
}

/**
 * One PDF is one song; every page continues it. The first title-like line
 * (rendered bigger than body text) names the song, and a page-top line
 * repeating that title is a running header — it's skipped, not split.
 */
function segment(lines: DocLine[], fileTitle: string): Draft[] {
  const med = bodySize(lines);
  const d: Draft = { title: "", titleSize: 0, titleLine: null, lines: [], pages: new Set() };
  const scratch: Meta = { authors: [], key: null, capo: null, tempo: null, timeSignature: null, ccli: null, copyright: null };
  for (const l of lines) {
    if (FOOTER_RE.test(l.text)) continue;
    const isTitle =
      // Only the first few lines can be the title — a large lyric line
      // must not be swallowed as one when no real title exists.
      d.lines.length <= 3 &&
      l.size >= med * 1.12 &&
      l.text !== "" &&
      !l.text.startsWith("(") &&
      sectionLabel(l.text) === null &&
      !isChordRow(l) &&
      // A byline at the top of the page is metadata, not the title.
      !readMeta(l.text, scratch) &&
      // Garbage font extraction can't name a song.
      (l.text.match(/[A-Za-z0-9]/g)?.length ?? 0) >= 4 &&
      l.tokens.length <= 12;
    if (d.title === "" && isTitle) {
      // The SongSelect brand mark often shares the title line; stray
      // key-marker tails (" ) G") ride in on the same merge.
      d.title = l.text
        .trim()
        .replace(/\s*[&,]?\s*SongSelect\b.*$/i, "")
        .replace(/\s*\)+\s*[A-G][#b]?m?\s*$/i, "")
        .trim();
      d.titleSize = l.size;
      d.titleLine = l;
      continue;
    }
    if (d.title !== "" && l.text.toLowerCase() === d.title.toLowerCase()) continue; // running header
    d.lines.push(l);
    d.pages.add(l.page);
  }
  // A lone word ("COUNTRY" genre tag) is rarely the title when the
  // filename says more.
  if (d.title === "" || (!d.title.includes(" ") && fileTitle.includes(" "))) {
    d.title = fileTitle;
  }
  return [d];
}

/** Chord row: ≥60% of decisive tokens are chords (and at least one).
 *  Bar lines and "(…)" directionals are layout — they don't vote. */
function isChordRow(l: DocLine): boolean {
  let chords = 0;
  let decisive = 0;
  let bars = 0;
  for (const t of l.tokens) {
    const k = chordTok(t.text).kind;
    if (k === "chord") {
      chords++;
      decisive++;
    } else if (k === "bar") {
      bars++;
    } else if (k === "other") {
      decisive++;
    }
  }
  // A row of only bars ("| | |") is a playable row — keep it as one.
  if (decisive === 0) return l.tokens.length > 0 && bars === l.tokens.length;
  return chords >= 1 && chords >= decisive * 0.6;
}

/**
 * A section label sharing the line with the first chord row or the
 * first lyric ("Verse 1   G  C  D", "Chorus  Amazing grace"). Probe
 * the first few tokens; a hit is split off so the rest is processed
 * as its own line. Chord-shaped candidates ("C", "G7") are skipped
 * only when the rest is chords too — "C G D" is a chord row, but
 * "C Praise God" is a compact label merged into the lyric line.
 */
function leadingLabel(
  l: DocLine,
): { label: string; headText: string; rest: DocLine } | null {
  // Longest head wins — "Verse 1" over "Verse" so the number doesn't
  // leak into the chord row ("1 @ 4").
  for (let k = Math.min(3, l.tokens.length - 1); k >= 1; k--) {
    const headText = l.tokens.slice(0, k).map((t) => t.text).join(" ");
    const label = sectionLabel(headText);
    if (label === null) continue;
    const restTokens = l.tokens.slice(k);
    const rest: DocLine = {
      ...l,
      tokens: restTokens,
      text: restTokens.map((t) => t.text).join(" "),
      x0: restTokens[0]!.x,
      x1: Math.max(...restTokens.map((t) => t.x + t.w)),
    };
    // A chord-shaped head ("C", "G7") is only a label when the rest
    // isn't chords too — "C G D" stays one chord row.
    if (isChordLike(headText) && isChordRow(rest)) continue;
    return { label, headText, rest };
  }
  return null;
}

/**
 * Map an x-coordinate to a char offset in a lyric line using each TOKEN's
 * own glyph width — lyric text is proportional, so a whole-line average
 * char width drifts chords off their words toward the end of the line.
 */
function offsetInLine(lyric: DocLine, cx: number): number {
  const first = lyric.tokens[0];
  if (first === undefined) return 0;
  if (cx < first.x) {
    const charW = Math.max(0.3, first.w / Math.max(first.text.length, 1));
    return Math.max(0, Math.round((cx - first.x) / charW));
  }
  let acc = 0;
  for (let i = 0; i < lyric.tokens.length; i++) {
    const tok = lyric.tokens[i]!;
    const next = lyric.tokens[i + 1];
    if (next === undefined || cx < next.x) {
      const charW = Math.max(0.3, tok.w / Math.max(tok.text.length, 1));
      return Math.min(acc + Math.round((cx - tok.x) / charW), lyric.text.length);
    }
    acc += tok.text.length + 1;
  }
  return lyric.text.length;
}

/** Anchor a chord row onto the lyric line that follows it. Bar tokens
 *  are skipped; "(…)" directional tokens come back as `note`. */
function anchorChords(
  chord: DocLine,
  lyric: DocLine,
): { chords: ChordAnnotation[]; note: string } {
  const chords: ChordAnnotation[] = [];
  const notes: string[] = [];
  for (const t of chord.tokens) {
    const tok = chordTok(t.text);
    if (tok.kind === "chord") {
      chords.push({
        offset: Math.max(0, offsetInLine(lyric, t.x)),
        chord: parseChord(tok.text),
      });
    } else if (tok.kind === "note") {
      notes.push(tok.text);
    }
  }
  return { chords, note: notes.join(" ") };
}

function buildSong(d: Draft, fileTitle: string): PdfSongDraft {
  const meta: Meta = { authors: [], key: null, capo: null, tempo: null, timeSignature: null, ccli: null, copyright: null };
  const warnings: string[] = [];
  // Lines arrive in reading order (page, then column-block, then y) —
  // re-sorting by y would interleave two-column pages back together.
  const lines = d.lines;

  // Header zone: metadata lines before the first body-ish line.
  let bodyStart = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    // Capture before dropping — numbered CCLI lines feed readMeta.
    if (readMeta(l.text, meta)) continue;
    if (FOOTER_RE.test(l.text)) continue;
    // A short non-chord non-section line under the title reads as author.
    if (
      i === bodyStart &&
      meta.authors.length === 0 &&
      !isChordRow(l) &&
      sectionLabel(l.text) === null &&
      l.tokens.length <= 8 &&
      l.size < d.titleSize * 0.9
    ) {
      meta.authors.push(l.text.trim());
      continue;
    }
    bodyStart = i;
    break;
  }
  const body = lines.slice(bodyStart);

  // Median lyric char width — standalone chord lines store offsets in
  // character columns, so pixel offsets must be scaled down.
  const lyricWidths = body
    .filter((l) => !isChordRow(l) && l.text.length > 10)
    .map((l) => (l.x1 - l.x0) / l.text.length)
    .sort((a, b) => a - b);
  const lyricCharW = Math.max(4, lyricWidths[Math.floor(lyricWidths.length / 2)] ?? 7);

  const sections: SongSection[] = [];
  let section: SongSection = {
    id: uuidv7() as SongSection["id"],
    type: "verse",
    label: "",
    lines: [],
    options: {},
    untagged: true,
  };
  let pendingChord: DocLine | null = null;
  let explicitSections = false;

  const pushChordLine = (chord: DocLine) => {
    const chords: ChordAnnotation[] = [];
    const notes: string[] = [];
    let hasBar = false;
    for (const t of chord.tokens) {
      const tok = chordTok(t.text);
      if (tok.kind === "chord") {
        chords.push({
          offset: Math.round((t.x - chord.x0) / lyricCharW),
          chord: parseChord(tok.text),
        });
      } else if (tok.kind === "note") {
        notes.push(tok.text);
      } else if (tok.kind === "bar") {
        hasBar = true;
      }
    }
    // A row carrying bars ("| C | | F2 | Am |") is an instrumental bar
    // row — emit it verbatim: anchoring would silently drop the "|"s.
    const sourceChordRows = hasBar
      ? [
          chord.tokens.reduce((row, t) => {
            const off = Math.round((t.x - chord.x0) / lyricCharW);
            while (row.length < 2 + off) row += " ";
            // "¢"/"©" are OCR'd C-chords — emit them normalized.
            return row + (t.text === "¢" || t.text === "©" ? "C" : t.text);
          }, "."),
        ]
      : undefined;
    section.lines.push({
      text: notes.join(" "),
      chords,
      breakBefore: "none",
      prefix: null,
      // A "(To …)" row keeps its note as line text — that renders, while
      // a chord-kind line's text is dropped on serialize.
      kind: notes.length > 0 ? "lyric" : "chord",
      lang: null,
      ...(sourceChordRows !== undefined ? { sourceChordRows } : {}),
    });
  };

  for (let bi = 0; bi < body.length; bi++) {
    let l = body[bi]!;
    // A running header/footer repeats the song title with a page number
    // ("Your Words - 2") — drop it before it joins a lyric line. OCR often
    // drops the dash, so a bare trailing number counts too.
    const titleRun = /^(.*?)\s*(?:[-–—]\s*)?\d{1,2}\s*$/.exec(l.text);
    const isTitleRun =
      titleRun !== null &&
      titleRun[1]!.trim() !== "" &&
      (titleRun[1]!.trim().toLowerCase() === d.title.toLowerCase() ||
        titleRun[1]!.trim().toLowerCase() === fileTitle.toLowerCase());
    // Capture before dropping — readTailMeta pulls metadata out of lines
    // FOOTER_RE would otherwise swallow whole. Stray punctuation-only
    // lines ("-", ".") are OCR glyph noise, not lyric.
    if (
      isTitleRun ||
      readTailMeta(l.text, meta) ||
      FOOTER_RE.test(l.text) ||
      /^[\s\-–—_.·,*'"`~^°]+$/u.test(l.text) ||
      // Bottom-of-page boilerplate that survived OCR garbling — "Liceuse",
      // "SongSeIect", stray rights lines — never lyric content.
      (l.y > 0.85 * l.pageH &&
        /\blicen[cs]e\b|\breserved\b|songselect|terms of use|\bccl|\bwww\.|©|\(c\)|no part|duplicat|permission|designee|admin\.?|publisher|copyright/i.test(
          l.text,
        ))
    )
      continue;
    // A lone chord token ("c", "B", "G/B") is a floating chord above the
    // next lyric line — not a compact section marker. SectionLabel would
    // claim "C" as Chorus and orphan the lyric beneath it. The lookahead
    // keeps the compact-label bias when a real section follows.
    const solo = l.tokens.length === 1 ? l.tokens[0]! : null;
    const next = body[bi + 1];
    const nextIsLyric =
      next !== undefined && !isChordRow(next) && sectionLabel(next.text) === null;
    const label =
      solo !== null &&
      isChordLike(solo.text) &&
      (/[a-z]/.test(solo.text) || nextIsLyric)
        ? null
        : sectionLabel(l.text);
    if (label !== null) {
      explicitSections = true;
      // A pending chord row ends at the boundary — it belongs to the
      // section that's closing (instrumental rows, "(To …)" turns).
      if (pendingChord !== null) pushChordLine(pendingChord);
      pendingChord = null;
      sections.push({
        id: uuidv7() as SongSection["id"],
        type: sectionTypeOf(label),
        label,
        lines: [],
        options: {},
      });
      section = sections[sections.length - 1]!;
      continue;
    }
    // The label may share the line with the first chord row or lyric —
    // split it off and process the remainder on its own. A digitless
    // word label only splits before a chord row ("Verse G C") or with
    // a colon ("Chorus:"): a lyric genuinely starting "Tag you're it"
    // or "Chorus of praise" isn't a section marker. Compact one-letter
    // markers (C, B, V, P, T) are never lyric words, so they split in
    // front of lyric text too — otherwise the marker keeps x0 at the
    // margin and the whole first line's chord offsets shift right.
    const head = leadingLabel(l);
    if (
      head !== null &&
      (isChordRow(head.rest) ||
        /\d/.test(head.label) ||
        head.headText.endsWith(":") ||
        // Multiword labels ("The Instrumental Bridge") aren't lyric words.
        head.headText.includes(" ") ||
        (/^[vtpcb]\d*$/i.test(head.headText) && !isChordRow(head.rest)))
    ) {
      explicitSections = true;
      sections.push({
        id: uuidv7() as SongSection["id"],
        type: sectionTypeOf(head.label),
        label: head.label,
        lines: [],
        options: {},
      });
      section = sections[sections.length - 1]!;
      // Do NOT clear pendingChord — a chord row above a merged
      // label+lyric line belongs to that lyric, not the old section.
      l = head.rest;
    }
    if (isChordRow(l)) {
      // Stack consecutive chord rows into one annotation row set — unless
      // the pending row carries bar lines, which marks it as a standalone
      // instrumental row ("| F2 | Am | G(4) |") to keep on its own line.
      if (pendingChord !== null) {
        if (
          pendingChord.tokens.some((t) => chordTok(t.text).kind === "bar") ||
          l.tokens.some((t) => chordTok(t.text).kind === "bar")
        ) {
          pushChordLine(pendingChord);
          pendingChord = { ...l, tokens: [...l.tokens] };
        } else {
          pendingChord.tokens.push(...l.tokens);
        }
      } else {
        pendingChord = { ...l, tokens: [...l.tokens] };
      }
      continue;
    }
    // A leading verse number ("1.", "2") is the subsection prefix, not
    // lyric text — and its margin offset would skew chord anchoring.
    let prefix: string | null = null;
    const t0 = l.tokens[0];
    if (t0 !== undefined && l.tokens.length > 1 && /^\d{1,2}\.?$/.test(t0.text)) {
      prefix = t0.text.replace(/\.$/, "");
      const rest = l.tokens.slice(1);
      l = { ...l, tokens: rest, text: rest.map((t) => t.text).join(" "), x0: rest[0]!.x };
    }
    // Drop stray bar/underscore tokens — glyph artifacts, not lyrics.
    const kept = l.tokens.filter((t) => !/^[_|¦‖]+$/.test(t.text));
    if (kept.length === 0) continue;
    if (kept.length !== l.tokens.length) {
      l = { ...l, tokens: kept, text: kept.map((t) => t.text).join(" "), x0: kept[0]!.x };
    }
    // Chords rendered at lyric height overlap a neighbor's x-extent
    // (same baseline, glyph drawn above the line). Pull them out and
    // anchor them — leaving them in pollutes the lyric text.
    const inline: Token[] = [];
    const lyricToks: Token[] = [];
    for (let i = 0; i < l.tokens.length; i++) {
      const t = l.tokens[i]!;
      const prev = l.tokens[i - 1];
      const next = l.tokens[i + 1];
      const overlaps =
        (prev !== undefined && prev.x + prev.w > t.x + 0.5) ||
        (next !== undefined && t.x + t.w > next.x + 0.5);
      if (overlaps && chordTok(t.text).kind === "chord") {
        inline.push(t);
      } else {
        lyricToks.push(t);
      }
    }
    if (inline.length > 0 && lyricToks.length > 0) {
      l = {
        ...l,
        tokens: lyricToks,
        text: lyricToks.map((t) => t.text).join(" "),
        x0: lyricToks[0]!.x,
        x1: Math.max(...lyricToks.map((t) => t.x + t.w)),
      };
    }
    const anchored =
      pendingChord !== null ? anchorChords(pendingChord, l) : { chords: [], note: "" };
    if (inline.length > 0) {
      for (const t of inline) {
        anchored.chords.push({
          offset: Math.max(0, offsetInLine(l, t.x)),
          chord: parseChord(chordTok(t.text).text),
        });
      }
      anchored.chords.sort((a, b) => a.offset - b.offset);
    }
    const lyric: LyricLine = {
      text: l.text + (anchored.note !== "" ? ` ${anchored.note}` : ""),
      chords: anchored.chords,
      breakBefore: "none",
      prefix,
      kind: "lyric",
      lang: null,
    };
    pendingChord = null;
    section.lines.push(lyric);
  }
  if (pendingChord !== null) pushChordLine(pendingChord);

  const realSections = explicitSections ? sections : [section];

  const title = deshout(d.title !== "" ? d.title : fileTitle);
  // Header + footer attribution often name the same author twice.
  meta.authors = [...new Set(meta.authors)];

  if (meta.authors.length === 0) warnings.push("no author detected");
  if (realSections.every((s) => s.lines.length === 0)) warnings.push("no lyric lines detected");

  const song: Song = {
    id: uuidv7() as Song["id"],
    revision: { id: uuidv7() as Song["revision"]["id"], parentId: null, origin: "pdf-import", createdAt: new Date().toISOString() },
    title,
    authors: meta.authors,
    copyright: meta.copyright,
    ccliNumber: meta.ccli,
    defaultKey: meta.key,
    tempo: meta.tempo,
    timeSignature: meta.timeSignature,
    aka: null,
    keyLine: null,
    theme: null,
    secondaryTheme: null,
    folder: null,
    fileName: fileTitle,
    userFields: { user1: "", user2: "", user3: "" },
    sections: realSections,
    arrangements: [
      {
        id: uuidv7() as Song["arrangements"][0]["id"],
        name: "Default",
        key: meta.key,
        tempo: meta.tempo,
        timeSignature: meta.timeSignature,
        capo: meta.capo,
        notes: null,
        sequence: realSections.map((s) => ({
          id: uuidv7() as Song["arrangements"][0]["sequence"][0]["id"],
          sectionId: s.id,
          repeats: 1,
          prefix: null,
        })),
      },
    ],
    background: null,
    backgrounds: null,
    notes: null,
    hymnNumber: null,
    presentationRaw: null,
    linkedSongs: [],
    extras: [],
    styleXml: null,
    styleBackgroundKey: null,
  };
  return {
    title,
    authors: meta.authors,
    defaultKey: meta.key,
    capo: meta.capo,
    tempo: meta.tempo,
    ccliNumber: meta.ccli,
    copyright: meta.copyright,
    song,
    pages: [...d.pages].sort((a, b) => a - b),
    warnings,
  };
}

/**
 * Interpret a PDF's extracted text (embedded text layer or OCR spans) as a
 * song. One PDF is one song; additional pages continue it — running headers
 * repeating the title are stripped, footers become metadata.
 */
export function classifyPdfPages(pages: readonly PdfPageText[], fileName: string): PdfSongDraft[] {
  const fileTitle = fileName.replace(/\.pdf$/i, "").replace(/[\\/]/g, " ").trim() || "Untitled";
  const all: DocLine[] = [];
  for (const page of pages) {
    const gutter = columnSplit(page);
    if (gutter === null) {
      all.push(...linesOf(page));
    } else {
      // Two-column layout: line-group each column separately — running
      // linesOf first would merge both columns' tokens into one line.
      const left: PdfPageText = { ...page, spans: page.spans.filter((s) => s.x < gutter) };
      const right: PdfPageText = { ...page, spans: page.spans.filter((s) => s.x >= gutter) };
      const L = linesOf(left), R = linesOf(right);
      all.push(...L, ...R);
    }
  }
  const drafts = segment(all, fileTitle);
  return drafts.map((d) => buildSong(d, fileTitle));
}
