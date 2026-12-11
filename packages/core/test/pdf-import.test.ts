import { describe, expect, it } from "vitest";
import { classifyPdfPages, type PdfTextSpan } from "../src/import/pdf/classify.js";

// Spans mimicking a monospace-printed chord sheet (~7 units/char).
function span(text: string, x: number, y: number, size = 10): PdfTextSpan {
  return { text, x, y, width: text.length * 7, height: size, size };
}
function chordRow(chords: [string, number][], y: number): PdfTextSpan[] {
  return chords.map(([t, x]) => ({ text: t, x, y, width: t.length * 7, height: 9, size: 9 }));
}
const M = 60;

describe("classifyPdfPages — section labels", () => {
  it("reads compact single-letter labels V/C/B", () => {
    const [d] = classifyPdfPages([{
      page: 1, width: 612, height: 792,
      spans: [
        span("AMAZING GRACE", M, 40, 16),
        span("John Newton", M, 62),
        span("V1", M, 100),
        ...chordRow([["D", 76], ["G", 140]], 118),
        span("Amazing grace how sweet the sound", M + 14, 132),
        span("C", M, 200),
        ...chordRow([["G", 76], ["C", 124]], 218),
        span("Praise God from whom blessings flow", M + 14, 232),
        span("B", M, 300),
        ...chordRow([["D", 76], ["G", 124]], 318),
        span("Bridge lyric line goes here", M + 14, 332),
      ],
    }], "song.pdf");
    expect(d!.song.sections.map((s) => s.label)).toEqual(["V1", "C", "B"]);
    // The labels must not leak in as chord annotations — the "C" at
    // offset 7 on the chorus line is the real chord row, not the label.
    expect(d!.song.sections.map(
      (s) => s.lines[0]!.chords.map((c) => `${c.chord.display}@${c.offset}`).join(","),
    )).toEqual(["D@0,G@9", "G@0,C@7", "D@0,G@7"]);
  });

  it("splits a label sharing the first chord row", () => {
    const [d] = classifyPdfPages([{
      page: 1, width: 612, height: 792,
      spans: [
        span("AMAZING GRACE", M, 40, 16),
        span("John Newton", M, 62),
        span("Verse 1", M, 118), ...chordRow([["D", 140], ["D7", 180], ["G", 220]], 118),
        span("Amazing grace how sweet the sound", M + 14, 132),
        ...chordRow([["D", 76], ["A", 134]], 150),
        span("I once was lost but now I'm found", M + 14, 164),
      ],
    }], "song.pdf");
    expect(d!.song.sections.map((s) => s.label)).toEqual(["V1"]);
    const first = d!.song.sections[0]!.lines[0]!;
    // "Verse 1" tokens must not become chord annotations.
    expect(first.chords.map((c) => c.chord.display)).toEqual(["D", "D7", "G"]);
  });

  it("moves a leading verse number to the prefix", () => {
    const [d] = classifyPdfPages([{
      page: 1, width: 612, height: 792,
      spans: [
        span("AMAZING GRACE", M, 40, 16),
        span("John Newton", M, 62),
        span("Verse 1", M, 100),
        ...chordRow([["D", 76], ["G", 154]], 118),
        span("1", M, 132), span("Amazing grace how sweet the sound", M + 14, 132),
        ...chordRow([["D", 76], ["A", 134]], 150),
        span("2", M, 164), span("I once was lost but now I'm found", M + 14, 164),
      ],
    }], "song.pdf");
    const [l1, l2] = d!.song.sections[0]!.lines;
    expect(l1!.prefix).toBe("1");
    expect(l1!.text).toBe("Amazing grace how sweet the sound");
    expect(l1!.chords.map((c) => c.chord.display)).toEqual(["D", "G"]);
    expect(l2!.prefix).toBe("2");
  });

  it("splits a compact label merged into the lyric line and keeps its chords", () => {
    const [d] = classifyPdfPages([{
      page: 1, width: 612, height: 792,
      spans: [
        span("MY SONG", M, 40, 16),
        span("John Doe", M, 62),
        span("Verse 1", M, 100),
        span("A lyric line that goes on", M + 14, 132),
        // Chord row above, "C" label merged into the lyric line itself.
        ...chordRow([["G", 76], ["C", 124]], 218),
        span("C", M, 232), span("Praise God from whom blessings flow", M + 14, 232),
      ],
    }], "song.pdf");
    expect(d!.song.sections.map((s) => s.label)).toEqual(["V1", "C"]);
    const chorus = d!.song.sections[1]!;
    const first = chorus.lines[0]!;
    // The label must not sit in the text — and the pending chord row
    // must still anchor to this lyric, measured from the lyric's x0.
    expect(first.text).toBe("Praise God from whom blessings flow");
    expect(first.chords.map((c) => `${c.chord.display}@${c.offset}`)).toEqual(["G@0", "C@7"]);
  });

  it("keeps a chord row starting with a chord letter", () => {
    const [d] = classifyPdfPages([{
      page: 1, width: 612, height: 792,
      spans: [
        span("MY SONG", M, 40, 16),
        span("John Doe", M, 62),
        span("Verse 1", M, 100),
        ...chordRow([["C", 76], ["G", 124], ["D", 170]], 118),
        span("A lyric line that goes on", M + 14, 132),
      ],
    }], "song.pdf");
    const first = d!.song.sections[0]!.lines[0]!;
    expect(first.chords.map((c) => c.chord.display)).toEqual(["C", "G", "D"]);
  });
});

describe("classifyPdfPages — footer block", () => {
  it("consumes copyright boilerplate instead of appending lyrics", () => {
    const [d] = classifyPdfPages([{
      page: 1, width: 612, height: 792,
      spans: [
        span("AMAZING GRACE", M, 40, 16),
        span("John Newton", M, 62),
        span("Verse 1", M, 100),
        span("Amazing grace how sweet the sound", M + 14, 132),
        // A typical printed-sheet footer block.
        span("Words and Music by John Newton", M, 720, 8),
        span("© 1982 Jubilate Hymns Limited", M, 734, 8),
        span("All rights reserved. Used by permission.", M, 748, 8),
        span("CCLI Song # 1037882", M, 762, 8),
        span("For use solely with the SongSelect Terms of Use.", M, 776, 8),
      ],
    }], "song.pdf");
    const sec = d!.song.sections[0]!;
    expect(sec.lines.map((l) => l.text)).toEqual(["Amazing grace how sweet the sound"]);
    expect(d!.song.authors).toEqual(["John Newton"]);
    expect(d!.song.copyright).toBe("1982 Jubilate Hymns Limited");
    expect(d!.song.ccliNumber).toBe("1037882");
  });
});
