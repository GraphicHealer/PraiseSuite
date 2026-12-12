import { useMemo, useRef, useState, type ReactNode } from "react";
import {
  chordSheetHtml,
  classifyPdfPages,
  parseOpenSongLyrics,
  serializeOpenSongLyrics,
  serializeOpenSongSong,
  type PdfSongDraft,
  type SongSection,
} from "@praisesuite/core";
import {
  mdiChevronLeft,
  mdiChevronRight,
  mdiFilePdfBox,
  mdiFileMultipleOutline,
  mdiImport,
  mdiPencil,
  mdiTextSearch,
} from "@mdi/js";
import { api, type ImportReport } from "../api.js";
import { Icon } from "../components/Icon.js";
import { extractPdf, type ExtractedPdf } from "../pdf/extract.js";

const btn =
  "rounded border border-zinc-300 px-3 py-1.5 text-sm hover:bg-zinc-100 dark:border-zinc-700 dark:hover:bg-zinc-800";
const btnPrimary =
  "rounded bg-indigo-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50";
const input =
  "rounded border border-zinc-300 bg-transparent px-2 py-1 text-sm dark:border-zinc-700";

interface PdfJob {
  fileName: string;
  status: "queued" | "extracting" | "ready" | "error";
  progress: string;
  extraction?: ExtractedPdf;
  drafts: PdfSongDraft[];
  error?: string;
}

/** User edits for one detected song — starts as the classifier's output. */
interface DraftEdit {
  title: string;
  author: string;
  lyrics: string;
}

