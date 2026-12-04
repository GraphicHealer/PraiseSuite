import type { Song, SongSection } from "../../domain/songs/types.js";
import type { Service } from "../../domain/services/types.js";

/** Escape for attribute values — '"' must be escaped here. */
function escapeXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Escape for element text — '"' stays literal, like OpenSong writes it. */
function escapeText(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function sectionHeader(s: SongSection): string {
  const opts = Object.entries(s.options)
    .map(([k, v]) => (v === null ? k : `${k}=${v}`))
    .join(";");
  return `[${s.label}]${opts ? `(${opts})` : ""}`;
}

/** Token for one arrangement sequence entry ("V1", "C", or "1" for untagged subsections). */
function seqToken(song: Song, as: { sectionId: string; prefix: string | null }): string {
  const label = song.sections.find((s) => s.id === as.sectionId)?.label ?? "";
  if (label === "") return "";
  // Untagged numeric subsections: label == prefix ("1") — don't double it.
  return as.prefix !== null && as.prefix !== label ? `${label}${as.prefix}` : label;
}

/** The order OpenSong would derive from the sections alone (LyricsToSections). */
function naturalOrderTokens(song: Song): string[] {
  const tokens: string[] = [];
  for (const s of song.sections) {
    const prefixes: string[] = [];
    for (const l of s.lines) {
      if (l.kind === "lyric" && l.prefix !== null && !prefixes.includes(l.prefix)) {
        prefixes.push(l.prefix);
      }
    }
    if (prefixes.length > 0) {
      for (const p of prefixes) tokens.push(p === s.label ? s.label : `${s.label}${p}`);
    } else if (s.label !== "") {
      tokens.push(s.label);
    }
  }
  return tokens;
}

/** Rebuild a '.' chord line aligned to the given text length. */
function chordLine(line: { text: string; chords: { offset: number; chord: { display: string } }[] }): string {
  if (line.chords.length === 0) return "";
  const chars: string[] = [];
  for (const c of line.chords) {
    // chars[k] renders at column k+1 (the '.' occupies column 0), and lyric
    // offset p also maps to column p+1 (the number prefix sits at column 0)
    // — so the chord lands at chars index `offset` exactly. Spread the name:
    // pushing it whole would count one element for several columns and push
    // every later chord right by (name.length - 1).
    const col = c.offset;
    while (chars.length < col) chars.push(" ");
    if (chars.length > col) chars.push(" "); // previous name overran: keep a gap
    chars.push(...c.chord.display);
  }
  return "." + chars.join("").trimEnd();
}

/** Serialize a line stream back to OpenSong lyric text (no section header). */
function serializeLines(
  lines: readonly import("../../domain/songs/types.js").LyricLine[],
  /** Verbatim separator lines to emit before this line (dict-merge
   *  reconstruction for untagged subsection joins). */
  sepsBefore?: (line: import("../../domain/songs/types.js").LyricLine) => string[] | undefined,
): string[] {
  const out: string[] = [];
  // "inline" break pieces rejoin into one source line (with merged chords).
  let pending: {
    text: string;
    chords: { offset: number; chord: { display: string } }[];
    prefix: string;
    sourceRows?: string[];
  } | null = null;
  // SongML FindLyricLineCount: one "." line covers a whole run of digit-
  // prefixed lines — dedupe identical chord rows across the run (R3).
  let lastDigitChord: string | null = null;

  const flush = () => {
    if (!pending) return;
    const cl = chordLine(pending);
    // Verbatim source rows (tabs/exact spacing) win over a rebuilt row.
    const clText = pending.sourceRows !== undefined ? pending.sourceRows.join("\n") : cl;
    const isDigit = pending.prefix >= "1" && pending.prefix <= "9";
    if (clText !== "" && clText !== (isDigit ? lastDigitChord : null)) {
      out.push(...(pending.sourceRows ?? [cl]));
    }
    lastDigitChord = isDigit && clText !== "" ? clText : null;
    out.push(pending.prefix + pending.text);
    pending = null;
  };

  for (const line of lines) {
    // Verbatim separator runs ("" blanks / bare "||" lines) re-emit exactly;
    // a lone blank defaults to "" and a lone "||" to "||" via breakBefore.
    const seps = sepsBefore?.(line) ?? line.sourceBreaks;
    if (seps !== undefined) {
      flush();
      out.push(...seps);
      lastDigitChord = null;
    } else if (line.breakBefore === "slide") {
      flush();
      out.push("");
      lastDigitChord = null;
    } else if (line.breakBefore === "barline") {
      flush();
      out.push("||");
      lastDigitChord = null;
    }
    if (line.kind !== "lyric") {
      flush();
      if (line.kind === "chord") {
        // Orphan "." row — no lyric line beneath it (before comments,
        // directives, headers, EOF). Emits standalone, exactly as written;
        // a "." line whose chord chars were all whitespace round-trips ".".
        out.push(
          ...(line.sourceChordRows ??
            [line.chords.length > 0 ? chordLine({ text: "", chords: line.chords }) : "."]),
        );
      } else {
        out.push((line.kind === "comment" ? ";" : "-") + line.text);
      }
      lastDigitChord = null;
      continue;
    }
    if (line.breakBefore === "inline" && pending) {
      const base = pending.text.length + 1; // rejoin via "|"
      pending.text += "|" + line.text;
      pending.chords.push(
        ...line.chords.map((c) => ({ offset: base + c.offset, chord: c.chord })),
      );
      continue;
    }
    if (line.breakBefore === "bar" && pending) {
      const base = pending.text.length + 2; // rejoin via "||" slide break
      pending.text += "||" + line.text;
      pending.chords.push(
        ...line.chords.map((c) => ({ offset: base + c.offset, chord: c.chord })),
      );
      continue;
    }
    if (line.breakBefore === "bar") {
      // Leading "||" with nothing pending: keep the slide boundary visible.
      flush();
      out.push("||");
    }
    flush();
    pending = {
      text: line.text,
      chords: line.chords.map((c) => ({ offset: c.offset, chord: c.chord })),
      prefix: line.prefix ?? " ",
      ...(line.sourceChordRows !== undefined ? { sourceRows: line.sourceChordRows } : {}),
    };
  }
  flush();
  return out;
}

/** Serialize one section back to OpenSong lyric text. */
function serializeSection(s: SongSection): string {
  // Untagged source content (default "" section and digit "1"-"9"
  // subsections) has no [header] in OpenSong files (D8). A malformed header
  // is re-emitted verbatim so the unnamed-section boundary survives.
  const noHeader =
    s.rawHeader === undefined &&
    (s.untagged === true || (s.label === "" && Object.keys(s.options).length === 0));
  const out: string[] = noHeader ? [] : [s.rawHeader ?? sectionHeader(s)];

  // Dict-merged repeated headers re-emit in place: split the line list at
  // each re-occurrence's source position and re-print the raw header. Only
  // possible when every line carries provenance — an edited section falls
  // back to one merged block.
  const repeats = (s.repeatedHeaders ?? []).slice().sort((a, b) => a.sourceLine - b.sourceLine);
  const allSourced =
    s.lines.every((l) => l.sourceLine !== undefined) &&
    s.lines.every((l, i) => i === 0 || l.sourceLine! >= s.lines[i - 1]!.sourceLine!);
  const trail = s.trailingSeparators ?? [];
  if (repeats.length === 0 || !allSourced) {
    return out.concat(serializeLines(s.lines), trail).join("\n");
  }
  let rest = s.lines;
  for (const r of repeats) {
    const cut = rest.findIndex((l) => l.sourceLine! > r.sourceLine);
    const seg = cut === -1 ? rest : rest.slice(0, cut);
    rest = cut === -1 ? [] : rest.slice(cut);
    // Source order per block: lines, the separators that preceded the
    // repeat header, then the raw header itself.
    out.push(serializeLines(seg).join("\n"), ...(r.seps ?? []), r.header);
  }
  out.push(serializeLines(rest).join("\n"), ...trail);
  return out.join("\n");
}

/**
 * The untagged block serializes as ONE stream sorted by sourceLine: dict
 * subsections merge non-consecutive same-key lines (e.g. verse1+chorus1),
 * so per-section emission can't recover source order — interleaving lines
 * across subsections can (Man Of Sorrows). Only used when every line has
 * provenance AND each section's model order still matches it — a line
 * without sourceLine, or a reorder that leaves sourceLines non-ascending
 * (edited in place via the API), can't be represented in the stream, so
 * the block falls back to section order.
 */
function serializeUntaggedBlock(sections: readonly SongSection[]): string {
  const allSourced = sections.every(
    (s) =>
      s.lines.every((l) => l.sourceLine !== undefined) &&
      s.lines.every((l, i) => i === 0 || l.sourceLine! >= s.lines[i - 1]!.sourceLine!),
  );
  const join = (s: SongSection) =>
    s.leadingSeparators !== undefined
      ? "\n" + s.leadingSeparators.join("\n") + "\n"
      : s.leadingBlank === false
        ? "\n"
        : "\n\n";
  if (!allSourced) {
    let out = "";
    sections.forEach((s, i) => {
      if (i > 0) out += join(s);
      out += serializeLines(s.lines).join("\n");
      out += (s.trailingSeparators ?? []).join("\n");
    });
    return out;
  }
  const all: import("../../domain/songs/types.js").LyricLine[] = [];
  const sepsBefore = new Map<import("../../domain/songs/types.js").LyricLine, string[]>();
  for (const sec of sections) {
    const sorted = [...sec.lines].sort(
      (a, b) => (a.sourceLine ?? Number.MAX_SAFE_INTEGER) - (b.sourceLine ?? Number.MAX_SAFE_INTEGER),
    );
    if (sorted[0] !== undefined) {
      const seps = sec.leadingSeparators ?? (sec.leadingBlank === true ? [""] : []);
      if (seps.length > 0) sepsBefore.set(sorted[0], seps);
    }
    for (const line of sorted) all.push(line);
  }
  all.sort(
    (a, b) => (a.sourceLine ?? Number.MAX_SAFE_INTEGER) - (b.sourceLine ?? Number.MAX_SAFE_INTEGER),
  );
  const trail = sections[sections.length - 1]?.trailingSeparators ?? [];
  return serializeLines(all, (l) => sepsBefore.get(l)).concat(trail).join("\n");
}

/**
 * Emit tagged sections as source-ordered runs: each section's first header
 * plus one run per repeated header, sorted by source position. This keeps
 * dict-merged repeat blocks (e.g. Faith is the Victory's [C]…[V2]…[C])
 * interleaved exactly where they were written. Only possible when every
 * line carries ascending provenance — edited sections fall back to
 * section-order emission.
 */
function serializeTaggedRuns(sections: readonly SongSection[], out: string): string | null {
  const canOrder = sections.every(
    (s) =>
      s.lines.every((l) => l.sourceLine !== undefined) &&
      s.lines.every((l, i) => i === 0 || l.sourceLine! >= s.lines[i - 1]!.sourceLine!),
  );
  if (!canOrder) return null;
  type Run = { pos: number; header: string | null; seps: string[] | undefined; lines: SongSection["lines"] };
  const runs: Run[] = [];
  let ordinal = 0;
  for (const s of sections) {
    const repeats = (s.repeatedHeaders ?? []).slice().sort((a, b) => a.sourceLine - b.sourceLine);
    const noHeader =
      s.rawHeader === undefined &&
      (s.untagged === true || (s.label === "" && Object.keys(s.options).length === 0));
    let rest = s.lines;
    runs.push({
      pos: (s.sourceLine ?? Number.MAX_SAFE_INTEGER) * 100 + ordinal++,
      header: noHeader ? null : (s.rawHeader ?? sectionHeader(s)),
      seps: s.leadingSeparators,
      lines: [],
    });
    for (const r of repeats) {
      const cut = rest.findIndex((l) => l.sourceLine! > r.sourceLine);
      const seg = cut === -1 ? rest : rest.slice(0, cut);
      rest = cut === -1 ? [] : rest.slice(cut);
      runs[runs.length - 1]!.lines = seg;
      runs.push({
        pos: r.sourceLine * 100 + ordinal++,
        header: r.header,
        seps: r.seps,
        lines: [],
      });
    }
    runs[runs.length - 1]!.lines = rest;
  }
  runs.sort((a, b) => a.pos - b.pos);
  for (const run of runs) {
    if (run.seps !== undefined && run.seps.length > 0) {
      out += (out === "" ? "" : "\n") + run.seps.join("\n") + "\n";
    } else if (out !== "") {
      out += "\n";
    }
    const body = serializeLines(run.lines).join("\n");
    out += run.header !== null ? run.header + (body !== "" ? "\n" + body : "") : body;
  }
  return out;
}

/**
 * Join serialized sections: "\n\n" when a blank source line separated them
 * (leadingBlank), "\n" when the next header followed directly. Sections
 * parsed before leadingBlank existed default to "\n\n" (the old join).
 * The leading untagged run serializes as one source-ordered stream; tagged
 * sections emit as source-ordered runs when provenance is complete.
 */
function joinSections(sections: readonly SongSection[]): string {
  let i = 0;
  while (i < sections.length && sections[i]!.untagged === true) i++;
  const untagged = i > 0 ? serializeUntaggedBlock(sections.slice(0, i)) : "";
  const tagged = serializeTaggedRuns(sections.slice(i), untagged);
  if (tagged !== null) {
    // Untagged trailing seps are already appended inside the block emit.
    const trail = i < sections.length ? (sections[sections.length - 1]?.trailingSeparators ?? []) : [];
    return trail.length > 0 ? tagged + "\n" + trail.join("\n") : tagged;
  }
  const chunks: { text: string; seps: string[] | undefined; leadingBlank: boolean | undefined }[] = [];
  if (i > 0) chunks.push({ text: untagged, seps: undefined, leadingBlank: undefined });
  for (const s of sections.slice(i)) chunks.push({ text: serializeSection(s), seps: s.leadingSeparators, leadingBlank: s.leadingBlank });
  let out = "";
  chunks.forEach((c, n) => {
    if (n > 0) {
      out +=
        c.seps !== undefined
          ? "\n" + c.seps.join("\n") + "\n"
          : c.leadingBlank === false
            ? "\n"
            : "\n\n";
    }
    out += c.text;
  });
  return out;
}

/** Serialize just the lyric block (OpenSong <lyrics> notation) — used by source editors. */
export function serializeOpenSongLyrics(song: Pick<Song, "sections">): string {
  return joinSections(song.sections);
}

/** Serialize a Song to the OpenSong XML song format. */
export function serializeOpenSongSong(song: Song): string {
  const arr = song.arrangements[0];
  const seqTokens = arr ? arr.sequence.map((as) => seqToken(song, as)).filter((t) => t !== "") : [];
  const presentationRaw = song.presentationRaw ?? null;
  // <presentation>: write the raw source order when it still matches the
  // sequence; when the file had none, keep it empty unless the order
  // actually differs from the natural section expansion (D8).
  const presentation =
    presentationRaw !== null && presentationRaw.trim().split(/\s+/).join(" ") === seqTokens.join(" ")
      ? presentationRaw
      : presentationRaw === null && seqTokens.join(" ") === naturalOrderTokens(song).join(" ")
        ? ""
        : seqTokens.join(" ");

  const el = (tag: string, value: string | null | number | undefined) =>
    `  <${tag}>${escapeText(value === null || value === undefined ? "" : String(value))}</${tag}>`;

  const lyrics = joinSections(song.sections);

  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n<song>\n` +
    el("title", song.title) +
    "\n" +
    el("author", song.authors.join("; ")) +
    "\n" +
    el("copyright", song.copyright) +
    "\n" +
    el("presentation", presentation) +
    "\n" +
    `  <capo print="${arr?.capoPrint === true ? "true" : "false"}"${arr?.capoSharp === undefined || arr?.capoSharp === null ? "" : ` sharp="${arr.capoSharp}"`}>${arr?.capo ?? ""}</capo>\n` +
    el("tempo", song.tempo) +
    "\n" +
    el("time_sig", song.timeSignature) +
    "\n" +
    el("ccli", song.ccliNumber) +
    "\n" +
    el("theme", song.theme) +
    "\n" +
    el("alttheme", song.secondaryTheme) +
    "\n" +
    el("aka", song.aka) +
    "\n" +
    el("key", song.defaultKey) +
    "\n" +
    el("key_line", song.keyLine) +
    "\n" +
    el("user1", song.userFields?.user1 ?? "") +
    "\n" +
    el("user2", song.userFields?.user2 ?? "") +
    "\n" +
    el("user3", song.userFields?.user3 ?? "") +
    "\n" +
    (song.hymnNumber === null || song.hymnNumber === undefined ? "" : el("hymn_number", song.hymnNumber) + "\n") +
    // OpenSong writes <linked_songs><linked_song>name</linked_song>…</linked_songs>
    // (self-closing when empty), never a newline-joined text node.
    ((song.linkedSongs ?? []).length === 0
      ? "  <linked_songs/>\n"
      : `  <linked_songs>\n${song.linkedSongs
          .map((s) => `    <linked_song>${escapeText(s)}</linked_song>`)
          .join("\n")}\n  </linked_songs>\n`) +
    (song.notes === null || song.notes === undefined ? "" : el("notes", song.notes) + "\n") +
    (song.background === null ? "" : el("background", song.background) + "\n") +
    serializeBackgrounds(song) +
    `  <lyrics>${escapeText(lyrics)}</lyrics>\n` +
    // Unmodeled source elements round-trip verbatim (<pitch>, …).
    (song.extras ?? []).map((x) => `  ${x}\n`).join("") +
    // Song-level <style> (OpenSong "Override Style") — emitted verbatim, last
    // child like OpenSong writes it.
    (song.styleXml === null || song.styleXml === undefined
      ? ""
      : `  ${song.styleXml}\n`) +
    `</song>\n`
  );
}

/** <backgrounds> block — verse-specific images with fit/link/as-text flags. */
function serializeBackgrounds(song: Song): string {
  const bg = song.backgrounds;
  if (bg == null || bg.items === undefined) return "";
  const items = bg.items
    .map((i) => {
      // OpenSong <filename> is a Backgrounds/ file name — emit the original
      // name, never a raw storage key path (D8).
      const name = i.filename ?? (i.key !== null ? (i.key.split("/").pop() ?? null) : null);
      return (
        `    <background verse="${escapeXml(i.verse)}">` +
        (name !== null ? `<filename>${escapeXml(name)}</filename>` : "") +
        `</background>`
      );
    })
    .join("\n");
  return (
    `  <backgrounds resize="${escapeXml(bg.resize)}" keep_aspect="${bg.keepAspect}" ` +
    `link="${bg.link}" background_as_text="${bg.asText}">\n${items}\n  </backgrounds>\n`
  );
}

/** Serialize a Service to the OpenSong set format (<set><slide_groups>…). */
export function serializeOpenSongSet(
  service: Service,
  songRef: (id: string) => { name: string; folder: string | null } | null,
  /** Resolves a media storageKey -> base64 for re-embedding <image> data. */
  imageData?: (storageKey: string) => string | null,
): string {
  const slides = (item: Service["items"][number]) =>
    item.slides.length === 0
      ? ""
      : `\n      <slides>\n${item.slides
          .map((s) => `        <slide>\n          <body>${escapeText(s.body)}</body>\n        </slide>`)
          .join("\n")}\n      </slides>`;
  const groups = service.items
    .map((item) => {
      // OpenSong attrs: loop/seconds only for looping groups; print/
      // presentation/transition/path only when the item actually sets them.
      const attrs = (type: string, name: string, extra = "") => {
        // OpenSong @seconds (auto-advance) and @loop (group wrap) are
        // independent attrs — config wins, loopSeconds is the legacy field.
        const seconds =
          typeof item.config["seconds"] === "number"
            ? (item.config["seconds"] as number)
            : item.loopSeconds;
        const loop =
          item.config["loop"] === true || item.config["loop"] === "true" || item.loopSeconds > 0;
        return (
          `    <slide_group type="${type}" name="${escapeXml(name)}"` +
          (seconds > 0 ? ` seconds="${seconds}"` : "") +
          (loop ? ` loop="true"` : "") +
        (typeof item.config["print"] === "string" ? ` print="${escapeXml(item.config["print"] as string)}"` : "") +
        (typeof item.config["presentation"] === "string"
          ? ` presentation="${escapeXml(item.config["presentation"] as string)}"`
          : "") +
        (typeof item.config["transition"] === "string"
          ? ` transition="${escapeXml(item.config["transition"] as string)}"`
          : "") +
        extra +
        `>`
        );
      };
      const common =
        (item.title ? `\n      <title>${escapeText(item.title)}</title>` : "") +
        (item.subtitle ? `\n      <subtitle>${escapeText(item.subtitle)}</subtitle>` : "") +
        (item.notes ? `\n      <notes>${escapeText(item.notes)}</notes>` : "");
      if (item.kind === "song") {
        const ref = item.songId === null ? null : songRef(item.songId);
        const name = ref?.name ?? item.title;
        const path = ref?.folder ? ` path="${escapeXml(ref.folder)}"` : "";
        return `${attrs("song", name, path)}\n    </slide_group>`;
      }
      if (item.kind === "scripture") {
        return `${attrs("scripture", item.title)}${common}${slides(item)}\n    </slide_group>`;
      }
      if (item.kind === "style") {
        // OpenSong style-change item: @action new|revert + <style> doc.
        const action = typeof item.config["action"] === "string" ? ` action="${escapeXml(item.config["action"] as string)}"` : "";
        const styleXml =
          typeof item.config["styleXml"] === "string"
            ? `\n      ${item.config["styleXml"]}`
            : styleOverrideXml(item.config["style"] as import("../../domain/styles/types.js").SlideStyleOverride | undefined);
        return `${attrs("style", item.title, action)}${styleXml}\n    </slide_group>`;
      }
      if (item.kind === "media" && item.config["openSongType"] === "image") {
        const name = typeof item.config["imagePath"] === "string" ? item.config["imagePath"] : item.title;
        const resize = typeof item.config["resize"] === "string" ? ` resize="${escapeXml(item.config["resize"] as string)}"` : "";
        const keepAspect = typeof item.config["keepAspect"] === "string" ? ` keep_aspect="${escapeXml(item.config["keepAspect"] as string)}"` : "";
        const images = Array.isArray(item.config["images"])
          ? (item.config["images"] as { storageKey?: string; filename?: string; description?: string }[])
          : [];
        const imgSlides =
          images.length === 0
            ? ""
            : `\n      <slides>\n${images
                .map((img) => {
                  const inner =
                    // OpenSong accepts <image> + <filename> together; keep
                    // both when we have them (re-review R4).
                    (img.storageKey !== undefined && imageData !== undefined && imageData(img.storageKey) !== null
                      ? `<image>${imageData(img.storageKey)}</image>`
                      : "") +
                    (img.filename !== undefined
                      ? `<filename>${escapeText(img.filename)}</filename>`
                      : "") +
                    (img.description !== undefined ? `<description>${escapeText(img.description)}</description>` : "");
                  return `        <slide>\n          ${inner}\n        </slide>`;
                })
                .join("\n")}\n      </slides>`;
        const groupDesc =
          typeof item.config["description"] === "string" && item.config["description"] !== ""
            ? `\n      <description>${escapeText(item.config["description"] as string)}</description>`
            : "";
        return `${attrs("image", name, `${resize}${keepAspect}`)}${common}${groupDesc}${imgSlides}\n    </slide_group>`;
      }
      // custom-slides / note / announcement -> OpenSong "custom" group
      return `${attrs("custom", item.title)}${common}${slides(item)}\n    </slide_group>`;
    })
    .join("\n");
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n<set name="${escapeXml(service.name)}">\n` +
    `  <slide_groups>\n${groups}\n  </slide_groups>\n</set>\n`
  );
}

