// Step 3: PDF -> text spans (pdfjs) -> classifyPdfPages -> serialize -> diff vs source lyrics
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { classifyPdfPages, serializeOpenSongLyrics, parseOpenSongSong } from "../src/index.ts";

const require = createRequire("C:/Users/Garrett/Documents/PraiseSuite/apps/web/package.json");
const pdfjs = await import(
  pathToFileURL(require.resolve("pdfjs-dist/legacy/build/pdf.mjs")).href
);

const [pdfPath, origPath] = process.argv.slice(2);
const data = new Uint8Array(readFileSync(pdfPath));
const doc = await pdfjs.getDocument({ data, useSystemFonts: true }).promise;

const pages = [];
for (let p = 1; p <= doc.numPages; p++) {
  const page = await doc.getPage(p);
  const vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  const spans = [];
  for (const item of tc.items) {
    if (!("str" in item) || item.str === "") continue;
    const it = item;
    const h = Math.hypot(it.transform[2], it.transform[3]);
    const w = it.width > 0 ? it.width : Math.hypot(it.transform[0], it.transform[1]);
    spans.push({
      text: it.str,
      x: it.transform[4],
      y: vp.height - it.transform[5] - h, // top-origin
      width: w,
      height: h,
      fontSize: h,
      fontName: it.fontName ?? "",
      hasEOL: Boolean(it.hasEOL),
    });
  }
  pages.push({ page: p, width: vp.width, height: vp.height, spans });
}
await doc.cleanup();

const drafts = classifyPdfPages(pages, pdfPath.replace(/.*[\\/]|[.]pdf$/gi, ""));
console.log(`=== ${drafts.length} song(s) detected ===`);
let fail = 0;
const orig = parseOpenSongSong(readFileSync(origPath, "utf8")).song;
const origLyrics = serializeOpenSongLyrics(orig);
for (const d of drafts) {
  console.log(`\n--- "${d.title}" (pages ${d.pages.join(",")}) ---`);
  if (d.warnings.length > 0) console.log(`warnings: ${d.warnings.join("; ")}`);
  const lyrics = serializeOpenSongLyrics(d.song);
  console.log(lyrics);
  if (origLyrics.trim() === lyrics.trim()) {
    console.log(">>> LYRICS MATCH (whitespace-normalized)");
  } else {
    console.log(">>> LYRICS DIFFER");
    fail++;
  }
}
writeFileSync("/tmp/pdf-roundtrip-out.txt", drafts.map((d) => `=== ${d.title}\n${serializeOpenSongLyrics(d.song)}`).join("\n"));
process.exit(fail === 0 ? 0 : 1);
