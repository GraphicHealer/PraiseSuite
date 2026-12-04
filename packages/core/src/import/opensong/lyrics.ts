import type {
  ChordAnnotation,
  LineBreak,
  LyricLine,
  SectionType,
  SongSection,
} from "../../domain/songs/types.js";
import { parseChord } from "../../domain/chords/parse.js";
import { transposeChord } from "../../domain/chords/transpose.js";

export interface LyricsParseResult {
  sections: ParsedSection[];
  warnings: string[];
}

/** A section before IDs are assigned — content identical to SongSection minus id. */
export type ParsedSection = Omit<SongSection, "id">;

const SECTION_RE = /^\[\s*([^\]]*?)\s*\]\s*(?:\(([^)]*)\))?\s*$/;

function sectionType(label: string): SectionType {
  switch (label.charAt(0).toUpperCase()) {
    case "V":
      return "verse";
    case "C":
      return "chorus";
    case "P":
      return "prechorus";
    case "B":
      return "bridge";
    case "T":
      return "tag";
    case "I":
      return "intro";
    case "O":
      return "outro";
    default:
      return "other";
  }
}

/**
 * OpenSong `[X](opt;k=v;flag)` header (SongML ParseSectionLine).
 * Also handles the legacy `Foo-L`/`FooL` bilingual suffix.
 */
