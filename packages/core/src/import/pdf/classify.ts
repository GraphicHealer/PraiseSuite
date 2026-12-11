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

/** A token that reads as a chord (G, Em7, D/F#, Cadd9, A7sus4, F#m7b5, Bb…). */
function isChordLike(t: string): boolean {
  if (t.length > 14) return false;
  const slash = t.split("/");
  if (!CHORD_TOKEN.test(slash[0]!)) return false;
  // Reject words that accidentally fit (e.g. "Ab" is a chord, "Amen" is not —
  // the regex already blocks the trailing "en").
  if (slash.length > 1 && !CHORD_TOKEN.test(slash.slice(1).join("/"))) return false;
  return true;
}

const SECTION_WORDS: [RegExp, string][] = [
  [/^verse\s*(\d+)?/i, "V"],
  [/^chorus\s*(\d+)?/i, "C"],
  [/^(refrain|reprise)\s*(\d+)?/i, "C"],
  [/^pre[\s-]?chorus\s*(\d+)?/i, "P"],
  [/^bridge\s*(\d+)?/i, "B"],
  [/^tag\s*(\d+)?/i, "T"],
  [/^(intro|instrumental)\s*(\d+)?/i, "I"],
  [/^(outro|ending|interlude|vamp)\s*(\d+)?/i, "O"],
];

function sectionLabel(text: string): string | null {
  const t = text.replace(/[()[\]]/g, "").trim();
  for (const [re, label] of SECTION_WORDS) {
    const m = re.exec(t);
    if (m !== null && m[0].length >= t.replace(/\s*\d+\s*$/, "").trim().length - 1) {
      const num = (m[1] ?? m[2] ?? "").trim();
      return label + num;
    }
  }
  return null;
}