/** XML text-content escaping (OpenSong writes '"' literal in elements). */
function escXml(t: string): string {
  return t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Serialize the draft's Song, splicing in the user's edited lyrics/title. */
function songXml(draft: PdfSongDraft, edit: DraftEdit): string {
  return serializeOpenSongSong(draft.song)
    .replace(/<title>[\s\S]*?<\/title>/, `<title>${escXml(edit.title)}</title>`)
    .replace(/<author>[\s\S]*?<\/author>/, `<author>${escXml(edit.author)}</author>`)
    .replace(/<lyrics>[\s\S]*?<\/lyrics>/, `<lyrics>${escXml(edit.lyrics)}</lyrics>`);
}

export function PdfImportPage(): ReactNode {
  const [jobs, setJobs] = useState<PdfJob[]>([]);
  const [sel, setSel] = useState<{ job: number; draft: number } | null>(null);
  const [edits, setEdits] = useState<Record<string, DraftEdit>>({});
  const [pageIx, setPageIx] = useState(0);
  const [showRender, setShowRender] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [report, setReport] = useState<ImportReport | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const processing = useRef(false);

  const process = async (files: File[]) => {
    if (files.length === 0) return;
    setReport(null);
    const start = jobs.length;
    const next = [...jobs];
    for (const f of files)
      next.push({ fileName: f.name, status: "queued", progress: "queued", drafts: [] });
    setJobs(next);
    if (processing.current) return;
    processing.current = true;
    try {
      for (let i = start; i < start + files.length; i++) {
        const f = files[i - start]!;
        const update = (patch: Partial<PdfJob>) =>
          setJobs((prev) => prev.map((j, k) => (k === i ? { ...j, ...patch } : j)));
        update({ status: "extracting", progress: "opening" });
        try {
          const extraction = await extractPdf(await f.arrayBuffer(), (m) =>
            update({ progress: m }),
          );
          update({ progress: "interpreting" });
          const drafts = classifyPdfPages(extraction.pages, f.name.replace(/\.pdf$/i, ""));
          update({ status: "ready", progress: "", extraction, drafts });
          setSel((cur) => cur ?? { job: i, draft: 0 });
        } catch (e) {
          update({ status: "error", error: (e as Error).message, progress: "" });
        }
      }
    } finally {
      processing.current = false;
    }
  };

  const pick = (list: FileList | null) => {
    if (list === null) return;
    void process(Array.from(list).filter((f) => /\.pdf$/i.test(f.name)));
    if (inputRef.current !== null) inputRef.current.value = "";
  };

  const job = sel !== null ? jobs[sel.job] : undefined;
  const draft = job?.drafts[sel?.draft ?? 0];
  const selKey = sel !== null ? `${sel.job}.${sel.draft}` : "";

  /** Current edit buffer — lazily seeded from the classifier output. */
  const edit = useMemo<DraftEdit>(() => {
    if (draft === undefined)
      return { title: "", author: "", lyrics: "" };
    return (
      edits[selKey] ?? {
        title: draft.title,
        author: draft.authors.join("; "),
        lyrics: serializeOpenSongLyrics(draft.song),
      }
    );
  }, [draft, edits, selKey]);

  const patchEdit = (patch: Partial<DraftEdit>) => {
    if (draft === undefined) return;
    setEdits((prev) => ({ ...prev, [selKey]: { ...edit, ...patch } }));
  };

  const edited = (key: string) => edits[key] !== undefined;

  // Flatten every detected song across the batch for Prev/Next navigation.
  const readyDrafts = jobs.flatMap((j, ji) => j.drafts.map((d, di) => ({ ji, di, d, j })));
  const flatIx = readyDrafts.findIndex((x) => x.ji === sel?.job && x.di === sel?.draft);
  const goFlat = (ix: number) => {
    const t = readyDrafts[ix];
    if (t !== undefined) {
      setSel({ job: t.ji, draft: t.di });
      setPageIx(0);
    }
  };

  // Live render of the EDITED lyrics — re-parse then draw the print sheet.
  const sheet = useMemo(() => {
    if (draft === undefined || !showRender) return "";
    const parsed = parseOpenSongLyrics(edit.lyrics);
    const sections: SongSection[] = parsed.sections.map((s, i) => ({
      ...s,
      id: `edit-${i}` as SongSection["id"],
    }));
    return chordSheetHtml(
      { ...draft.song, title: edit.title, authors: edit.author.split(";").map((a) => a.trim()).filter((a) => a !== ""), sections },
      {},
    );
  }, [draft, edit, showRender]);

  const doImport = async () => {
    setBusy(true);
    setReport(null);
    setError("");
    try {
      const files = readyDrafts.map(({ d, j, ji, di }) => {
        const e = edits[`${ji}.${di}`] ?? {
          title: d.title,
          author: d.authors.join("; "),
          lyrics: serializeOpenSongLyrics(d.song),
        };
        return {
          path:
            j.drafts.length > 1
              ? `${j.fileName.replace(/\.pdf$/i, "")} - ${e.title}`
              : j.fileName.replace(/\.pdf$/i, ""),
          text: songXml(d, e),
        };
      });
      setReport(await api.importRun(files, "skip"));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const images = job?.extraction?.pageImages ?? [];
  const pageImg = images[Math.min(pageIx, images.length - 1)];

  return (
    <div className="flex h-full flex-col p-4">
      <div className="mb-3 flex items-center gap-3">
        <h1 className="text-lg font-semibold">PDF Import</h1>
        <label className={btn}>
          <Icon path={mdiFileMultipleOutline} /> Add PDFs…
          <input
            ref={inputRef}
            type="file"
            multiple
            accept=".pdf,application/pdf"
            className="hidden"
            onChange={(e) => pick(e.target.files)}
          />
        </label>
        {readyDrafts.length > 0 && (
          <button disabled={busy} className={btnPrimary} onClick={() => void doImport()}>
            <Icon path={mdiImport} /> Import {readyDrafts.length} song(s)
          </button>
        )}
        {draft !== undefined && (
          <div className="ml-auto flex items-center gap-2">
            <label className="flex items-center gap-1.5 text-sm">
              <input
                type="checkbox"
                checked={showRender}
                onChange={(e) => setShowRender(e.target.checked)}
              />
              Preview
            </label>
            <button className={btn} disabled={flatIx <= 0} onClick={() => goFlat(flatIx - 1)}>
              <Icon path={mdiChevronLeft} /> Prev
            </button>
            <span className="text-sm text-zinc-500">
              {flatIx + 1} / {readyDrafts.length}
            </span>
            <button
              className={btn}
              disabled={flatIx < 0 || flatIx >= readyDrafts.length - 1}
              onClick={() => goFlat(flatIx + 1)}
            >
              Next <Icon path={mdiChevronRight} />
            </button>
          </div>
        )}
      </div>
      {error !== "" && <p className="mb-3 text-sm text-red-600">{error}</p>}
      {report !== null && (
        <div className="mb-3 rounded border border-emerald-300 bg-emerald-50 p-3 text-sm dark:border-emerald-900 dark:bg-emerald-950">
          Imported {report.importedSongs} song(s); {report.skippedFiles} skipped,{" "}
          {report.failed.length} failed.
        </div>
      )}

      <div className="flex min-h-0 flex-1 gap-4">
        {/* File + detected-song list */}
        <div className="w-64 shrink-0 overflow-auto">
          {jobs.length === 0 && (
            <div className="rounded border border-dashed border-zinc-300 p-6 text-center text-sm text-zinc-500 dark:border-zinc-700">
              <Icon path={mdiFilePdfBox} />
              <p className="mt-2">
                Drop one or more chord-sheet PDFs here. OpenSong prints and SongSelect charts are
                read from the text layer; scanned pages go through OCR.
              </p>
            </div>
          )}
          {jobs.map((j, ji) => (
            <div key={ji} className="mb-2 rounded border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-zinc-900">
              <div className="flex items-center gap-1.5 text-sm font-medium">
                <Icon path={mdiFilePdfBox} /> {j.fileName}
              </div>
              {j.status === "extracting" && (
                <div className="mt-1 text-xs text-zinc-500">
                  <Icon path={mdiTextSearch} /> {j.progress}
                </div>
              )}
              {j.status === "error" && (
                <div className="mt-1 text-xs text-red-600">{j.error}</div>
              )}
              {j.status === "ready" && (
                <ul className="mt-2 space-y-1">
                  {j.drafts.length === 0 && (
                    <li className="text-xs text-amber-600">no songs detected</li>
                  )}
                  {j.drafts.map((d, di) => {
                    const key = `${ji}.${di}`;
                    return (
                      <li key={di}>
                        <button
                          onClick={() => {
                            setSel({ job: ji, draft: di });
                            setPageIx(0);
                          }}
                          className={`w-full rounded px-2 py-1 text-left text-sm ${
                            sel?.job === ji && sel.draft === di
                              ? "bg-indigo-100 text-indigo-800 dark:bg-indigo-950 dark:text-indigo-200"
                              : "hover:bg-zinc-100 dark:hover:bg-zinc-800"
                          }`}
                        >
                          {edits[key]?.title ?? d.title}
                          <span className="ml-1 text-xs text-zinc-400">
                            {d.pages.length > 0 && `p${d.pages.join(",")}`}
                            {d.song.sections.length > 0 && ` · ${d.song.sections.length} sections`}
                          </span>
                          {edited(key) && (
                            <span className="ml-1 text-xs text-indigo-500">
                              <Icon path={mdiPencil} />
                            </span>
                          )}
                          {d.warnings.length > 0 && (
                            <span className="ml-1 text-xs text-amber-600">({d.warnings.join("; ")})</span>
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          ))}
        </div>

        {/* Editor + source page */}
        <div className="min-w-0 flex-1 overflow-auto">
          {draft === undefined && jobs.length > 0 && (
            <div className="p-6 text-center text-sm text-zinc-500">
              Pick a detected song to review and fix before importing.
            </div>
          )}
          {draft !== undefined && (
            <div className="flex h-full flex-col">
              <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1">
                <input
                  className={`${input} min-w-40 font-medium`}
                  value={edit.title}
                  onChange={(e) => patchEdit({ title: e.target.value })}
                  placeholder="title"
                />
                <input
                  className={`${input} min-w-40`}
                  value={edit.author}
                  onChange={(e) => patchEdit({ author: e.target.value })}
                  placeholder="author(s)"
                />
                {draft.defaultKey !== null && <span className="text-sm text-zinc-500">key {draft.defaultKey}</span>}
                {draft.capo !== null && <span className="text-sm text-zinc-500">capo {draft.capo}</span>}
                {draft.ccliNumber !== null && <span className="text-sm text-zinc-500">CCLI {draft.ccliNumber}</span>}
                {job?.extraction?.usedOcr === true && (
                  <span className="rounded bg-amber-100 px-1.5 text-xs text-amber-800 dark:bg-amber-900 dark:text-amber-200">
                    OCR
                  </span>
                )}
              </div>

              <div className="flex min-h-0 flex-1 gap-3">
                {/* Original page */}
                <div className="flex min-w-0 flex-1 flex-col">
                  <div className="mb-1 flex items-center gap-2 text-xs text-zinc-500">
                    Original
                    {images.length > 1 && (
                      <select
                        className="rounded border border-zinc-300 bg-transparent px-1 dark:border-zinc-700"
                        value={pageIx}
                        onChange={(e) => setPageIx(Number(e.target.value))}
                      >
                        {images.map((_, i) => (
                          <option key={i} value={i}>
                            page {i + 1}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                  <div className="min-h-0 flex-1 overflow-auto">
                    {pageImg !== undefined && (
                      <img
                        src={pageImg}
                        alt={`source page ${pageIx + 1}`}
                        className="w-full rounded border border-zinc-200 dark:border-zinc-800"
                      />
                    )}
                  </div>
                </div>

                {/* Lyrics editor ↔ rendered sheet (toggled) */}
                {!showRender && (
                  <div className="flex min-w-0 flex-1 flex-col">
                    <div className="mb-1 text-xs text-zinc-500">
                      Lyrics — edit in OpenSong notation ([V1] sections, . chord rows)
                    </div>
                    <textarea
                      className="min-h-0 flex-1 resize-none overflow-auto rounded border border-zinc-200 bg-white p-3 font-mono text-sm whitespace-pre dark:border-zinc-800 dark:bg-zinc-900"
                      wrap="off"
                      spellCheck={false}
                      value={edit.lyrics}
                      onChange={(e) => patchEdit({ lyrics: e.target.value })}
                    />
                  </div>
                )}
                {showRender && (
                  <div className="flex min-w-0 flex-1 flex-col">
                    <div className="mb-1 text-xs text-zinc-500">Rendered</div>
                    <iframe
                      title="rendered sheet"
                      srcDoc={sheet}
                      sandbox=""
                      className="min-h-0 flex-1 w-full rounded border border-zinc-200 bg-white dark:border-zinc-800"
                    />
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