function parseSectionHeader(line: string): {
  label: string;
  options: Record<string, string | null>;
} | null {
  const m = SECTION_RE.exec(line);
  if (!m) return null;
  let label = (m[1] ?? "").trim();
  const options: Record<string, string | null> = {};
  const optStr = m[2];
  if (optStr !== undefined) {
    for (const part of optStr.split(";")) {
      const eq = part.indexOf("=");
      if (eq === -1) options[part.trim()] = null;
      else options[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
    }
  } else if (label.length > 1 && label.endsWith("L")) {
    options["L"] = null;
    label = label.slice(0, -1).trimEnd();
    if (label.endsWith("-")) label = label.slice(0, -1).trimEnd();
  }
  return { label, options };
}

/** Chord token positions in a '.' line. Offset = index-1: the lyric line's prefix char aligns with the '.' column. */
function chordAnnotations(chordLine: string): ChordAnnotation[] {
  const out: ChordAnnotation[] = [];
  let i = 1; // skip the '.' prefix
  while (i < chordLine.length) {
    if (chordLine[i] !== " ") {
      let end = i;
      while (end < chordLine.length && chordLine[end] !== " ") end++;
      out.push({ offset: i - 1, chord: parseChord(chordLine.slice(i, end)) });
      i = end;
    } else {
      i++;
    }
  }
  return out;
}

/**
 * Split a lyric line on | / || break markers, re-basing chord offsets into
 * each piece. SongML: "|" is a line break WITHIN the slide (DeflateString
 * -> Chr(10)); "||" is the only slide boundary.
 */
function splitOnBreaks(
  text: string,
  chords: ChordAnnotation[],
): { text: string; chords: ChordAnnotation[]; break: LineBreak }[] {
  const pieces: { text: string; chords: ChordAnnotation[]; break: LineBreak }[] = [];
  const starts: number[] = [];
  let pos = 0;
  // split(/(\|+)/) alternates piece, separator, piece...
  const parts = text.split(/(\|+)/);
  for (let i = 0; i < parts.length; i += 2) {
    const piece = parts[i]!;
    const sep = i > 0 ? parts[i - 1]! : "";
    starts.push(pos);
    pieces.push({
      // Keep the trailing space when a |/|| separator follows so "a | b"
      // rejoins verbatim; only the final piece is trimmed.
      text: i + 1 < parts.length ? piece : piece.trimEnd(),
      chords: [],
      break: sep.length >= 2 ? "bar" : sep.length === 1 ? "inline" : "none",
    });
    // Advance past this piece AND the separator that follows it.
    pos += piece.length + (i + 1 < parts.length ? parts[i + 1]!.length : 0);
  }
  pieces.forEach((piece, i) => {
    const start = starts[i]!;
    const nextStart = i + 1 < starts.length ? starts[i + 1]! : Number.MAX_SAFE_INTEGER;
    piece.chords = chords
      .filter((c) => c.offset >= start && c.offset < nextStart)
      .map((c) => ({ offset: c.offset - start, chord: c.chord }));
  });
  return pieces;
}

/**
 * Parse an OpenSong `<lyrics>` block into canonical sections (TAS 8.4):
 * `.` chord lines become offset-anchored annotations; `|`/`||` breaks and
 * blank lines are preserved verbatim (OpenSong stores <lyrics> verbatim —
 * blanks only mean slide-changes at PRESENTATION time via
 * blank_is_slide_change, see slicesOfSection); `;` comments and `-`
 * directives are preserved; `1`-`9` line prefixes become the prefix column;
 * `(L)` sections get interleaved lang assignments.
 */
export function parseOpenSongLyrics(lyrics: string): LyricsParseResult {
  const warnings: string[] = [];
  const sections: ParsedSection[] = [];
  const raw = lyrics
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trimEnd());

  // Tagged sections collect in order; untagged (pre-[tag]) content uses
  // SongML's LyricsToSections dict model: a digit-prefixed line starts/extends
  // subsection "1".."9", everything else accumulates in "" (the default
  // subsection). Subsections keep first-appearance order and merge
  // non-consecutive same-key lines, exactly like OpenSong's dict.
  let section: ParsedSection | null = null;
  const defaultDict = new Map<string, ParsedSection>();
  const defaultOrder: string[] = [];
  let lastDefaultKey = "";
  // SongML's sections dict merges repeated headers — "[C]" blocks two
  // verses apart concatenate into one "C" entry, and Xojo Dictionary keys
  // compare caselessly so "[c]" hits the same entry as "[C]".
  const taggedDict = new Map<string, ParsedSection>();
  // Separator source lines awaiting attachment: "" = blank line ("slide"
  // boundary, conditional on blank_is_slide_change), "||" = a bare bars
  // line ("barline", always a boundary). The verbatim list is kept so
  // export re-emits the run exactly — OpenSong stores <lyrics> verbatim.
  let pendingSeps: string[] = [];
  const lastSepIsBar = () => /^\|{2,}$/.test(pendingSeps[pendingSeps.length - 1] ?? "");
  const defaultSection = (key: string): ParsedSection => {
    let s = defaultDict.get(key);
    if (!s) {
      s = { type: "other", label: key, lines: [], options: {}, untagged: true };
      // A blank source line between untagged subsections is the join, not an
      // interior break — capture it on the section instead of the first line.
      if (defaultOrder.length > 0 && pendingSeps.length > 0) {
        s.leadingBlank = !lastSepIsBar();
        s.leadingSeparators = pendingSeps;
        pendingSeps = [];
      }
      defaultDict.set(key, s);
      defaultOrder.push(key);
    }
    lastDefaultKey = key;
    return s;
  };

  let pendingChords: ChordAnnotation[] = [];
  // Armed "." rows not yet consumed by a lyric line — kept per-row so a run
  // of orphan chord lines flushes back as one line each (round-trip), and
  // the raw source text is preserved (tabs, exact spacing) for verbatim
  // re-emission on export.
  let pendingChordRows: { src: number; chords: ChordAnnotation[]; raw: string }[] = [];
  // Verbatim rows of the chord block currently covering digit/space lines —
  // every covered line carries them so export dedupes/emits correctly.
  let coveredRows: string[] | undefined;
  // SongML FindLyricLineCount: one chord line covers every consecutive
  // digit-prefixed line, or one space-prefixed line (+1 when bilingual).
  let chordCover: "armed" | "digits" | "space" | "none" = "none";
  let coverSpaceLeft = 0;

  const pushLine = (line: LyricLine, defaultKey?: string, srcIdx?: number) => {
    const target = section ?? defaultSection(defaultKey ?? lastDefaultKey);
    if (pendingSeps.length > 0 && line.breakBefore === "none") {
      line.breakBefore = lastSepIsBar() ? "barline" : "slide";
      // Verbatim seps only when a single blank wouldn't reproduce the source.
      if (pendingSeps.length > 1 || pendingSeps[0] !== "") line.sourceBreaks = [...pendingSeps];
    }
    pendingSeps = [];
    if (srcIdx !== undefined) line.sourceLine = srcIdx;
    target.lines.push(line);
  };

  /**
   * OpenSong draws a "." row even with no lyric line under it (standalone
   * chord row in print, invisible on slides). When something other than a
   * lyric line follows — comment, directive, header, break, EOF — the row
   * becomes a kind:"chord" line instead of being dropped.
   */
  const flushOrphanChords = () => {
    // Only rows still "armed" (never consumed by a lyric line) are orphans —
    // pendingChords that survive digit/space coverage were already applied
    // and are just cleared.
    if (chordCover === "armed") {
      for (const r of pendingChordRows) {
        pushLine(
          {
            text: "", chords: r.chords, breakBefore: "none", prefix: null,
            kind: "chord", lang: null, sourceChordRows: [r.raw],
          },
          undefined,
          r.src,
        );
      }
    }
    pendingChords = [];
    pendingChordRows = [];
    coveredRows = undefined;
    chordCover = "none";
  };

  for (const [srcIdx, line] of raw.entries()) {
    const c0 = line.charAt(0);
    if (/^\|{2,}$/.test(line)) {
      flushOrphanChords();
      // A line that is only "||" is a bare slide separator — always a break.
      pendingSeps.push(line);
      continue;
    }
    if (line === "" || /^\|$/.test(line)) {
      flushOrphanChords();
      // SongML stores <lyrics> verbatim: blanks are kept in the model as
      // "slide" breaks (conditional at presentation time via
      // blank_is_slide_change) so they export back exactly. A lone "|"
      // deflates to an empty display line — same handling.
      pendingSeps.push(line);
      continue;
    }
    if (c0 === "[") {
      const parsed = parseSectionHeader(line);
      if (!parsed) {
        warnings.push(`Malformed section header: ${line}`);
        flushOrphanChords();
        // SongML ParseSectionLine leaves section="" on a failed header, so
        // the block's lines form their own unnamed section — they must not
        // fold into the previous one. rawHeader keeps the verbatim line
        // ("[V1") for re-emission, since label "" alone serializes to no
        // header and the boundary would be lost.
        section = { type: "other", label: "", options: {}, lines: [], rawHeader: line, sourceLine: srcIdx };
        section.leadingBlank = pendingSeps.length > 0 && !lastSepIsBar();
        if (pendingSeps.length > 0) section.leadingSeparators = pendingSeps;
        pendingSeps = [];
        sections.push(section);
        continue;
      }
      flushOrphanChords();
      const key = parsed.label.toUpperCase();
      const existing = taggedDict.get(key);
      if (existing) {
        // Repeated header: lines append to the first section with this
        // label; later options merge in (e.g. a "[C:L]" re-occurrence).
        // The re-occurrence is recorded so export re-emits the block in
        // place — OpenSong's file keeps every [C] where it was written.
        section = existing;
        (existing.repeatedHeaders ??= []).push({
          sourceLine: srcIdx,
          header: line,
          seps: pendingSeps.length > 0 ? [...pendingSeps] : undefined,
        });
        Object.assign(existing.options, parsed.options);
      } else {
        section = {
          type: sectionType(parsed.label),
          label: parsed.label,
          options: parsed.options,
          lines: [],
          sourceLine: srcIdx,
        };
        // A blank line between sections is the join, not an interior break.
        section.leadingBlank = pendingSeps.length > 0 && !lastSepIsBar();
        if (pendingSeps.length > 0) section.leadingSeparators = [...pendingSeps];
        sections.push(section);
        taggedDict.set(key, section);
      }
      pendingSeps = [];
      continue;
    }
    if (c0 === ".") {
      // A chord line annotates the lyric line(s) that follow it. Only
      // consecutive "." lines accumulate; a new "." after a consumed block
      // starts a fresh row.
      if (chordCover !== "armed") {
        pendingChords = [];
        pendingChordRows = [];
      }
      const row = chordAnnotations(line);
      if (row.length === 0) {
        // An empty "." row carries no chords — coverage would swallow it.
        // Keep it as a standalone row so it re-emits "." verbatim.
        flushOrphanChords();
        pushLine(
          { text: "", chords: [], breakBefore: "none", prefix: null, kind: "chord", lang: null },
          undefined,
          srcIdx,
        );
        continue;
      }
      pendingChords = pendingChords.concat(row);
      pendingChordRows.push({ src: srcIdx, chords: row, raw: line });
      chordCover = "armed";
      continue;
    }
    if (c0 === ";") {
      flushOrphanChords();
      pushLine(
        {
          text: line.slice(1),
          chords: [],
          breakBefore: "none",
          prefix: null,
          kind: "comment",
          lang: null,
        },
        undefined,
        srcIdx,
      );
      continue;
    }
    if (c0 === "-") {
      flushOrphanChords();
      pushLine(
        {
          text: line.slice(1),
          chords: [],
          breakBefore: "none",
          prefix: null,
          kind: "directive",
          lang: null,
        },
        undefined,
        srcIdx,
      );
      continue;
    }

    const isDigitPrefix = c0 >= "1" && c0 <= "9";
    // SongML LyricsToSections consumes ANY other non-space first char as a
    // subsection marker too — "0 my soul." is marker "0" + text " my soul."
    // (U7). Markers don't consume an armed chord row: FindLyricLineCount
    // returns 0 for them, leaving the "." row standalone.
    if (!isDigitPrefix && c0 !== " ") flushOrphanChords();
    const prefix = c0 === " " ? null : c0;
    const text = line.slice(1);

    // Chord coverage: does this lyric line inherit the pending chord row?
    let covered = false;
    if (chordCover === "armed") {
      covered = true;
      // Consumed — keep the rows' raw source text for verbatim re-emit.
      coveredRows = pendingChordRows.map((r) => r.raw);
      pendingChordRows = [];
      if (isDigitPrefix) {
        chordCover = "digits";
      } else if (c0 === " ") {
        chordCover = "space";
        coverSpaceLeft = section !== null && "L" in section.options ? 1 : 0;
      } else {
        chordCover = "none";
      }
    } else if (chordCover === "digits" && isDigitPrefix) {
      covered = true;
    } else if (chordCover === "space" && c0 === " " && coverSpaceLeft > 0) {
      covered = true;
      coverSpaceLeft--;
      if (coverSpaceLeft === 0) chordCover = "none";
    } else {
      chordCover = "none";
    }
    const lineChords = covered ? pendingChords : [];
    const lineChordRows = covered && coveredRows !== undefined && coveredRows.length > 0 ? coveredRows : undefined;
    if (!covered) pendingChords = [];
    // Once the block is fully consumed, clear for the next '.' line.
    if (chordCover === "none") {
      pendingChords = [];
      coveredRows = undefined;
    }

    const pieces = splitOnBreaks(text, lineChords);
    pieces.forEach((piece, pieceIdx) => {
      pushLine(
        {
          text: piece.text,
          chords: piece.chords,
          breakBefore: piece.break,
          // | / || continuation pieces keep the source prefix — in SongML
          // they are the same subsection line (re-review C1).
          prefix,
          kind: "lyric",
          lang: null,
          // The covering rows attach to the first piece — they sit above
          // this source line verbatim on export.
          ...(pieceIdx === 0 && lineChordRows !== undefined
            ? { sourceChordRows: lineChordRows }
            : {}),
        },
        prefix ?? "",
        srcIdx,
      );
    });
  }

  // Assemble: untagged subsections in first-appearance order, then tagged.
  const untagged = defaultOrder.map((k) => defaultDict.get(k)!);
  sections.unshift(...untagged);

  // Second pass: interleaved lang 1/2 within bilingual (L) sections.
  for (const s of sections) {
    if (!("L" in s.options)) continue;
    let n = 0;
    for (const line of s.lines) {
      if (line.kind !== "lyric") continue;
      line.lang = (n % 2 === 0 ? 1 : 2) as 1 | 2;
      n++;
    }
  }

  flushOrphanChords();
  // Trailing blanks / bare "||" lines at EOF — attached to the last section
  // so export re-emits them verbatim (OpenSong stores <lyrics> verbatim).
  if (pendingSeps.length > 0) {
    const last = sections[sections.length - 1];
    if (last !== undefined) last.trailingSeparators = [...pendingSeps];
    pendingSeps = [];
  }
  // Pre-tag content is legal OpenSong (untagged songs, comment preambles) —
  // only flag it when actual lyric lines float in front of tagged sections,
  // which usually means a missing [tag].
  const first = sections[0];
  if (
    sections.length > 1 &&
    first !== undefined &&
    first.label === "" &&
    first.lines.some((l) => l.kind === "lyric")
  ) {
    warnings.push(
      "Lyric lines found before the first [section] tag; wrapped in an implicit section.",
    );
  }
  return { sections, warnings };
}