/** Font attrs shared by full styles and overrides (OpenSong SmartML.SetValueF order). */
function fontAttrs(t: import("../../domain/styles/types.js").TextStyleOverride, extra: [string, unknown][] = []): string {
  const a: string[] = [];
  const push = (k: string, v: unknown) => { if (v !== undefined) a.push(`${k}="${escapeXml(String(v))}"`); };
  for (const [k, v] of extra) push(k, v);
  push("font", t.font); push("size", t.size); push("bold", t.bold); push("italic", t.italic);
  push("underline", t.underline); push("color", t.color); push("border", t.border);
  push("border_color", t.borderColor); push("shadow", t.shadow); push("shadow_color", t.shadowColor);
  push("fill", t.fill); push("fill_color", t.fillColor); push("align", t.align); push("valign", t.valign);
  push("enabled", t.enabled); push("auto_scale", t.autoScale);
  push("multilanguage_size", t.multilanguageSize); push("multilanguage_color", t.multilanguageColor);
  return a.join(" ");
}

/** OpenSong <background> attrs for a style element. */
function backgroundAttrs(s: {
  backgroundColor?: string | undefined;
  backgroundKey?: string | null | undefined;
  backgroundFit?: import("../../domain/styles/types.js").SlideStyle["backgroundFit"] | undefined;
  backgroundStripFooter?: number | undefined;
  backgroundPosX?: number | undefined;
  backgroundPosY?: number | undefined;
}): string {
  const fitNum = (f: string | undefined) => (f === "contain" ? 1 : f === "fill" ? 2 : f === "center" ? 3 : 0);
  const a: string[] = [];
  const push = (k: string, v: unknown) => { if (v !== undefined) a.push(`${k}="${escapeXml(String(v))}"`); };
  push("strip_footer", s.backgroundStripFooter);
  push("color", s.backgroundColor);
  push("image_fit", s.backgroundFit === undefined ? undefined : fitNum(s.backgroundFit));
  push("image_pos_left", s.backgroundPosX);
  push("image_pos_top", s.backgroundPosY);
  if (s.backgroundKey != null && !String(s.backgroundKey).startsWith("media/"))
    push("filename", s.backgroundKey);
  return a.join(" ");
}