const FOOTER_RE =
  /^\s*(page\s+\d+(\s+of\s+\d+)?|\d+\s+of\s+\d+|ccli\s+(song\s+)?(license|#|no\.?)|printed\s+|\d+\s*$)/i;

/** Cluster spans into visual lines (y-tolerant grouping). */
function linesOf(page: PdfPageText): DocLine[] {
  const spans = page.spans
    .filter((s) => s.text.trim() !== "")
    .sort((a, b) => a.y - b.y || a.x - b.x);
  if (spans.length === 0) return [];
  const heights = spans.map((s) => s.height || s.size || 10).sort((a, b) => a - b);
  const medH = heights[Math.floor(heights.length / 2)] ?? 10;
  const tol = Math.max(1.5, medH * 0.5);

  const lines: { y: number; spans: PdfTextSpan[] }[] = [];
  for (const s of spans) {
    const last = lines[lines.length - 1];
    if (last !== undefined && Math.abs(s.y - last.y) <= tol) last.spans.push(s);
    else lines.push({ y: s.y, spans: [s] });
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
          tokens.push({ text: p, x: s.x + charW * off, w: charW * p.length });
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
    const x0 = Math.min(...ls.map((s) => s.x));
    const x1 = Math.max(...ls.map((s) => s.x + s.width));
    const size = Math.max(...ls.map((s) => s.size ?? s.height));
    return {
      page: page.page,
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

/** Find a vertical gutter splitting a page into 2 columns (songbook layout). */
function columnSplit(page: PdfPageText): number | null {
  const body = page.spans.filter((s) => s.text.trim() !== "");
  if (body.length < 24) return null;
  const ys = body.map((s) => s.y);
  const top = Math.min(...ys);
  const bottom = Math.max(...body.map((s) => s.y + s.height));
  const W = page.width;
  // A gutter must span essentially the full text height and be reasonably wide.
  const step = Math.max(4, W / 60);
  let best: { x: number; w: number } | null = null;
  for (let x = W * 0.25; x <= W * 0.75; x += step) {
    for (const w of [18, 24, 30, 40]) {
      const left = body.filter((s) => s.x + s.width <= x);
      const right = body.filter((s) => s.x >= x + w);
      if (left.length < 8 || right.length < 8 || left.length + right.length < body.length * 0.98)
        continue;
      const gapSpans = body.filter((s) => s.x < x + w && s.x + s.width > x);
      if (gapSpans.length > body.length * 0.02) continue;
      if (bottom - top < page.height * 0.3) continue;
      const score = w;
      if (best === null || score > best.w) best = { x, w: score };
    }
  }
  return best !== null ? best.x + best.w / 2 : null;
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
  if ((m = /\bkey\s*(?:of|:|=)\s*([A-G][#b]?m?)\b/i.exec(t))) {
    meta.key = m[1]!;
    return true;
  }
  if ((m = /\bcapo\s*(?:fret\s*)?(\d+)/i.exec(t))) {
    meta.capo = Number(m[1]);
    return true;
  }
  if ((m = /\btempo\s*[:=]?\s*(\d{2,3})\b/i.exec(t)) ?? (m = /\b(\d{2,3})\s*bpm\b/i.exec(t))) {
    meta.tempo = m[1]!;
    return true;
  }
  if ((m = /\bccli[^0-9]*(\d{4,})/i.exec(t))) {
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
  const t = text.trim();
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
    meta.ccli = m[1]!;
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
 * Split document lines into song drafts. Song boundaries are page-top title
 * blocks: the first content line of a page only has to be slightly bigger
 * than body text, while a mid-page break needs a clearly bigger line. A page
 * opening with body text continues the previous song; a big line repeating
 * the current title is a running header and is skipped. A "title" that is
 * followed by no body lines before the next title was a false positive —
 * it's folded back into the preceding song.
 */
function segment(lines: DocLine[], fileTitle: string, pageHeights: Map<number, number>): Draft[] {
  const med = bodySize(lines);
  const drafts: Draft[] = [];
  const seenTop = new Set<number>();
  for (const l of lines) {
    if (FOOTER_RE.test(l.text)) continue;
    const pageH = pageHeights.get(l.page) ?? 792;
    const atTop = !seenTop.has(l.page) && l.y < pageH * 0.3;
    seenTop.add(l.page);
    const sizeMin = atTop ? med * 1.12 : med * 1.5;
    const isTitle =
      l.size >= sizeMin &&
      l.text !== "" &&
      sectionLabel(l.text) === null &&
      !isChordRow(l) &&
      l.tokens.length <= 12;
    const cur = drafts[drafts.length - 1];
    if (isTitle && (cur === undefined || cur.title.toLowerCase() !== l.text.toLowerCase())) {
      drafts.push({ title: l.text.trim(), titleSize: l.size, titleLine: l, lines: [], pages: new Set() });
      continue;
    }
    if (isTitle) continue; // repeated title = running header → skip
    if (drafts.length === 0) {
      drafts.push({ title: fileTitle, titleSize: 0, titleLine: null, lines: [], pages: new Set() });
    }
    const d = drafts[drafts.length - 1]!;
    d.lines.push(l);
    d.pages.add(l.page);
  }
  // Fold empty drafts (misdetected titles) back into the flow.
  const out: Draft[] = [];
  for (const d of drafts) {
    if (d.lines.length > 0 || d.titleLine === null) {
      out.push(d);
      continue;
    }
    const prev = out[out.length - 1];
    if (prev !== undefined) {
      prev.lines.push(d.titleLine);
      prev.pages.add(d.titleLine.page);
    } else {
      // No previous song — keep the title line as content of the NEXT draft.
      const next = drafts[drafts.indexOf(d) + 1];
      if (next !== undefined) next.lines.unshift(d.titleLine);
    }
  }
  return out.length > 0 ? out : [{ title: fileTitle, titleSize: 0, titleLine: null, lines, pages: new Set(lines.map((l) => l.page)) }];
}

/** Chord row: ≥60% chord-shaped tokens (and at least one). */
function isChordRow(l: DocLine): boolean {
  if (l.tokens.length === 0) return false;
  const c = l.tokens.filter((t) => isChordLike(t.text)).length;
  return c / l.tokens.length >= 0.6;
}

/** Anchor a chord row onto the lyric line that follows it. */
function anchorChords(chord: DocLine, lyric: DocLine): ChordAnnotation[] {
  const charW = Math.max(0.5, (lyric.x1 - lyric.x0) / Math.max(lyric.text.length, 1));
  const out: ChordAnnotation[] = [];
  for (const t of chord.tokens) {
    const offset = Math.round((t.x - lyric.x0) / charW);
    out.push({
      offset: Math.max(0, Math.min(offset, lyric.text.length)),
      chord: parseChord(t.text),
    });
  }
  return out;
}

function buildSong(d: Draft, fileTitle: string): PdfSongDraft {
  const meta: Meta = { authors: [], key: null, capo: null, tempo: null, ccli: null, copyright: null };
  const warnings: string[] = [];
  const lines = [...d.lines].sort((a, b) => a.page - b.page || a.y - b.y);

  // Header zone: metadata lines before the first body-ish line.
  let bodyStart = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (FOOTER_RE.test(l.text)) continue;
    if (readMeta(l.text, meta)) continue;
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
    section.lines.push({
      text: "",
      chords: chord.tokens.map((t) => ({ offset: Math.round(t.x - chord.x0), chord: parseChord(t.text) })),
      breakBefore: "none",
      prefix: null,
      kind: "chord",
      lang: null,
    });
  };

  for (const l of body) {
    if (FOOTER_RE.test(l.text) || readTailMeta(l.text, meta)) continue;
    const label = sectionLabel(l.text);
    if (label !== null && !isChordRow(l)) {
      explicitSections = true;
      sections.push({
        id: uuidv7() as SongSection["id"],
        type: sectionTypeOf(label),
        label,
        lines: [],
        options: {},
      });
      section = sections[sections.length - 1]!;
      pendingChord = null;
      continue;
    }
    if (isChordRow(l)) {
      // Stack consecutive chord rows into one annotation row set.
      if (pendingChord !== null) {
        pendingChord.tokens.push(...l.tokens);
      } else {
        pendingChord = { ...l, tokens: [...l.tokens] };
      }
      continue;
    }
    const lyric: LyricLine = {
      text: l.text,
      chords: pendingChord !== null ? anchorChords(pendingChord, l) : [],
      breakBefore: "none",
      prefix: null,
      kind: "lyric",
      lang: null,
    };
    pendingChord = null;
    section.lines.push(lyric);
  }
  if (pendingChord !== null) pushChordLine(pendingChord);

  const realSections = explicitSections ? sections : [section];

  const title = deshout(d.title !== "" ? d.title : fileTitle);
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
    timeSignature: null,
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
        timeSignature: null,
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
 * Interpret a PDF's extracted text (embedded text layer or OCR spans) as one
 * or more songs: multi-song documents split at title blocks, and a page that
 * opens with body content continues the previous song.
 */
export function classifyPdfPages(pages: readonly PdfPageText[], fileName: string): PdfSongDraft[] {
  const fileTitle = fileName.replace(/\.pdf$/i, "").replace(/[\\/]/g, " ").trim() || "Untitled";
  const all: DocLine[] = [];
  for (const page of pages) {
    const gutter = columnSplit(page);
    const lines = linesOf(page);
    if (gutter === null) {
      all.push(...lines);
    } else {
      // Two-column layout: emit the left column's lines, then the right's —
      // keeping y-order inside each column.
      all.push(...lines.filter((l) => l.x0 < gutter), ...lines.filter((l) => l.x0 >= gutter));
    }
  }
  const drafts = segment(all, fileTitle, new Map(pages.map((p) => [p.page, p.height])));
  return drafts.map((d) => buildSong(d, fileTitle));
}