/**
 * Transpose chord tokens in place within "." chord lines — OpenSong SongML's
 * Transpose behavior: only chord names change; lyric lines, comments,
 * directives, and all spacing are untouched. If a transposed name overruns
 * the next token's column, following tokens cascade right (columns re-pad,
 * as SongML does by padding rows to the longest slice).
 */
export function transposeSourceText(source: string, semitones: number, opts: { preferFlats?: boolean } = {}): string {
  if (semitones === 0) return source;
  return source
    .split("\n")
    .map((line) => {
      if (!line.startsWith(".")) return line;
      // Token = whitespace-separated chord name after the "." prefix.
      const parts: { start: number; end: number; name: string }[] = [];
      const re = /\S+/g;
      re.lastIndex = 1;
      let m: RegExpExecArray | null;
      while ((m = re.exec(line)) !== null) parts.push({ start: m.index, end: m.index + m[0].length, name: m[0] });
      if (parts.length === 0) return line;
      let out = line.slice(0, parts[0]!.start);
      let cursor = parts[0]!.start;
      for (const p of parts) {
        // keep original spacing unless the previous token overran this column
        if (p.start > cursor) {
          out += line.slice(cursor, p.start);
          cursor = p.start;
        } else if (p.start < cursor) {
          out += " ";
          cursor += 1;
        }
        const name = transposeChord(
          parseChord(p.name),
          semitones,
          opts.preferFlats === undefined ? {} : { preferFlats: opts.preferFlats },
        ).display;
        out += name;
        cursor += name.length;
      }
      return out;
    })
    .join("\n");
}