/** Serialize a <style> override node back to OpenSong XML (style-change items). */
function styleOverrideXml(
  o: import("../../domain/styles/types.js").SlideStyleOverride | undefined,
): string {
  if (o === undefined) return "";
  const font = (t: import("../../domain/styles/types.js").TextStyleOverride | undefined, name: string, extra: [string, unknown][] = []) => {
    if (t === undefined) return "";
    return `\n      <${name} ${fontAttrs(t, extra)}/>`;
  };
  const tabs =
    o.bodyTabs === undefined || o.bodyTabs.length === 0
      ? ""
      : `\n        <tabs>${o.bodyTabs
          .map((t) => `\n          <tab position="${t.position}" align="${t.align}"${t.char !== undefined ? ` char="${escapeXml(t.char)}"` : ""}/>`)
          .join("")}\n        </tabs>`;
  const body =
    o.body === undefined && tabs === ""
      ? ""
      : `\n      <body ${fontAttrs(o.body ?? {}, [["highlight_chorus", o.highlightChorus]])}>${tabs}\n      </body>`;
  const songSub = o.songSubtitle === undefined ? "" : `\n      <song_subtitle>${escapeText(o.songSubtitle.join("|"))}</song_subtitle>`;
  const hasBg =
    o.backgroundColor !== undefined ||
    o.backgroundKey !== undefined ||
    o.backgroundFit !== undefined ||
    o.backgroundStripFooter !== undefined ||
    o.backgroundPosX !== undefined;
  const bg = hasBg ? `\n      <background ${backgroundAttrs(o)}/>` : "";
  return `<style>${font(o.title, "title")}${font(o.subtitle, "subtitle", [["descriptive", o.descriptiveSubtitles]])}${songSub}${body}${bg}\n      </style>`;
}

