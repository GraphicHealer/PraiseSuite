import { useEffect, useState, type ReactNode } from "react";
import type { Service } from "@praisesuite/core";
import { mdiCogOutline, mdiFilePdfBox, mdiLogout, mdiMusicBoxMultipleOutline, mdiWeatherNight, mdiWhiteBalanceSunny } from "@mdi/js";
import { api, ApiError } from "./api.js";
import { Icon } from "./components/Icon.js";
import { MainPage } from "./pages/MainPage.js";
import { DialogProvider } from "./components/Dialog.js";
import { PresentPage } from "./pages/PresentPage.js";
import { SettingsPage } from "./pages/SettingsPage.js";
import { PdfImportPage } from "./pages/PdfImportPage.js";
import { PrintWindow } from "./PrintPreview.js";
import { PresentModeMenu, type ModeChoice } from "./components/PresentModeMenu.js";

type Page = "main" | "import" | "pdfimport" | "present" | "settings";

// Import lives inside Settings now (OpenSong's settings-window model).
// PDF import is a separate tool — scanned/OCR conversion, not OpenSong files.
const NAV: { id: Page; label: string; icon: string }[] = [
  { id: "pdfimport", label: "PDF Import", icon: mdiFilePdfBox },
  { id: "settings", label: "Settings", icon: mdiCogOutline },
];

interface PsBridge {
  setDisplayMode?: (mode: string) => Promise<string>;
  present?: (mode: string, serviceId: string | null, itemId: string | null) => Promise<string>;
  presentExit?: () => Promise<void>;
  /** File-association/protocol launch buffered before this window mounted. */
  pendingOpen?: () => Promise<OpenTarget | null>;
  /** Live OS launches (second-instance) after startup. */
  onOpen?: (cb: (target: OpenTarget) => void) => void;
}

/** OS open-target delivered via the desktop preload bridge. */
export type OpenTarget =
  | { type: "file"; name: string; text: string }
  | { type: "url"; url: string };

function LoginGate({ onDone }: { onDone: () => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const attempt = async (fn: () => Promise<unknown>) => {
    try {
      setError("");
      await fn();
      onDone();
    } catch (e) {
      setError(e instanceof ApiError ? `${e.message}` : "Connection failed — is the server running?");
    }
  };
  return (
    <div className="mx-auto mt-24 max-w-sm rounded-lg border border-zinc-200 bg-white p-6 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
      <h1 className="mb-1 text-xl font-semibold">PraiseSuite</h1>
      <p className="mb-4 text-sm text-zinc-500">Sign in, or set the admin password on first run.</p>
      <input
        type="password"
        autoFocus
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && void attempt(() => api.login(password))}
        placeholder="Password"
        className="mb-3 w-full rounded border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-800"
      />
      {error && <p className="mb-3 text-sm text-red-600">{error}</p>}
      <div className="flex gap-2">
        <button
          onClick={() => void attempt(() => api.login(password))}
          className="flex-1 rounded bg-indigo-600 px-3 py-2 text-sm font-medium text-white hover:bg-indigo-500"
        >
          Sign in
        </button>
        <button
          onClick={() => void attempt(() => api.setup(password))}
          className="flex-1 rounded border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700"
        >
          First-run setup
        </button>
      </div>
    </div>
  );
}

