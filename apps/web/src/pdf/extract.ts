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
const RENDER_SCALE = 2;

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
}

interface OcrResult {
  data: {
    words?: OcrWord[];
    blocks?: { paragraphs?: { lines?: { words?: OcrWord[] }[] }[] }[];
  };
}

function ocrWords(res: OcrResult): OcrWord[] {
  if (res.data.words !== undefined && res.data.words.length > 0) return res.data.words;
  const out: OcrWord[] = [];
  for (const b of res.data.blocks ?? [])
    for (const p of b.paragraphs ?? []) for (const l of p.lines ?? []) out.push(...(l.words ?? []));
  return out;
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
  const doc = await pdfjsLib.getDocument({ data }).promise;
  const pages: PdfPageText[] = [];
  const pageImages: string[] = [];
  const warnings: string[] = [];
  let usedOcr = false;

  for (let p = 1; p <= doc.numPages; p++) {
    onProgress?.(`page ${p}/${doc.numPages}: extracting`);
    const page = await doc.getPage(p);
    const viewport = page.getViewport({ scale: 1 });
    const height = viewport.height;
    let spans = (await textLayerSpans(page, height)).filter(
      (s) => s.x >= -1 && s.x <= viewport.width + 2,
    );

    const rendered = await renderPage(page);
    pageImages.push(rendered.dataUrl);

    if (spans.length < TEXT_LAYER_MIN_SPANS) {
      usedOcr = true;
      onProgress?.(`page ${p}/${doc.numPages}: OCR (scanned)`);
      try {
        const worker = await ocrWorker();
        const res = (await worker.recognize(rendered.canvas)) as OcrResult;
        spans = ocrWords(res).map((w) => ({
          text: w.text,
          x: w.bbox.x0 / RENDER_SCALE,
          y: w.bbox.y0 / RENDER_SCALE,
          width: (w.bbox.x1 - w.bbox.x0) / RENDER_SCALE,
          height: (w.bbox.y1 - w.bbox.y0) / RENDER_SCALE,
        }));
      } catch (e) {
        warnings.push(`page ${p}: OCR failed — ${(e as Error).message}`);
      }
    }
    pages.push({ page: p, width: viewport.width, height, spans });
  }
  return { pages, pageImages, usedOcr, warnings };
}
