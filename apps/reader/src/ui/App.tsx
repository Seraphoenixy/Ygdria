import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  FolderTree,
  FileDown,
  FilePlus2,
  FileText,
  FolderOpen,
  RefreshCw,
  Search,
  Settings2,
  SquareArrowOutUpRight,
  X,
} from "lucide-react";
import { prepareDocumentForPrint } from "@ygdria/editor/reading";
import { codeLanguageLabel } from "@ygdria/editor";
import { preloadDiagram, warmFlowchart } from "@ygdria/editor/diagram";
import { Document } from "./Document";
import { documentLanguage } from "./language";
import { Find } from "./Find";
import { FileTree, ReaderInspector, type ReaderPanel } from "./Sidebar";
import { WorkspaceFrame } from "@ygdria/workspace-ui/WorkspaceFrame";
import { QuickBar, QuickButton } from "@ygdria/workspace-ui/QuickBar";
import { DesktopTabs } from "@ygdria/workspace-ui/DesktopTabs";
import { WorkspaceToolbar } from "@ygdria/workspace-ui/WorkspaceToolbar";
import { WindowControls } from "@ygdria/workspace-ui/WindowControls";
import { FocusModeButton } from "@ygdria/workspace-ui/FocusModeButton";
import { INSPECTOR_DRAWER_BREAKPOINT } from "@ygdria/workspace-ui/panelLayout";
import { usePreferences } from "./Settings";
import type { Location } from "../api";
import { basename, initial, key, navigate, createReaderSession } from "@ygdria/client-core/reader";
import { tr, locale } from "./i18n";

const widthKeys = { tree: "sidebarWidth", inspector: "outlineWidth" };
const drawer = () => window.innerWidth <= INSPECTOR_DRAWER_BREAKPOINT;

function fileError(reason: unknown) {
  const message = String(reason);
  if (message.includes("too large")) return tr("readerTooLarge");
  if (message.includes("Expected UTF-8 text")) return tr("readerUnsupported");
  return tr("readerError");
}

function initialNavigation(): typeof initial {
  return import.meta.hot ? (window.history.state?.reader ?? initial) : initial;
}

