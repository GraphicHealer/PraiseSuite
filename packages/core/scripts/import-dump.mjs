import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { classifyPdfPages, serializeOpenSongLyrics } from "../src/index.ts";
const require = createRequire("C:/Users/Garrett/Documents/PraiseSuite/apps/web/package.json");
const pdfjs = await import(pathToFileURL(require.resolve("pdfjs-dist/legacy/build/pdf.mjs")).href);
const data = new Uint8Array(readFileSync(process.argv[2]));
const doc = await pdfjs.getDocument({ data, useSystemFonts: true }).promise;
const pages = [];
for (let p = 1; p <= doc.numPages; p++) {
  const page = await doc.getPage(p);
  const vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  const spans = [];
  for (const item of tc.items) {
    if (!("str" in item) || item.str === "") continue;
    const h = Math.hypot(item.transform[2], item.transform[3]);
    const w = item.width > 0 ? item.width : Math.hypot(item.transform[0], item.transform[1]);
    spans.push({ text: item.str, x: item.transform[4], y: vp.height - item.transform[5] - h,
      width: w, height: h, fontSize: h, fontName: item.fontName ?? "", hasEOL: Boolean(item.hasEOL) });
  }
  pages.push({ page: p, width: vp.width, height: vp.height, spans });
}
const drafts = classifyPdfPages(pages, process.argv[2].replace(/.*[/\\]|[.]pdf$/gi, ""));
for (const d of drafts) {
  console.log(`=== "${d.title}" (pages ${d.pages.join(",")}) ===`);
  if (d.warnings.length) console.log(`warnings: ${d.warnings.join("; ")}`);
  console.log(serializeOpenSongLyrics(d.song));
}
