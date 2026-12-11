// Step 1: fixture songs -> one combined PraiseSuite chord-sheet HTML.
// Usage: tsx pdf-roundtrip-1.mjs out.html song1 song2 ... [--breaks]
import { readFileSync, writeFileSync } from "node:fs";
import { chordSheetHtml, materializeSong, parseOpenSongSong, uuidv7 } from "../src/index.ts";

const [outPath, ...args] = process.argv.slice(2);
const breaks = args.includes("--breaks");
const files = args.filter((a) => a !== "--breaks");
const ids = { next: () => uuidv7() };

const bodies = files.map((f, i) => {
  const song = materializeSong(parseOpenSongSong(readFileSync(f, "utf8")).song, ids);
  const html = chordSheetHtml(song, {});
  const style = /<style[^>]*>([\s\S]*?)<\/style>/i.exec(html)?.[1] ?? "";
  const body = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(html)?.[1] ?? html;
  const sep = i > 0 && breaks ? `<div style="page-break-before:always"></div>` : "";
  return `${i === 0 ? `<style>${style}</style>` : ""}${sep}${body}`;
});
writeFileSync(outPath, `<!doctype html><html><body>${bodies.join("\n")}</body></html>`);
console.log(`wrote ${outPath} from ${files.length} song(s)`);