export function App(): ReactNode {
  const [authed, setAuthed] = useState(api.isAuthed);
  const [authRequired, setAuthRequired] = useState(true);
  const [page, setPage] = useState<Page>("main");
  // OpenSong drops back to the mode you came from when presentation ends —
  // persisted so a restart lands there too.
  const [mainTab, setMainTabState] = useState<"songs" | "sets">(
    () => (localStorage.getItem("ps.mainTab") === "sets" ? "sets" : "songs"),
  );
  const setMainTab = (t: "songs" | "sets") => {
    localStorage.setItem("ps.mainTab", t);
    setMainTabState(t);
  };
  // Popup print window: opened via openPrintPreview (?print=<url>) — standalone UI, no nav chrome.
  const [printParams] = useState(() => {
    const p = new URLSearchParams(window.location.search);
    return p.get("print") !== null ? p : null;
  });
  /** Presenter-window mode: this window IS the presentation helper
   *  (?present=1&service=<id>&item=<id>) — no nav chrome, exit restores
   *  the control window via ps:present-exit. */
  const [presentParams] = useState(() => {
    const p = new URLSearchParams(window.location.search);
    return p.get("present") === "1" ? { service: p.get("service"), item: p.get("item") } : null;
  });
  const [presentReq, setPresentReq] = useState<{ service: Service | null; itemId: string | undefined } | null>(null);
  /** Pending present launch waiting on the mode-picker popup. */
  const [presentPicker, setPresentPicker] = useState<{ service: Service | null; itemId: string | undefined } | null>(null);
  const [dark, setDark] = useState(() => window.matchMedia("(prefers-color-scheme: dark)").matches);

  // Local mode (LAN off) needs no login — the server trusts localhost.
  useEffect(() => {
    fetch("/api/v1/health")
      .then((r) => r.json())
      .then((h: { authRequired?: boolean }) => {
        setAuthRequired(h.authRequired !== false);
        if (h.authRequired === false) setAuthed(true);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
  }, [dark]);

  // OS launches: double-clicked song/set files stage into the import flow;
  // praisesuite:// URLs currently just focus the app (no deep routes yet).
  const [importSeed, setImportSeed] = useState<{ name: string; text: string } | null>(null);
  useEffect(() => {
    const ps = (window as unknown as { ps?: PsBridge }).ps;
    const handle = (t: OpenTarget) => {
      if (t.type === "file") {
        setImportSeed({ name: t.name, text: t.text });
        setPage("import");
      }
    };
    void ps?.pendingOpen?.().then((t) => t && handle(t));
    ps?.onOpen?.(handle);
  }, []);

  // Presenter window: resolve the ?service=<id> into a start request.
  useEffect(() => {
    if (presentParams?.service) {
      api.service(presentParams.service)
        .then((svc) => setPresentReq({ service: svc, itemId: presentParams.item ?? undefined }))
        .catch(() => {});
    }
  }, [presentParams]);

  if (!authed) {
    return (
      <div className="min-h-screen bg-zinc-50 text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100">
        <LoginGate onDone={() => setAuthed(true)} />
      </div>
    );
  }

  if (printParams !== null) {
    return <PrintWindow params={printParams} />;
  }

  const ps = () => (window as unknown as { ps?: PsBridge }).ps;

  const launchPresent = (service: Service | null, itemId?: string) => {
    setPresentReq({ service, itemId });
    setPage("present");
  };

  /** Every Present action asks which output mode first. On desktop the
   *  choice applies to the output window via IPC; in a browser it no-ops
   *  but the popup still documents the available outputs. */
  const present = (service: Service | null, itemId?: string) => {
    setPresentPicker({ service, itemId });
  };

  const pickMode = async (choice: ModeChoice) => {
    const pending = presentPicker;
    setPresentPicker(null);
    if (!pending) return;
    if (choice.plugin) {
      await api.pluginCommand(choice.plugin.pluginId, choice.plugin.command, { mode: choice.mode }).catch(() => {});
    }
    // Desktop: a new presenter window opens and this window closes
    // (OpenSong minimizes MainWindow and opens the presentation windows).
    if (ps()?.present) {
      void ps()?.present?.(choice.mode, pending.service?.id ?? null, pending.itemId ?? null);
      return;
    }
    await ps()?.setDisplayMode?.(choice.mode).catch(() => {});
    launchPresent(pending.service, pending.itemId);
  };

  /** End of a presentation inside the presenter window — restore control. */
  const exitPresentation = () => {
    if (ps()?.presentExit) void ps()?.presentExit?.();
    else setPage("main");
  };

  // Presenter window: the presentation helper fills the whole window —
  // no app chrome, exit restores the control window (OpenSong model).
  if (presentParams !== null) {
    return (
      <div className="h-screen bg-zinc-50 text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100">
        <DialogProvider>
          <PresentPage
            key={presentReq?.service ? `${presentReq.service.id}:${presentReq.itemId ?? ""}` : "pick"}
            startService={presentReq?.service ?? null}
            startItemId={presentReq?.itemId ?? null}
            onExit={exitPresentation}
          />
        </DialogProvider>
      </div>
    );
  }

  return (
    <div className="flex h-screen flex-col bg-zinc-50 text-zinc-900 dark:bg-zinc-950 dark:text-zinc-100">
      <header className="flex items-center gap-4 border-b border-zinc-200 bg-white px-4 py-2 dark:border-zinc-800 dark:bg-zinc-900">
        <span className="font-semibold tracking-tight">PraiseSuite</span>
        <button
          onClick={() => setPage("main")}
          className={`rounded px-3 py-1 text-sm font-medium ${
            page === "main"
              ? "bg-indigo-100 text-indigo-800 dark:bg-indigo-950 dark:text-indigo-200"
              : "hover:bg-zinc-100 dark:hover:bg-zinc-800"
          }`}
        >
          <Icon path={mdiMusicBoxMultipleOutline} /> Editor
        </button>
        <nav className="flex gap-1">
          {NAV.map((n) => (
            <button
              key={n.id}
              onClick={() => setPage(n.id)}
              className={`rounded px-3 py-1 text-sm ${
                page === n.id
                  ? "bg-indigo-100 text-indigo-800 dark:bg-indigo-950 dark:text-indigo-200"
                  : "hover:bg-zinc-100 dark:hover:bg-zinc-800"
              }`}
            >
              <Icon path={n.icon} /> {n.label}
            </button>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-2">
          <button onClick={() => setDark((d) => !d)} className="rounded px-2 py-1 text-sm hover:bg-zinc-100 dark:hover:bg-zinc-800" title={dark ? "Switch to light mode" : "Switch to dark mode"}>
            <Icon path={dark ? mdiWhiteBalanceSunny : mdiWeatherNight} />
          </button>
          {authRequired && (
            <button
              onClick={() => {
                api.logout();
                setAuthed(false);
              }}
              className="rounded px-2 py-1 text-sm hover:bg-zinc-100 dark:hover:bg-zinc-800"
              title="Sign out"
            >
              <Icon path={mdiLogout} />
            </button>
          )}
        </div>
      </header>
      <main className="min-h-0 flex-1 overflow-auto">
        <DialogProvider>
          {page === "main" && (
            <MainPage
              mode={mainTab}
              onModeChange={setMainTab}
              onPresentService={present}
              onImport={() => setPage("import")}
            />
          )}
          {page === "pdfimport" && <PdfImportPage />}
          {(page === "import" || page === "settings") && (
            <SettingsPage
              initialSection={page === "import" ? "import" : "styles"}
              importSeed={page === "import" ? importSeed : null}
            />
          )}
          {page === "present" && (
            <PresentPage
              key={presentReq?.service ? `${presentReq.service.id}:${presentReq.itemId ?? ""}` : "pick"}
              startService={presentReq?.service ?? null}
              startItemId={presentReq?.itemId ?? null}
              onExit={() => setPage("main")}
            />
          )}
          {presentPicker !== null && (
            <PresentModeMenu onPick={(c) => void pickMode(c)} onCancel={() => setPresentPicker(null)} />
          )}
        </DialogProvider>
      </main>
    </div>
  );
}