/**
 * Serialize a full SlideStyle to an OpenSong <style> element — the same shape
 * SlideStyle.ToXML writes (used when a song enables "Override Style": OpenSong
 * clones the current default style into the song).
 */
export function serializeStyleXml(
  s: import("../../domain/styles/types.js").SlideStyle,
): string {
  const font = (t: import("../../domain/styles/types.js").TextStyle, name: string, extra: [string, unknown][] = []) =>
    `  <${name} ${fontAttrs(t, [
      ["enabled", t.enabled],
      ["valign", t.valign],
      ["align", t.align],
      ...extra,
      ["margin-left", t.marginLeft ?? 0],
      ["margin-right", t.marginRight ?? 0],
      ["margin-top", t.marginTop ?? 0],
      ["margin-bottom", t.marginBottom ?? 0],
    ])}`;
  const tabs =
    s.bodyTabs.length === 0
      ? "<tabs/>"
      : `<tabs>${s.bodyTabs
          .map((t) => `\n    <tab position="${t.position}" align="${t.align}"${t.char !== undefined ? ` char="${escapeXml(t.char)}"` : ""}/>`)
          .join("")}\n  </tabs>`;
  return (
    `<style>\n` +
    `${font(s.title, "title", [["include_verse", s.title.includeVerse ?? false]])}/>\n` +
    `${font(s.subtitle, "subtitle", [["descriptive", s.descriptiveSubtitles]])}/>\n` +
    `  <song_subtitle>${escapeText(s.songSubtitle.join("|"))}</song_subtitle>\n` +
    `${font(s.body, "body", [["highlight_chorus", s.highlightChorus], ["auto_scale", s.body.autoScale]])}>\n` +
    `  ${tabs}\n` +
    `  </body>\n` +
    `  <background ${backgroundAttrs(s)}/>\n` +
    `</style>`
  );
}
