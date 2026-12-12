import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import type { PdfPageText, PdfTextSpan } from "@praisesuite/core";
import pdfWorkerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import { createWorker } from "tesseract.js";

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export interface ExtractedPdf {
  pages: PdfPageText[];
  /** Rendered page images (data URLs) for the compare view. */
  pageImages: string[];
  /** True when any page needed OCR (no embedded text layer). */
  usedOcr: boolean;
  warnings: string[];
}

export type ExtractProgress = (msg: string) => void;

/** Pixels-per-PDF-unit scale used for OCR renders and compare thumbnails. */
const RENDER_SCALE = 4;

/** Extracted spans below this count mean the page is (probably) a scan. */
const TEXT_LAYER_MIN_SPANS = 5;

async function textLayerSpans(page: pdfjsLib.PDFPageProxy, height: number): Promise<PdfTextSpan[]> {
  const content = await page.getTextContent();
  const spans: PdfTextSpan[] = [];
  for (const item of content.items) {
    if (!("str" in item) || item.str === "") continue;
    const tx = item.transform;
    const x = tx[4]!;
    // PDF y grows upward from the bottom; normalize to top-down.
    const size = Math.hypot(tx[2]!, tx[3]!);
    const y = height - tx[5]! - (item.height > 0 ? item.height : size);
    spans.push({
      text: item.str,
      x,
      y,
      width: item.width,
      height: item.height > 0 ? item.height : size,
      size,
    });
  }
  return spans;
}

async function renderPage(
  page: pdfjsLib.PDFPageProxy,
): Promise<{ canvas: HTMLCanvasElement; dataUrl: string }> {
  const viewport = page.getViewport({ scale: RENDER_SCALE });
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(viewport.width);
  canvas.height = Math.ceil(viewport.height);
  const ctx = canvas.getContext("2d")!;
  await page.render({ canvas, canvasContext: ctx, viewport }).promise;
  return { canvas, dataUrl: canvas.toDataURL("image/png") };
}

interface OcrWord {
  text: string;
  bbox: { x0: number; y0: number; x1: number; y1: number };
  confidence?: number | undefined;
}

interface OcrResult {
  data: {
    words?: OcrWord[];
    blocks?: { paragraphs?: { lines?: { words?: OcrWord[] }[] }[] }[];
  };
}

/** OCR emits specks as junk words — drop low-confidence reads and
 *  punctuation-only tokens that aren't meaningful on a chart. */
function keepWord(w: OcrWord): boolean {
  if (w.text.trim() === "") return false;
  if ((w.confidence ?? 100) < 25) return false;
  // "|" and "(…)" are meaningful (bars, directionals); stray dots and
  // dashes usually are not.
  if (/^[.,'"`*·…°:;!?-]+$/.test(w.text.trim())) return false;
  return true;
}

/** Flatten the OCR result to words, preserving the engine's own line
 *  segmentation as a key — wavy scan baselines defeat y-clustering. */
function ocrWords(res: OcrResult): { word: OcrWord; lineKey: string }[] {
  const out: { word: OcrWord; lineKey: string }[] = [];
  (res.data.blocks ?? []).forEach((b, bi) =>
    (b.paragraphs ?? []).forEach((p, pi) =>
      (p.lines ?? []).forEach((l, li) =>
        (l.words ?? []).forEach((w) => {
          if (keepWord(w)) out.push({ word: w, lineKey: `${bi}.${pi}.${li}` });
        }),
      ),
    ),
  );
  if (out.length === 0) {
    for (const w of res.data.words ?? []) {
      if (keepWord(w)) out.push({ word: w, lineKey: "" });
    }
  }
  return out;
}

/**
 * Estimate page skew by projection-profile scoring: binarize a downscaled
 * copy, then for each candidate angle sum dark pixels along slanted rows —
 * the angle whose row profile has the sharpest peaks is the text's skew.
 * Returns 0 when no clear angle wins.
 */
function estimateSkew(canvas: HTMLCanvasElement): number {
  const scale = Math.min(1, 700 / canvas.width);
  const w = Math.max(1, Math.round(canvas.width * scale));
  const h = Math.max(1, Math.round(canvas.height * scale));
  const tmp = document.createElement("canvas");
  tmp.width = w;
  tmp.height = h;
  const tc = tmp.getContext("2d", { willReadFrequently: true });
  if (tc === null) return 0;
  tc.drawImage(canvas, 0, 0, w, h);
  const img = tc.getImageData(0, 0, w, h).data;
  const dark = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    dark[i] = img[o]! * 3 + img[o + 1]! * 6 + img[o + 2]! < 1400 ? 1 : 0;
  }
  // Skip the outer margins — photocopy edge shadows distort the profile.
  const x0 = Math.floor(w * 0.1);
  const x1 = Math.ceil(w * 0.9);
  let bestAngle = 0;
  let bestScore = -1;
  for (let deg = -6; deg <= 6; deg += 0.25) {
    const tan = Math.tan((deg * Math.PI) / 180);
    const profile = new Float64Array(h);
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = x0; x < x1; x++) {
        if (dark[row + x] === 1) {
          const ry = Math.round(y - x * tan);
          if (ry >= 0 && ry < h) profile[ry]!++;
        }
      }
    }
    let score = 0;
    for (let i = 0; i < h; i++) score += profile[i]! * profile[i]!;
    if (score > bestScore) {
      bestScore = score;
      bestAngle = deg;
    }
  }
  return Math.abs(bestAngle) < 0.3 ? 0 : bestAngle;
}