export function App() {
  const api = window.reader;
  const [navigation, dispatch] = useReducer(navigate, initial, initialNavigation);
  const { tabs, index, history } = navigation;
  // Full page reloads retain the current session's navigation, without persisting file grants.
  useEffect(() => {
    if (import.meta.hot) window.history.replaceState({ reader: navigation }, "");
  }, [navigation]);
  const page = history[index];
  const current = page?.location;
  const id = current ? key(current) : "";
  const [files] = useState(createReaderSession);
  const [loaded, setLoaded] = useState<{ location: Location; source: string }>();
  const [rendered, setRendered] = useState<typeof loaded>();
  const ready = loaded !== undefined && loaded === rendered && loaded.location === current;
  const onReady = useCallback(() => setRendered(loaded), [loaded]);
  const [revision, refresh] = useReducer((n: number) => n + 1, 0);
  const [error, setError] = useState("");
  const [readError, setReadError] = useState("");
  const [sidebar, setSidebar] = useState(true);
  const [find, setFind] = useState(false);
  const [inspectorCollapsed, setInspectorCollapsed] = useState(drawer);
  const [panel, setPanel] = useState<ReaderPanel>("outline");
  const [focus, setFocus] = useState(false);
  const hasFile = !!current?.file;
  const inspectorOpen = !inspectorCollapsed && (hasFile || panel === "readerStyle");
  const toggleTree = useCallback(() => {
    setFocus(false);
    setSidebar((shown) => !shown);
  }, []);
  const toggleFocus = () => setFocus((active) => !active);
  useEffect(() => {
    const resize = () => {
      if (drawer()) setInspectorCollapsed(true);
    };
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  useLayoutEffect(() => {
    document.body.classList.toggle("reading-mode", focus && hasFile);
    return () => document.body.classList.remove("reading-mode");
  }, [focus, hasFile]);
  const [progress, setProgress] = useState(0);
  const view = useRef<HTMLDivElement>(null);
  const restoredPage = useRef(page);
  const { settings, controls, preferences } = usePreferences();
  const source = loaded?.location === current ? loaded?.source : undefined;
  const startAtTop = useMemo(
    () => !!current?.file && !page.anchor && !Number(localStorage.getItem("scroll:" + id)),
    [page, current, id],
  );
  const open = useCallback((location: Location, newTab = false, anchor?: string) => {
    setError("");
    if (!location.file) setSidebar(true);
    dispatch({ open: { location, anchor }, newTab });
  }, []);
  const failed = useCallback((reason?: unknown) => setError(fileError(reason)), []);
  const pick = useCallback(
    (folder = false, newTab = false) => {
      const controller = new AbortController();
      const timer = window.setTimeout(() => {
        void warmFlowchart(controller.signal).catch(() => undefined);
      }, 200);
      void api
        .pick(folder)
        .finally(() => {
          clearTimeout(timer);
          controller.abort();
        })
        .then((result) => {
          if (result) open(result, newTab);
        }, failed);
      void preloadDiagram();
    },
    [open, failed],
  );
  useEffect(
    () => api.listen((result, multiple) => (result ? open(result, multiple) : failed()), refresh),
    [open, failed],
  );
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = settings.theme;
  }, [settings.theme]);
  useEffect(() => {
    document.title = (current?.file ? basename(current.file) + " — " : "") + "Ygdria Reader";
    if (!current?.file) setFocus(false);
    setProgress(0);
    setError("");
    setFind(false);
    api.watch(current?.file ? current : null);
  }, [current]);
  useLayoutEffect(() => {
    setReadError("");
    if (!current?.file) {
      setLoaded(undefined);
      return;
    }
    return files.load(
      current,
      (location) => api.read(location),
      (page) => {
        setError("");
        setLoaded(page);
      },
      (error) => {
        setLoaded(undefined);
        setProgress(0);
        setReadError(fileError(error));
      },
    );
  }, [current, revision, files]);
  const jump = useCallback((anchor: string) => {
    const nodes = view.current?.querySelectorAll<HTMLElement>("[data-heading],[data-anchor]") ?? [];
    const target = Array.from(nodes).find(
      (n) => n.dataset.heading === anchor || n.dataset.anchor === anchor,
    );
    if (!target) {
      setError(tr("readerNoTarget"));
      return;
    }
    setError("");
    for (let node = target.parentElement; node; node = node.parentElement) {
      if (node instanceof HTMLDetailsElement) node.open = true;
    }
    target.scrollIntoView({ block: "start" });
  }, []);
  const follow = useCallback(
    async (link: string, newTab = false) => {
      try {
        const hash = link.indexOf("#");
        const anchor = hash < 0 ? undefined : decodeURIComponent(link.slice(hash + 1));
        if (hash === 0) {
          if (anchor) jump(anchor);
          else view.current?.scrollTo(0, 0);
          return;
        }
        const location = await api.follow(current, link);
        if (location) open(location, newTab, anchor);
      } catch (error) {
        failed(error);
      }
    },
    [current, failed, jump, open],
  );

  useLayoutEffect(() => {
    const node = view.current;
    const article = node?.querySelector("article");
    if (!ready || !node || !article || !current?.file) return;
    const storageKey = "scroll:" + id;
    const anchor = page !== restoredPage.current ? page.anchor : undefined;
    restoredPage.current = page;
    const top = Number(localStorage.getItem(storageKey) ?? 0);
    let lastTop = top;
    let restoring = true;
    let frame = 0;
    const update = () => {
      const max = node.scrollHeight - node.clientHeight;
      setProgress(max > 0 ? Math.min(100, Math.round((node.scrollTop / max) * 100)) : 100);
    };
    const restore = () => {
      if (restoring) {
        if (anchor) jump(anchor);
        else node.scrollTop = top;
      }
      update();
    };
    const stop = () => {
      restoring = false;
    };
    const scroll = () => {
      lastTop = node.scrollTop;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    };
    const observer = new ResizeObserver(restore);
    observer.observe(article);
    restore();
    const timeout = window.setTimeout(stop, 2500);
    node.addEventListener("scroll", scroll);
    window.addEventListener("wheel", stop);
    window.addEventListener("pointerdown", stop);
    window.addEventListener("keydown", stop);
    const save = () => localStorage.setItem(storageKey, String(lastTop));
    window.addEventListener("beforeunload", save);
    return () => {
      save();
      observer.disconnect();
      clearTimeout(timeout);
      cancelAnimationFrame(frame);
      window.removeEventListener("beforeunload", save);
      node.removeEventListener("scroll", scroll);
      window.removeEventListener("wheel", stop);
      window.removeEventListener("pointerdown", stop);
      window.removeEventListener("keydown", stop);
    };
  }, [id, page, current, source, jump, ready]);

  useEffect(() => {
    function keyboard(e: KeyboardEvent) {
      const ctrl = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      if (ctrl && k === "o") pick(e.shiftKey);
      else if (ctrl && k === "t") pick(false, true);
      else if (ctrl && k === "w" && current) dispatch({ close: current });
      else if (ctrl && k === "f" && current?.file) {
        setFind(true);
        document.querySelector<HTMLInputElement>(".find input")?.select();
      } else if (ctrl && k === "b" && current) toggleTree();
      else if (ctrl && k === "r") refresh();
      else if (k === "f11" && current?.file) setFocus((active) => !active);
      else if (e.altKey && k === "arrowleft") dispatch({ step: -1 });
      else if (e.altKey && k === "arrowright") dispatch({ step: 1 });
      else if (k === "escape") {
        if (error) setError("");
        else if (find) setFind(false);
        else if (focus) setFocus(false);
        else if (drawer()) setInspectorCollapsed(true);
        else if (panel === "readerStyle") setPanel("outline");
        return;
      } else return;
      e.preventDefault();
    }
    window.addEventListener("keydown", keyboard);
    return () => window.removeEventListener("keydown", keyboard);
  }, [current, pick, find, error, focus, panel, toggleTree]);
  const run = (action: Promise<void>) => {
    void action.catch(() => setError(tr("readerActionFailed")));
  };
  const styles = {
    "--doc-font-size": preferences.size === undefined ? undefined : preferences.size + "px",
    "--doc-line-height": preferences.spacing,
    "--doc-font-family":
      preferences.serif === undefined
        ? undefined
        : preferences.serif
          ? "var(--font-serif)"
          : "var(--font-sans)",
  } as CSSProperties;
  const fileLabel = tr("readerFile") + " (Ctrl+O)";
  const folderLabel = tr("readerFolder") + " (Ctrl+Shift+O)";
  const openSettings = () => {
    if (panel === "readerStyle" && inspectorOpen) setInspectorCollapsed(true);
    else {
      setPanel("readerStyle");
      setInspectorCollapsed(false);
    }
  };
  const close = (tabId: string) => {
    const tab = tabs.find((item) => key(item) === tabId);
    if (tab) dispatch({ close: tab });
  };
  return (
    <WorkspaceFrame
      className="reader"
      style={styles}
      locale={locale}
      widthKeys={widthKeys}
      treeCollapsed={!current || !sidebar}
      inspectorCollapsed={!inspectorOpen}
      hasWindowControls
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => {
        event.preventDefault();
        const newTab = event.dataTransfer.files.length > 1 || event.ctrlKey || event.metaKey;
        for (const file of event.dataTransfer.files)
          void api.drop(file).then((result) => open(result, newTab), failed);
      }}
    >
      <QuickBar
        locale={locale}
        collapsed={!current || !sidebar}
        onToggleCollapse={current ? toggleTree : undefined}
        primary={
          <>
            <span className="quickbar-brand" title="Ygdria Reader">
              <BookOpen size={26} />
            </span>
            <QuickButton label={fileLabel} onClick={() => pick()}>
              <FilePlus2 />
            </QuickButton>
            <QuickButton label={folderLabel} onClick={() => pick(true)}>
              <FolderOpen />
            </QuickButton>
            <QuickButton
              label={tr("searchTitle") + " (Ctrl+F)"}
              active={find}
              disabled={!hasFile}
              onClick={() => setFind((v) => !v)}
            >
              <Search />
            </QuickButton>
          </>
        }
      >
        <QuickButton
          label={tr("readerStyle")}
          active={inspectorOpen && panel === "readerStyle"}
          onClick={openSettings}
        >
          <Settings2 />
        </QuickButton>
      </QuickBar>
      {current ? (
        <FileTree key={current.root} current={current} visible={sidebar && !focus} open={open} />
      ) : (
        <aside className="note-tree-panel" aria-hidden />
      )}
      <section className="content">
        <DesktopTabs
          locale={locale}
          label={tr("readerFiles")}
          activeTabId={id}
          tabs={tabs.map((location) => ({ id: key(location), location }))}
          titleFor={({ location }) => basename(location.file || location.root)}
          titleHint={(tab) => tab.id}
          onActivate={(tab) => open(tab.location)}
          onClose={close}
          onReorder={(move, target) => dispatch({ move, target })}
          newLabel={tr("newTab") + " (Ctrl+T)"}
          onNewTab={() => pick(false, true)}
        />
        {current && (
          <WorkspaceToolbar
            locale={locale}
            showInspector={hasFile || inspectorOpen}
            inspectorCollapsed={!inspectorOpen}
            onToggleInspector={() => setInspectorCollapsed((v) => !v)}
            leading={
              <div className="reader-history">
                <button
                  className="toolbar-icon"
                  disabled={index <= 0}
                  title={tr("readerBack")}
                  onClick={() => dispatch({ step: -1 })}
                >
                  <ArrowLeft size={17} />
                </button>
                <button
                  className="toolbar-icon"
                  disabled={index >= history.length - 1}
                  title={tr("readerForward")}
                  onClick={() => dispatch({ step: 1 })}
                >
                  <ArrowRight size={17} />
                </button>
              </div>
            }
            breadcrumb={
              <>
                <button
                  className="crumb-link crumb-root"
                  title={current.root}
                  onClick={toggleTree}
                  aria-label={tr("readerSidebar") + " (Ctrl+B)"}
                >
                  <FolderTree size={16} />
                </button>
                <span className="reader-root" title={current.root}>
                  {basename(current.root)}
                </span>
                {current.file && (
                  <>
                    <span className="crumb-separator">&gt;</span>
                    <span className="crumb-current" title={id}>
                      {current.file}
                    </span>
                  </>
                )}
              </>
            }
          >
            {hasFile && (
              <>
                <button className="toolbar-icon" title={tr("readerReload")} onClick={refresh}>
                  <RefreshCw size={17} />
                </button>
                <button
                  className="toolbar-icon"
                  title={tr("readerVSCode")}
                  onClick={() => run(api.edit(current))}
                >
                  <SquareArrowOutUpRight size={17} />
                </button>
                <button
                  className="toolbar-icon"
                  title={tr("readerPdf")}
                  disabled={!ready}
                  onClick={() => {
                    if (view.current) prepareDocumentForPrint(view.current);
                    run(api.exportPdf(current.file));
                  }}
                >
                  <FileDown size={17} />
                </button>
              </>
            )}
          </WorkspaceToolbar>
        )}
        {find && hasFile && (
          <Find source={ready ? source : undefined} parent={view} close={() => setFind(false)} />
        )}
        <div className="document-scroll" ref={view} tabIndex={0}>
          {!current ? (
            <section className="empty reader-welcome">
              <BookOpen size={44} />
              <h2>Ygdria Reader</h2>
              <p>{tr("readerEmpty")}</p>
              <div>
                <button className="empty-action" onClick={() => pick()}>
                  <FileText size={17} />
                  {tr("readerFile")}
                  <kbd>Ctrl O</kbd>
                </button>
                <button className="empty-action" onClick={() => pick(true)}>
                  <FolderOpen size={17} />
                  {tr("readerFolder")}
                  <kbd>Ctrl ⇧ O</kbd>
                </button>
              </div>
              <small>{tr("readerLocal")}</small>
            </section>
          ) : source !== undefined ? (
            <Document
              key={id}
              source={source}
              location={current}
              startAtTop={startAtTop}
              onReady={onReady}
              onLink={follow}
            />
          ) : readError ? (
            <div className="empty" role="alert">
              {readError}
            </div>
          ) : (
            <div className="empty">{current.file ? "…" : tr("readerNoFiles")}</div>
          )}
        </div>
        {hasFile && (
          <footer className="reader-status">
            <span>{tr("readerReadonly")}</span>
            <span>{codeLanguageLabel(documentLanguage(current.file))}</span>
            <span>UTF-8</span>
            <span>{progress}%</span>
            <i style={{ width: progress + "%" }} />
          </footer>
        )}
      </section>
      <ReaderInspector
        current={current}
        ready={ready}
        documentScrollRef={view}
        visible={inspectorOpen && !focus}
        tab={panel}
        onTabChange={setPanel}
        controls={controls}
        onNavigate={() => {
          setError("");
          if (drawer()) setInspectorCollapsed(true);
        }}
      />
      <div
        className="inspector-drawer-scrim"
        aria-hidden
        onClick={() => setInspectorCollapsed(true)}
      />
      <WindowControls locale={locale} onControl={api.windowControl}>
        {hasFile && <FocusModeButton locale={locale} active={focus} onToggle={toggleFocus} />}
      </WindowControls>
      {error && (
        <div className="reader-error" role="alert">
          {error}
          <button onClick={() => setError("")} title={tr("close")}>
            <X size={16} />
          </button>
        </div>
      )}
    </WorkspaceFrame>
  );
}