function rotateCanvas(src: HTMLCanvasElement, deg: number): HTMLCanvasElement {
  const out = document.createElement("canvas");
  out.width = src.width;
  out.height = src.height;
  const c = out.getContext("2d")!;
  c.fillStyle = "#ffffff";
  c.fillRect(0, 0, out.width, out.height);
  c.translate(out.width / 2, out.height / 2);
  c.rotate((-deg * Math.PI) / 180);
  c.drawImage(src, -src.width / 2, -src.height / 2);
  return out;
}

/**
 * Document scans carry photocopy speckle that Tesseract reads as junk
 * words. Binarize and erase dark connected components too small to be
 * glyphs (~dots under minArea px²) — measured +38% word recall and higher
 * confidence on a heavily speckled SongSelect scan.
 */
function despeckle(canvas: HTMLCanvasElement): void {
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (ctx === null) return;
  const w = canvas.width;
  const h = canvas.height;
  const px = ctx.getImageData(0, 0, w, h).data;
  const n = w * h;
  const dark = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    dark[i] = px[o]! * 3 + px[o + 1]! * 6 + px[o + 2]! < 1400 ? 1 : 0;
  }
  const minArea = Math.min(14, Math.max(5, Math.round(n / 1.5e6)));
  const seen = new Uint8Array(n);
  const stack = new Int32Array(n);
  const comp: number[] = [];
  let dirty = false;
  for (let i = 0; i < n; i++) {
    if (dark[i] !== 1 || seen[i] === 1) continue;
    comp.length = 0;
    let sp = 0;
    stack[sp++] = i;
    seen[i] = 1;
    while (sp > 0) {
      const p = stack[--sp]!;
      comp.push(p);
      const px0 = p % w;
      const py = (p / w) | 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = px0 + dx;
          const ny = py + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const ni = ny * w + nx;
          if (dark[ni] === 1 && seen[ni] !== 1) {
            seen[ni] = 1;
            stack[sp++] = ni;
          }
        }
      }
    }
    if (comp.length < minArea) {
      dirty = true;
      for (const p of comp) {
        const o = p * 4;
        px[o] = px[o + 1] = px[o + 2] = 255;
        px[o + 3] = 255;
      }
    }
  }
  if (dirty) ctx.putImageData(new ImageData(px, w, h), 0, 0);
}

/**
 * Document-scanner PDFs carry the scanner's own OCR as an invisible text
 * layer (TextRenderingMode 3 — searchable-image PDF). That text is often
 * poor, so these pages are re-OCR'd and the embedded layer is ignored
 * entirely — it is never visible to the reader anyway.
 */
async function hasInvisibleTextLayer(page: pdfjsLib.PDFPageProxy): Promise<boolean> {
  const ops = await page.getOperatorList();
  let invisible = 0;
  let visible = 0;
  for (let i = 0; i < ops.fnArray.length; i++) {
    if (ops.fnArray[i] === pdfjsLib.OPS.setTextRenderingMode) {
      if (ops.argsArray[i][0] === 3) invisible++;
      else visible++;
    }
  }
  return invisible > 0 && invisible >= visible;
}

let ocrWorkerPromise: Promise<import("tesseract.js").Worker> | null = null;
async function ocrWorker(): Promise<import("tesseract.js").Worker> {
  ocrWorkerPromise ??= createWorker("eng", undefined, {
    workerPath: "/ocr/worker.min.js",
    corePath: "/ocr/tesseract-core-simd-lstm.wasm.js",
    langPath: "/ocr",
    gzip: false,
    logger: () => {},
  });
  return ocrWorkerPromise;
}

/**
 * Pull text spans out of a PDF: the embedded text layer when present,
 * a render→Tesseract OCR pass for scanned pages. Every page is also rendered
 * to an image for the compare view.
 */
export async function extractPdf(data: ArrayBuffer, onProgress?: ExtractProgress): Promise<ExtractedPdf> {
  const doc = await pdfjsLib.getDocument({
    data,
    // Asset dirs copied from pdfjs-dist into public/pdfjs/ — wasm is needed
    // to decode JBIG2/JPEG2000 images (document scans), fonts for Type3/Std14.
    wasmUrl: "/pdfjs/wasm/",
    standardFontDataUrl: "/pdfjs/standard_fonts/",
    cMapUrl: "/pdfjs/cmaps/",
    cMapPacked: true,
  }).promise;
  const pages: PdfPageText[] = [];
  const pageImages: string[] = [];
  const warnings: string[] = [];
  let usedOcr = false;

  for (let p = 1; p <= doc.numPages; p++) {
    onProgress?.(`page ${p}/${doc.numPages}: extracting`);
    const page = await doc.getPage(p);
    const viewport = page.getViewport({ scale: 1 });
    const height = viewport.height;
    const embedded = (await textLayerSpans(page, height)).filter(
      (s) => s.x >= -1 && s.x <= viewport.width + 2,
    );
    let spans = embedded;
    let ocrUsed = false;

    const rendered = await renderPage(page);
    pageImages.push(rendered.dataUrl);

    const scannerOcr = embedded.length > 0 && (await hasInvisibleTextLayer(page));
    if (spans.length < TEXT_LAYER_MIN_SPANS || scannerOcr) {
      usedOcr = true;
      onProgress?.(`page ${p}/${doc.numPages}: OCR (${scannerOcr ? "re-reading scan" : "scanned"})`);
      try {
        const skew = estimateSkew(rendered.canvas);
        const ocrInput = skew !== 0 ? rotateCanvas(rendered.canvas, skew) : rendered.canvas;
        if (skew !== 0) onProgress?.(`page ${p}/${doc.numPages}: OCR (deskewed ${skew}°)`);
        despeckle(ocrInput);
        const worker = await ocrWorker();
        // Output formats must be requested explicitly — default is text only,
        // which leaves words/blocks undefined.
        const res = (await worker.recognize(ocrInput, undefined, { text: true, blocks: true })) as OcrResult;
        const ocrSpans = ocrWords(res).map(({ word: w, lineKey }) => ({
          text: w.text,
          x: w.bbox.x0 / RENDER_SCALE,
          y: w.bbox.y0 / RENDER_SCALE,
          width: (w.bbox.x1 - w.bbox.x0) / RENDER_SCALE,
          height: (w.bbox.y1 - w.bbox.y0) / RENDER_SCALE,
          lineKey,
          ...(w.confidence !== undefined ? { confidence: w.confidence } : {}),
        }));
        if (scannerOcr) {
          // The embedded layer is invisible scanner OCR — junk we must not
          // surface. OCR output is the only source, empty or not.
          spans = ocrSpans;
          ocrUsed = true;
          if (ocrSpans.length === 0) warnings.push(`page ${p}: OCR found no text`);
        } else if (ocrSpans.length > 0) {
          spans = ocrSpans;
          ocrUsed = true;
        }
      } catch (e) {
        warnings.push(`page ${p}: OCR failed — ${(e as Error).message}`);
        if (scannerOcr) spans = [];
      }
    }
    pages.push({ page: p, width: viewport.width, height, spans, ...(ocrUsed ? { ocr: true } : {}) });
  }
  return { pages, pageImages, usedOcr, warnings };
}
