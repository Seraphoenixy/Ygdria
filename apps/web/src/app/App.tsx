import React, {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { YgdriaClient } from "@ygdria/api-client";
import { useQueryClient } from "@tanstack/react-query";
import { Capacitor } from "@capacitor/core";
import { useNotePosition, type FocusTarget } from "../hooks/useNotePosition";
import { Keyboard } from "@capacitor/keyboard";
import { SYSTEM_ROOT_NOTE_ID } from "@ygdria/shared";
import { create } from "zustand";
import { t, type Locale } from "../lib/i18n";
import { readSettings, SettingsOutline } from "../features/settings/SettingsPage";
import { NoteInspector, type InspectorTab } from "../features/note/NoteInspector";
import { TreePanel } from "../components/navigation/TreePanel";
import { TreeContextMenu } from "../components/navigation/TreeContextMenu";
import { DeleteNotesDialog } from "../components/navigation/DeleteNotesDialog";
import { TabContextMenu } from "../components/chrome/TabContextMenu";
import { ConfirmationDialog } from "../components/chrome/ConfirmationDialog";
import { PasswordDialog } from "../components/chrome/PasswordDialog";
import { MigrationToServerDialog } from "../components/chrome/MigrationToServerDialog";
import { DeviceAccessGate } from "../components/chrome/DeviceAccessGate";
import { FocusModeButton } from "../components/chrome/FocusModeButton";
import { WindowControls } from "../components/chrome/WindowControls";
import { MobileTabBar } from "../components/chrome/MobileTabBar";
import { ConnectionBanner } from "../components/chrome/ConnectionBanner";
import { CommandPalette } from "../components/chrome/CommandPalette";
import { useConnectionState } from "../hooks/useConnectionState";
import { usePullToRefresh, PULL_TRIGGER_PX } from "../hooks/usePullToRefresh";
import { WorkspaceLayout } from "../components/workspace/WorkspaceLayout";
import {
  assertAuthConfigSupported,
  deriveAccessSecret,
  generateSaltB64,
  srpBeginLogin,
  srpDeriveClientSession,
  srpRegister,
  srpVerifyServer,
} from "../lib/client-crypto";
// `markdownToTiptap` lives in the editor package and is only used by the
// clipboard Markdown-import action, so import it lazily to keep the editor out
// of the first-paint bundle.
import { ChildNoteMenu } from "../components/note/ChildNoteMenu";
// The heavy Tiptap/ProseMirror editor is only needed once the workspace is
// interactive (after the auth gate). Load it lazily so the monolithic editor
// bundle stays out of the initial parse/execute path on cold mobile starts.
const WorkspaceContent = lazy(() =>
  import("../components/workspace/WorkspaceContent").then((m) => ({ default: m.WorkspaceContent })),
);
import { RevisionHistoryDialog } from "../components/note/RevisionHistoryDialog";
import { ConflictDialog } from "../components/note/ConflictDialog";
import { SyncConflictsDialog } from "../components/note/SyncConflictsDialog";
import type {
  ContextMenuState,
  TabMenuState,
  TreePlacement,
} from "../types/workspace";
import { useNotes } from "../hooks/useNotes";
import { useNoteTransfer, type ImportSummary } from "../hooks/useNoteTransfer";
import { useProtectedSession } from "../hooks/useProtectedSession";
import { useSync } from "../hooks/useSync";
import { useWorkspaceSelection } from "../hooks/useWorkspaceSelection";
import { resolveTabEditing, useWorkspaceTabs } from "../hooks/useWorkspaceTabs";
import { useMaintenance } from "../hooks/useMaintenance";
import { useMobileGestures } from "../hooks/useMobileGestures";
import { applyTheme } from "../lib/theme";
import { saveRemoteCredential, clearRemoteCredential } from "../lib/credentialStorage";
import { isPhoneLayout, isNativePhone } from "../lib/mobileLayout";
import { handleNoteBack, registerAndroidBackHandler } from "../lib/androidBack";
import { readClipboardText } from "../lib/clipboard";
import { configureShareReceiver } from "../lib/shareReceiver";

// Local development uses Vite's same-origin proxy; deployments can set VITE_API_URL.
const SESSION_DEVICE_TOKEN_KEY = "ygdria.device-token";
const DESKTOP_ONBOARDING_COMPLETE_KEY = "ygdria.desktop-onboarding-complete";
const TREE_PANEL_MIN_WIDTH = 220;
const TREE_PANEL_MAX_WIDTH = 420;
const TREE_PANEL_VIEWPORT_RATIO = 0.2;

function defaultTreePanelWidth(viewportWidth: number) {
  return Math.min(
    TREE_PANEL_MAX_WIDTH,
    Math.max(TREE_PANEL_MIN_WIDTH, Math.round(viewportWidth * TREE_PANEL_VIEWPORT_RATIO)),
  );
}

function trackPanelResize(pointerId: number, setWidthAt: (x: number) => void) {
  let frame: number | undefined;
  let x = 0;
  const update = () => {
    frame = undefined;
    setWidthAt(x);
  };
  const move = (event: PointerEvent) => {
    if (event.pointerId !== pointerId) return;
    x = event.clientX;
    frame ??= requestAnimationFrame(update);
  };
  const finish = (event: PointerEvent) => {
    if (event.pointerId !== pointerId) return;
    cancel();
    if (event.type === "pointerup") setWidthAt(event.clientX);
  };
  const cancel = () => {
    if (frame !== undefined) cancelAnimationFrame(frame);
    window.removeEventListener("blur", cancel);
    document.removeEventListener("pointermove", move);
    document.removeEventListener("pointerup", finish);
    document.removeEventListener("pointercancel", finish);
  };
  window.addEventListener("blur", cancel);
  document.addEventListener("pointermove", move);
  document.addEventListener("pointerup", finish);
  document.addEventListener("pointercancel", finish);
  return cancel;
}

/** Persist the freshly issued device token to every location a later launch
 *  might read from. `sessionStorage` is enough for the same-tab refresh path
 *  used by browsers; the OS-secure-store copy is what survives a cold start of
 *  the native WebView, which is exactly when the user should NOT be prompted
 *  for their master password again. */
function persistDeviceToken(client: YgdriaClient, deviceToken: string) {
  client.setDeviceToken(deviceToken);
  window.sessionStorage.setItem(SESSION_DEVICE_TOKEN_KEY, deviceToken);
  if (Capacitor.isNativePlatform()) {
    const serverUrl = client.getServerUrl();
    if (serverUrl) {
      void saveRemoteCredential({ serverUrl, deviceToken, lastVerifiedAt: Date.now() });
    }
  }
}

/** Drop every cached copy of the device token. Used when the server rejects
 *  the stored token (e.g. revoked, expired, or rotated) so the next launch
 *  falls back to the password prompt instead of looping on a bad credential. */
function discardDeviceToken(client: YgdriaClient) {
  client.setDeviceToken(undefined);
  window.sessionStorage.removeItem(SESSION_DEVICE_TOKEN_KEY);
  if (Capacitor.isNativePlatform()) {
    void clearRemoteCredential();
  }
}

const useUi = create<{
  selected?: string;
  selectedTrashed?: boolean;
  editing: boolean;
  theme: "light" | "dark";
  locale: Locale;
  set: (
    x: Partial<{
      selected: string;
      selectedTrashed: boolean;
      editing: boolean;
      theme: "light" | "dark";
      locale: Locale;
    }>,
  ) => void;
}>((set) => ({
  editing: false,
  theme: "light",
  locale: readSettings().locale,
  set: (x) => set(x),
}));

import { RemoteProxyClient } from "./RemoteProxyClient";

const isEditingNote = () => useUi.getState().editing;

export function App({
  client,
  hasCachedStartupAuth = false,
}: {
  client: YgdriaClient;
  hasCachedStartupAuth?: boolean;
}) {
  const { selected, selectedTrashed, editing: editRequested, locale, set } = useUi();
  const [applyingSnapshot, setApplyingSnapshot] = useState(false);
  const editing = editRequested && !applyingSnapshot;
  // On phones the note tree is an off-canvas drawer, so it starts collapsed to
  // keep the document visible on launch (otherwise the fixed drawer + scrim
  // cover the editor). On desktop it is an inline column and stays expanded.
  // `Capacitor.isNativePlatform()` covers the native shell; a narrow viewport
  // covers browser/PWA device-emulation so the same default applies there.
  const [treeCollapsed, setTreeCollapsed] = useState(
    () => typeof window !== "undefined" && (isNativePhone() || window.innerWidth <= 680),
  );
  const [treePanelWidth, setTreePanelWidth] = useState(() => defaultTreePanelWidth(window.innerWidth));
  const cancelPanelResizeRef = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => cancelPanelResizeRef.current?.(), []);
  const treePanelManuallyResizedRef = useRef(false);
  // On the phone / compact layout the inspector is an off-canvas drawer, so it
  // starts collapsed too — otherwise, the moment `note.data` resolves,
  // `showInspector` flips true and the right drawer would cover the document
  // on first open. On desktop it is an inline column and stays expanded.
  const [inspectorCollapsed, setInspectorCollapsed] = useState(
    () => typeof window !== "undefined" && (isNativePhone() || window.innerWidth <= 900),
  );
  const [inspectorPanelWidth, setInspectorPanelWidth] = useState(200);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("outline");
  const [readingMode, setReadingMode] = useState(false);
  useEffect(() => {
    document.body.classList.toggle("reading-mode", readingMode);
  }, [readingMode]);
  // Tree hoisting: when set, the tree panel shows only this subtree.
  const [focusedPlacementId, setFocusedPlacementId] = useState<string>();
  // Quick-jump command palette (Ctrl/Cmd+K).
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);

  // Keep the active theme in sync with the user's preference. The attribute is
  // set once before first paint (main.tsx); here we re-apply whenever the OS
  // color scheme changes so a "system" preference tracks the OS live. The
  // settings page calls `applyTheme()` directly on every change, so no custom
  // event is needed for manual switches.
  useEffect(() => {
    applyTheme();
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => applyTheme();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  // Reflect the active locale on <html lang> for accessibility and for
  // CSS :lang()-based localization (e.g. the empty-editor placeholder).
  useEffect(() => {
    if (typeof document !== "undefined") document.documentElement.lang = locale;
  }, [locale]);

  // Hand the authenticated API client to the share receiver so images shared
  // from other apps (captured by initShareReceiver at startup) can be persisted
  // as a new note. Re-runs if the locale changes so queued shares use it.
  useEffect(() => {
    configureShareReceiver(client, locale);
  }, [client, locale]);

  // Keep the `.phone` class (the phone-layout trigger in breakpoints.css) in
  // sync with the viewport for browser/PWA device-emulation and native
  // handset↔tablet transitions (rotation, window resize). The decision is
  // routed through `isPhoneLayout()` so a native *tablet* (short side > 680px
  // or a fine pointer) always gets the larger inline layout, never the single
  // column + bottom tab bar.
  useEffect(() => {
    const apply = () => {
      const phone = isPhoneLayout();
      if (phone && !document.documentElement.classList.contains("phone")) {
        setTreeCollapsed(true);
        setInspectorCollapsed(true);
      }
      document.documentElement.classList.toggle("phone", phone);
    };
    apply();
    const onResize = () => apply();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Keep the desktop tree at a viewport-relative default while the window is
  // being resized. Once the user drags the separator, their explicit choice
  // takes precedence for the rest of the session. Phone layouts use their own
  // drawer width and are intentionally unaffected by this desktop default.
  useEffect(() => {
    let frame: number | undefined;
    const applyDefaultWidth = () => {
      frame = undefined;
      if (treePanelManuallyResizedRef.current || isPhoneLayout()) return;
      setTreePanelWidth(defaultTreePanelWidth(window.innerWidth));
    };
    const schedule = () => {
      frame ??= requestAnimationFrame(applyDefaultWidth);
    };
    window.addEventListener("resize", schedule);
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      window.removeEventListener("resize", schedule);
    };
  }, []);

  // Keep the inspector's collapsed state in sync with the layout mode. In the
  // compact range (≤ 900px, covering both the phone and the tablet-intermediate
  // inspector-as-drawer breakpoint) it is a drawer and must start collapsed so
  // it never auto-covers the document. On a wide viewport it is an inline
  // column and must be expanded. We drive it from the media query so a
  // desktop→compact→desktop resize round-trip restores the inline column.
  // Crucially, this may only *close* the inspector (collapse) or restore the
  // inline column — it must never *open* a drawer, so it can't race the
  // drawer mutual-exclusion invariant that `toggleTree`/`toggleInspector` hold.
  useEffect(() => {
    const compact = window.matchMedia("(max-width: 900px)");
    const apply = () => setInspectorCollapsed((current) => (compact.matches ? true : current));
    apply();
    compact.addEventListener("change", apply);
    return () => compact.removeEventListener("change", apply);
  }, []);

  // Drawers are mutually exclusive: opening one dismisses the other.
  const toggleTree = () => {
    if (treeCollapsed) {
      setInspectorCollapsed(true);
      setTreeCollapsed(false);
    } else {
      setTreeCollapsed(true);
    }
  };
  const toggleInspector = () => {
    if (inspectorCollapsed) {
      setTreeCollapsed(true);
      setInspectorCollapsed(false);
    } else {
      setInspectorCollapsed(true);
    }
  };
  // Single source of truth for "open the tree drawer": always closes the
  // inspector first so the two drawers can never be open at once. Both the
  // bottom-tab-bar button (toggleTree) and the left-edge swipe gesture must
  // go through this to keep the mutual-exclusion invariant.
  const openTree = useCallback(() => {
    setInspectorCollapsed(true);
    setTreeCollapsed(false);
  }, []);

  // Escape + focus management for drawers live further down, after
  // `showInspector` is declared (see the effect near the inspector gate).

  useMobileGestures({
    treeOpen: !treeCollapsed,
    onOpenTree: openTree,
    onCloseTree: () => setTreeCollapsed(true),
  });
  const [selectedPlacementIds, setSelectedPlacementIds] = useState<Set<string>>(new Set());
  const [selectedPlacementId, setSelectedPlacementId] = useState<string>();
  const [selectionParentId, setSelectionParentId] = useState<string | null | undefined>();
  const [selectionAnchorId, setSelectionAnchorId] = useState<string | undefined>();
  const [searchSnippet, setSearchSnippet] = useState<string>();
  const { activeEditor, handleEditorReady, documentScrollRef, capture, focusRequest, backlinkRequest } =
    useNotePosition(selected, editing, searchSnippet);
  const [markdownView, setMarkdownView] = useState(false);
  const [toastMessage, setToastMessage] = useState<string>();
  const toastTimerRef = useRef<number | undefined>(undefined);
  const showToast = useCallback((message: string) => {
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    setToastMessage(message);
    toastTimerRef.current = window.setTimeout(() => {
      setToastMessage(undefined);
      toastTimerRef.current = undefined;
    }, 3500);
  }, []);
  const toggleEditing = useCallback(
    (target: FocusTarget = "body") => {
      if (
        !selected ||
        selectedTrashed ||
        selected === SYSTEM_ROOT_NOTE_ID ||
        !activeEditor ||
        activeEditor.isDestroyed
      )
        return;
      capture();
      if (editing) {
        if (markdownView) setMarkdownView(false);
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        if (Capacitor.isNativePlatform()) void Keyboard.hide().catch(() => {});
      } else focusRequest.current = { id: selected, target };
      set({ editing: !editing });
    },
    [activeEditor, capture, editing, focusRequest, markdownView, selected, selectedTrashed, set],
  );

  const importMarkdown = useCallback(async () => {
    if (!editing) {
      showToast(t(locale, "markdownImportFailed", { reason: t(locale, "read") }));
      return;
    }
    try {
      const text = await readClipboardText();
      if (!text || !text.trim()) {
        showToast(t(locale, "clipboardEmpty"));
        return;
      }
      const { markdownToTiptap } = await import("@ygdria/editor");
      const { document, warnings } = markdownToTiptap(text);
      if (activeEditor && !activeEditor.isDestroyed) {
        const nodes = document.content ?? [];
        try {
          activeEditor
            .chain()
            .focus()
            .insertContentAt(activeEditor.state.selection.to, nodes)
            .run();
        } catch {
          // If cursor is inside a restricted node or a single block fails schema validation,
          // insert at the end of the document block-by-block with a plain-text fallback.
          let inserted = false;
          for (const node of nodes) {
            const endPos = activeEditor.state.doc.content.size;
            try {
              activeEditor.chain().focus().insertContentAt(endPos, [node]).run();
              inserted = true;
            } catch {
              const fallbackText = JSON.stringify(node);
              if (fallbackText) {
                activeEditor
                  .chain()
                  .focus()
                  .insertContentAt(endPos, {
                    type: "paragraph",
                    content: [{ type: "text", text }],
                  })
                  .run();
                inserted = true;
                break;
              }
            }
          }
          if (!inserted) throw new Error(t(locale, "markdownParseFailed"));
        }
      } else {
        showToast(t(locale, "markdownImportFailed", { reason: t(locale, "editorUnavailable") }));
        return;
      }
      showToast(t(locale, "markdownImportSuccess"));
      if (warnings.length > 0) {
        showToast(t(locale, "markdownImportWarning"));
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === "NotAllowedError") {
        showToast(t(locale, "clipboardAccessDenied"));
      } else {
        showToast(
          t(locale, "markdownImportFailed", {
            reason: error instanceof Error ? error.message : t(locale, "markdownParseFailed"),
          }),
        );
      }
    }
  }, [editing, locale, showToast, activeEditor]);

  const toggleMarkdownView = useCallback(() => {
    setMarkdownView((current) => !current);
  }, []);

  // Reset markdown view when switching notes
  useEffect(() => {
    setMarkdownView(false);
  }, [selected]);
  const [treeClipboard, setTreeClipboard] = useState<{
    placements: TreePlacement[];
    mode: "cut" | "copy";
  } | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState>(null);
  const [tabMenu, setTabMenu] = useState<TabMenuState>(null);
  const [childNoteMenu, setChildNoteMenu] = useState<{
    placement: TreePlacement;
    x: number;
    y: number;
  } | null>(null);
  const [revisionHistoryOpen, setRevisionHistoryOpen] = useState(false);
  const [deleteConfirmation, setDeleteConfirmation] = useState<TreePlacement[] | null>(null);
  const [purgeTrashConfirmation, setPurgeTrashConfirmation] = useState(false);
  const [clearUnusedAttachmentsConfirmation, setClearUnusedAttachmentsConfirmation] =
    useState(false);
  const [deviceAccess, setDeviceAccess] = useState<"checking" | "ready" | "initialize" | "login">(
    hasCachedStartupAuth ? "ready" : "checking",
  );
  const [bootError, setBootError] = useState<string>();
  const [bootEpoch, setBootEpoch] = useState(0);
  const [requiresDeviceAuth, setRequiresDeviceAuth] = useState(false);
  const isDesktopApp = Boolean(window.ygdria?.remote);
  const [migrationDialogOpen, setMigrationDialogOpen] = useState(false);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const tabMenuRef = useRef<HTMLDivElement>(null);
  const childNoteMenuRef = useRef<HTMLDivElement>(null);
  const creatingNoteRef = useRef(false);
  const hasWindowControls = Boolean(window.ygdria?.windowControl);
  const tabEditingRef = useRef<Map<string, boolean>>(new Map());
  const pagePositions = useRef(new Map<string, { top: number; left: number }>()).current;
  const activeTabIdRef = useRef<string | undefined>(undefined);
  const workspaceTabs = useWorkspaceTabs({
    onActivate: (tab, nextEditing) => {
      setSearchSnippet(undefined);
      backlinkRequest.current = null;
      if (activeTabIdRef.current) tabEditingRef.current.set(activeTabIdRef.current, editRequested);
      if (tab?.kind !== "note" || tab.noteId !== selected) {
        focusRequest.current = null;
        setMarkdownView(false);
        if (tab?.kind !== "note") setReadingMode(false);
      }
      activeTabIdRef.current = tab?.id;

      if (tab?.kind === "note") {
        const saved = tabEditingRef.current.get(tab.id);
        const editable = !tab.isTrashed && tab.noteId !== SYSTEM_ROOT_NOTE_ID;
        if (editable && nextEditing === true)
          focusRequest.current = { id: tab.noteId, target: "title" };
        set({
          selected: tab.noteId,
          selectedTrashed: tab.isTrashed,
          editing: resolveTabEditing(editable, saved, nextEditing),
        });
      } else {
        setSelectedPlacementId(undefined);
        set({ selected: undefined, selectedTrashed: false, editing: false });
      }
    },
  });
  const {
    tabs,
    activeTab,
    activeTabId,
    settingsOpen,
    pinnedTabIds,
    closedTabs,
    activateTab,
    openNote,
    openSettings,
    openSearch,
    openHistory,
    openArchive,
    openAttachments,
    openGraph,
    openNewTab,
    closeTab,
    closeTabs,
    togglePin,
    reopenClosedTab,
    openTabInNewWindow,
    moveTab,
  } = workspaceTabs;

  const openSearchResult = (noteId: string, snippet?: string) => {
    // A result can open before the browser dispatches the final scroll event.
    const page = document.querySelector<HTMLElement>(
      '.document-scroll[data-tab-id="search"]:not([hidden])',
    );
    if (page) pagePositions.set("search", { top: page.scrollTop, left: page.scrollLeft });
    openNote(noteId, false, false, true);
    setSearchSnippet(snippet);
  };

  // Notes restore their selection and scroll after the editor is mounted.
  // Other workspace pages only need their own scroll offsets.
  useLayoutEffect(() => {
    if (!activeTabId || activeTab?.kind === "note") return;
    const page = Array.from(document.querySelectorAll<HTMLElement>(".document-scroll[data-tab-id]"))
      .find((element) => element.dataset.tabId === activeTabId);
    if (!page) return;
    const remember = () => pagePositions.set(activeTabId, { top: page.scrollTop, left: page.scrollLeft });
    const position = pagePositions.get(activeTabId);
    const restore = () => {
      if (!position) return;
      page.scrollTop = position.top;
      page.scrollLeft = position.left;
    };
    restore();
    const frame = requestAnimationFrame(restore);
    page.addEventListener("scroll", remember);
    return () => {
      page.removeEventListener("scroll", remember);
      cancelAnimationFrame(frame);
    };
  }, [activeTabId, activeTab?.kind, pagePositions]);

  useEffect(() => {
    const ids = new Set(tabs.map((tab) => tab.id));
    for (const id of tabEditingRef.current.keys()) {
      if (!ids.has(id)) tabEditingRef.current.delete(id);
    }
    for (const id of pagePositions.keys()) {
      if (!ids.has(id)) pagePositions.delete(id);
    }
  }, [tabs, pagePositions]);

  // Quick-jump palette: Ctrl/Cmd+K toggles. Runs even while typing — the
  // palette is exactly the tool for jumping out of the middle of a note.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && (event.key === "k" || event.key === "K")) {
        event.preventDefault();
        setCommandPaletteOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Keyboard navigation for tabs: Ctrl/Cmd+1..9 jump, Ctrl/Cmd+Tab cycles,
  // Ctrl/Cmd+W closes the active tab. Suppressed while typing in a field.
  useEffect(() => {
    const tabDigits = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
      )
        return;
      if (event.key === "w" || event.key === "W") {
        if (activeTabId) {
          event.preventDefault();
          closeTab(activeTabId);
        }
        return;
      }
      if (event.key === "Tab") {
        if (tabs.length < 2) return;
        event.preventDefault();
        const index = tabs.findIndex((tab) => tab.id === activeTabId);
        const next = event.shiftKey
          ? (index - 1 + tabs.length) % tabs.length
          : (index + 1) % tabs.length;
        const targetTab = tabs[next];
        if (targetTab) activateTab(targetTab);
        return;
      }
      const digit = tabDigits.indexOf(event.key);
      if (digit >= 0) {
        const targetTab = tabs[digit];
        if (targetTab) {
          event.preventDefault();
          activateTab(targetTab);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tabs, activeTabId, activateTab, closeTab]);

  const queryClient = useQueryClient();

  // Thin clients (mobile / browser) talk straight to the sync server, so a
  // transport-level failure is worth surfacing once, globally, instead of as
  // per-call error toasts. The desktop dual-store form has its own sync UI.
  const connection = useConnectionState(client, queryClient);

  // Phone-layout pull-to-refresh: refresh every server-backed dataset. The
  // identity must stay stable between renders or the hook rebinds its
  // listeners mid-gesture.
  const refreshAll = useCallback(async () => {
    await queryClient.invalidateQueries();
  }, [queryClient]);
  const { pull: pullDistancePx, refreshing: pullRefreshing } = usePullToRefresh({
    onRefresh: refreshAll,
  });

  const {
    tree,
    note,
    history,
    archivedNotes,
    attachments,
    archiveNote,
    createNote,
    saveTitle,
    convertNote,
    restoreNote,
    purgeTrash,
    clearUnusedAttachments,
    refreshTree,
    publishExternalNoteUpdate,
    autoSave,
    dirty, saveState, retrySave, flushAll, isBlocked, hasDrafts, draftBase, prepareInput, otherIssue,
    conflict,
    resolveConflict,
  } = useNotes({
    client,
    selected,
    selectedTrashed,
    settingsOpen,
    activeTabId,
    editing,
    locale,
    dataAccessReady: deviceAccess === "ready",
    onNoteCreated: (noteId, parentPlacementId) => {
      openNote(noteId, false, true);
      // Optimistically anchor the selection to the known parent so the new
      // note is visibly selected immediately (important on mobile, where the
      // tree drawer may already be collapsed). Then resolve the exact
      // placement from the tree query — reusing its in-flight refetch instead
      // of firing a second network request — and correct the selection.
      if (parentPlacementId) setSelectionParentId(parentPlacementId);
      void tree
        .refetch()
        .then((result) => {
          const placements = (result.data as TreePlacement[] | undefined) ?? tree.data;
          const placement = (placements ?? []).find(
            (item) => item.noteId === noteId && !item.isTrashed && !item.isSystem && !item.isTrash,
          );
          if (!placement) return;
          setSelectedPlacementIds(new Set());
          setSelectedPlacementId(placement.placementId);
          setSelectionParentId(placement.parentPlacementId);
          setSelectionAnchorId(placement.placementId);
        })
        .catch((error) => console.error("Unable to select the created note", error));
    },
    onNoteRestored: (noteId) => closeTab(`note:${noteId}:trash`),
  });

  const {
    session,
    protectedSession,
    setProtectedSession,
    decryptedTitles,
    passwordDialog,
    setPasswordDialog,
    handleProtectedSessionToggle,
    handleProtectedSessionTimeoutChange,
    handlePasswordSubmit,
    protectSubtree,
  } = useProtectedSession({
    client,
    requiresDeviceAuth,
    deviceAccess,
    refreshTree,
    publishExternalNoteUpdate,
    setDeviceAccess,
    treeData: tree.data,
    locale,
    showToast,
  });

  const {
    remoteClient,
    setRemoteClient,
    desktopOnboarding,
    setDesktopOnboarding,
    remoteReauthRequired,
    setRemoteReauthRequired,
    remoteReauthInProgressRef,
    reauthenticateRemote,
    migrateToEmptyServer,
    syncState,
    syncProgress,
    syncing,
    lastSyncedAt,
    syncItemCount,
    lastSyncError,
    syncConflicts,
    removeSyncConflict,
    setSyncAfterBootstrap,
    syncNow,
  } = useSync({
    client,
    locale,
    refreshTree,
    openSettings,
    deviceAccess,
    session,
    setProtectedSession,
    showToast,
    isDesktopApp,
    isEditing: isEditingNote,
    setApplyingSnapshot,
    flushDrafts: flushAll,
    dirty, isBlocked, hasDrafts, draftBase,
  });

  const [showSyncConflicts, setShowSyncConflicts] = useState(false);

  useEffect(() => {
    if (note.data?.type === "code") setMarkdownView(false);
  }, [note.data?.type]);
  const showInspector = settingsOpen || Boolean(note.data);
  // Startup auth probe. Runs once on mount and again whenever `bootEpoch`
  // changes (the retry button bumps it). The two network calls — the health
  // probe and the device-token check — are fired in parallel so a cold mobile
  // launch pays only one round-trip instead of two. Both calls carry an
  // 8s timeout in the API client, so a slow/unreachable server fails fast into
  // the retry UI instead of hanging on the loading screen forever.
  useEffect(() => {
    let cancelled = false;
    setBootError(undefined);
    void (async () => {
      try {
        // Token sources, in order of authority:
        //   1. The client constructor may already have been given a token
        //      (native shells hydrate it from the OS secure store in main.tsx
        //      so cold launches skip the master-password prompt).
        //   2. The sessionStorage copy covers the browser/desktop refresh
        //      path; native shells lose it on every cold start.
        const storedToken = window.sessionStorage.getItem(SESSION_DEVICE_TOKEN_KEY) ?? undefined;
        const candidate = client.getDeviceToken() ?? storedToken;
        // Install a session-restored token before validating it so
        // `currentDevice` includes it in the Authorization header. A failed
        // validation below removes it again.
        if (candidate && client.getDeviceToken() !== candidate) client.setDeviceToken(candidate);
        // Kick off the token check immediately and in parallel with health when
        // we already have a candidate token. `Promise.all` then waits for both.
        const deviceCheck = candidate
          ? client.currentDevice().then(
              () => "ok" as const,
              () => "bad" as const,
            )
          : Promise.resolve("none" as const);
        const [health, deviceResult] = await Promise.all([client.health(), deviceCheck]);
        if (cancelled) return;
        setRequiresDeviceAuth(health.requiresDeviceAuth);
        if (!health.requiresDeviceAuth) {
          setDeviceAccess("ready");
          return;
        }
        if (deviceResult === "ok") {
          // Refresh the short-lived native startup-auth cache only after the
          // server has accepted the credential. It is merely a UI fast path;
          // every actual API request still remains server-authenticated.
          if (Capacitor.isNativePlatform() && candidate) {
            const serverUrl = client.getServerUrl();
            if (serverUrl)
              void saveRemoteCredential({
                serverUrl,
                deviceToken: candidate,
                lastVerifiedAt: Date.now(),
              });
          }
          setDeviceAccess("ready");
          return;
        }
        if (deviceResult === "bad") discardDeviceToken(client);
        setDeviceAccess(health.authInitialized ? "login" : "initialize");
      } catch (error) {
        if (cancelled) return;
        const isTimeout =
          error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
        console.error("Startup health check failed", error);
        setBootError(
          isTimeout
            ? t(locale, "bootConnectionTimeout")
            : error instanceof Error
              ? error.message
              : String(error),
        );
      }
    })();
    return () => {
      cancelled = true;
    };
    // `bootEpoch` lets the retry button re-run this probe.
  }, [client, bootEpoch]);
  const createNewNote = useCallback(
    async (parentPlacementId?: string, type: "text" | "code" = "text") => {
      if (creatingNoteRef.current) return;
      creatingNoteRef.current = true;
      try {
        await createNote.mutateAsync({ parentPlacementId, type });
      } catch (error) {
        // Event handlers intentionally do not await this function.  Keeping the
        // rejection here prevents Electron's renderer from treating a failed
        // rapid create as an unhandled promise rejection (and blanking the app).
        console.error("Unable to create note", error);
      } finally {
        creatingNoteRef.current = false;
      }
    },
    [createNote],
  );

  const openTodayNote = useCallback(async () => {
    try {
      // The shortcut opens the calendar day itself. Creating the first child
      // note is an explicit user action, not a side effect of navigation.
      const note = await client.ensureTodayNote();
      const { data: placements } = await tree.refetch();
      let placementId: string | undefined;
      if (placements) {
        const placement = (placements as TreePlacement[]).find(
          (p) => p.noteId === note.id && !p.isTrashed && !p.isSystem && !p.isTrash,
        );
        if (placement) {
          placementId = placement.placementId;
          setSelectedPlacementIds(new Set());
          setSelectedPlacementId(placement.placementId);
          setSelectionParentId(placement.parentPlacementId);
          setSelectionAnchorId(placement.placementId);
        }
      }
      openNote(note.id, false, false, false, placementId);
    } catch (error) {
      console.error("Unable to open today's calendar day", error);
    }
  }, [client, tree, openNote]);

  // Retry the startup auth probe after a connection failure (bumps `bootEpoch`,
  // which the startup effect depends on).
  const retryBoot = useCallback(() => {
    // On mobile, reconnect to the target server address from settings rather
    // than the address captured at startup.
    if (Capacitor.isNativePlatform()) {
      const target = readSettings().syncServerUrl?.trim();
      if (target && target !== client.getServerUrl()) client.setServerUrl(target);
    }
    setBootEpoch((epoch) => epoch + 1);
  }, [client]);

  const showImportComplete = useCallback(
    (summary: ImportSummary) => {
      const size =
        summary.estimatedBytes < 1024 * 1024
          ? `${Math.ceil(summary.estimatedBytes / 1024)} KiB`
          : `${(summary.estimatedBytes / 1024 / 1024).toFixed(1)} MiB`;
      const failure =
        summary.failed > 0 ? ` · ${t(locale, "importPartialFailure", { count: String(summary.failed) })}` : "";
      showToast(
        `${t(locale, "importComplete")} · ${summary.notes} ${t(locale, "noteUnit")} · ${summary.attachments} ${t(locale, "attachmentUnit")} · ${size}${failure}`,
      );
      for (const error of summary.errors) console.warn("Import item failed", error);
    },
    [locale, showToast],
  );

  useEffect(
    () => () => {
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    },
    [],
  );

  const { importInputRef, openImportDialog, exportPlacements, importNotes } = useNoteTransfer({
    client,
    tree: tree.data ?? [],
    locale,
    refreshTree,
    session,
    unlocked: protectedSession.unlocked,
    onImportComplete: showImportComplete,
  });

  const {
    childrenByParent,
    currentPlacement,
    noteBreadCrumb,
    childNotes,
    openChildNote,
    selectTreePlacement,
    pastePlacements,
    noteTitleForTab,
  } = useWorkspaceSelection({
    client,
    locale,
    treeData: tree.data,
    selected,
    selectedPlacementId,
    selectedPlacementIds,
    selectionParentId,
    selectionAnchorId,
    activeTabId,
    activeTab,
    settingsOpen,
    decryptedTitles,
    treeClipboard,
    setTreeClipboard,
    setSelectedPlacementIds,
    setSelectedPlacementId,
    setSelectionParentId,
    setSelectionAnchorId,
    setDeleteConfirmation,
    refreshTree,
    openNote,
    noteData: note.data,
  });

  // On phones the tree is an off-canvas drawer. Selecting a leaf note must
  // reveal the document the user just picked; folders keep the drawer open so
  // they can still be expanded and browsed. Desktop keeps its inline tree.
  const handleSelectTreePlacement = (
    placement: TreePlacement,
    event: React.MouseEvent<HTMLElement>,
  ) => {
    selectTreePlacement(placement, event);
    if (!isPhoneLayout()) return;
    if (event.button === 1 || event.ctrlKey || event.metaKey) return;
    const isContainer =
      placement.isCalendar || (childrenByParent.get(placement.placementId)?.length ?? 0) > 0;
    if (!isContainer) setTreeCollapsed(true);
  };

  const {
    clearingExcessRevisions,
    revisionCleanupMessage,
    maintainingDatabase,
    databaseMaintenanceMessage,
    databaseMaintenanceMessageTarget,
    testingSyncConnection,
    syncConnectionMessage,
    clearExcessRevisions,
    maintainDatabase,
    testSyncConnection,
  } = useMaintenance({
    client,
    locale,
    isDesktopApp,
  });

  // The desktop remote connection is owned by the main process; its URL is
  // the one the settings page must display as the sync server address. The
  // local loopback that `client.getServerUrl()` reports is NOT it.
  const [desktopRemoteServerUrl, setDesktopRemoteServerUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!isDesktopApp) return;
    let cancelled = false;
    void window.ygdria?.remote
      ?.status()
      .then((status) => {
        if (!cancelled) setDesktopRemoteServerUrl(status.serverUrl);
      })
      .catch(() => {
        if (!cancelled) setDesktopRemoteServerUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [isDesktopApp, bootEpoch, remoteClient, remoteReauthRequired]);

  const resizeTreePanel = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    treePanelManuallyResizedRef.current = true;
    const startX = event.clientX;
    const startWidth = treePanelWidth;
    cancelPanelResizeRef.current?.();
    cancelPanelResizeRef.current = trackPanelResize(event.pointerId, (x) => {
      setTreePanelWidth(
        Math.min(
          TREE_PANEL_MAX_WIDTH,
          Math.max(TREE_PANEL_MIN_WIDTH, startWidth + x - startX),
        ),
      );
    });
  };

  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setContextMenu(null);
        setTabMenu(null);
        setChildNoteMenu(null);
      }
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, []);

  useEffect(() => {
    if (editing && note.data?.isProtected && !protectedSession.unlocked) {
      set({ editing: false });
      setMarkdownView(false);
    }
  }, [editing, note.data?.isProtected, protectedSession.unlocked, set]);

  const noteLoaded = Boolean(note.data);
  const noteProtected = note.data?.isProtected;
  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if (
        event.isComposing ||
        event.defaultPrevented ||
        event.repeat ||
        event.altKey ||
        event.shiftKey
      )
        return;
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      if (mod && key === "s") {
        event.preventDefault();
        if (!conflict) void flushAll(true);
        return;
      }
      if (mod ? key !== "e" : key !== "f11" && key !== "escape" && key !== "f2") return;
      if (
        !noteLoaded ||
        commandPaletteOpen ||
        contextMenu ||
        tabMenu ||
        childNoteMenu ||
        document.querySelector(
          'dialog[open], [role="dialog"], [role="menu"], .action-menu, .ygdria-search-bar',
        ) ||
        (isPhoneLayout() && (!treeCollapsed || (showInspector && !inspectorCollapsed)))
      )
        return;
      if (!mod && key === "f11") {
        event.preventDefault();
        setReadingMode((value) => !value);
        return;
      }
      if (!mod && key === "escape") {
        if (editing) toggleEditing();
        else if (readingMode) setReadingMode(false);
        else return;
        event.preventDefault();
        return;
      }
      const field = event.target instanceof HTMLElement ? event.target : null;
      if (
        field?.closest("input,textarea,[contenteditable=true]") &&
        !field.closest(".note-content")
      )
        return;
      if (
        selectedTrashed ||
        selected === SYSTEM_ROOT_NOTE_ID ||
        (noteProtected && !protectedSession.unlocked)
      )
        return;
      if (mod && key === "e") {
        event.preventDefault();
        toggleEditing();
      } else if (!mod && key === "f2") {
        event.preventDefault();
        if (!editing) toggleEditing("title");
        else {
          const title =
            documentScrollRef.current?.querySelector<HTMLInputElement>(".note-title-input");
          title?.focus();
          title?.select();
        }
      }
    };
    const captureEdit = (event: KeyboardEvent) => {
      if (
        ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "e") ||
        (event.key === "Escape" &&
          event.target instanceof Element &&
          event.target.closest(".ygdria-editor"))
      ) {
        handleKey(event);
        if (event.defaultPrevented) event.stopPropagation();
      }
    };
    window.addEventListener("keydown", captureEdit, true);
    window.addEventListener("keydown", handleKey);
    return () => {
      window.removeEventListener("keydown", captureEdit, true);
      window.removeEventListener("keydown", handleKey);
    };
  }, [
    commandPaletteOpen,
    conflict,
    contextMenu,
    tabMenu,
    childNoteMenu,
    noteLoaded,
    noteProtected,
    flushAll,
    treeCollapsed,
    inspectorCollapsed,
    showInspector,
    readingMode,
    editing,
    selectedTrashed,
    selected,
    protectedSession.unlocked,
    toggleEditing,
    documentScrollRef,
  ]);

  useLayoutEffect(() => {
    const clampMenu = <T extends { x: number; y: number }>(
      menu: T | null,
      element: HTMLDivElement | null,
      update: (next: T) => void,
    ) => {
      if (!menu || !element) return;
      const menuElement = element.querySelector<HTMLElement>('[role="menu"]') ?? element;
      const { width, height } = menuElement.getBoundingClientRect();
      const x = Math.max(8, Math.min(menu.x, window.innerWidth - width - 8));
      const y = Math.max(8, Math.min(menu.y, window.innerHeight - height - 8));
      if (x !== menu.x || y !== menu.y) update({ ...menu, x, y });
    };
    clampMenu(contextMenu, contextMenuRef.current, setContextMenu);
    clampMenu(tabMenu, tabMenuRef.current, setTabMenu);
    clampMenu(childNoteMenu, childNoteMenuRef.current, setChildNoteMenu);
  }, [contextMenu, tabMenu, childNoteMenu]);

  useEffect(() => {
    const closeForAnotherMenu = () => {
      setContextMenu(null);
      setTabMenu(null);
      setChildNoteMenu(null);
    };
    window.addEventListener("ygdria:editor-context-menu-open", closeForAnotherMenu);
    return () => window.removeEventListener("ygdria:editor-context-menu-open", closeForAnotherMenu);
  }, []);

  useEffect(() => {
    if (!childNoteMenu) return;
    const closeOnOutsidePointerDown = (event: PointerEvent) => {
      if (!childNoteMenuRef.current?.contains(event.target as Node)) setChildNoteMenu(null);
    };
    document.addEventListener("pointerdown", closeOnOutsidePointerDown);
    return () => document.removeEventListener("pointerdown", closeOnOutsidePointerDown);
  }, [childNoteMenu]);

  useEffect(() => {
    if (!window.ygdria?.zoom) return;
    const zoomWithWheel = (event: WheelEvent) => {
      if ((!event.ctrlKey && !event.metaKey) || event.deltaY === 0) return;
      event.preventDefault();
      void window.ygdria?.zoom?.(event.deltaY < 0 ? 1 : -1);
    };
    window.addEventListener("wheel", zoomWithWheel, { passive: false });
    return () => window.removeEventListener("wheel", zoomWithWheel);
  }, []);

  const resizeInspectorPanel = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = inspectorPanelWidth;
    cancelPanelResizeRef.current?.();
    cancelPanelResizeRef.current = trackPanelResize(event.pointerId, (x) => {
      setInspectorPanelWidth(Math.min(420, Math.max(200, startWidth + startX - x)));
    });
  };

  // `showInspector` drives both the inspector column and the drawer-scrim.
  // These declarations/hooks MUST run unconditionally — they sit before every
  // early return in this component. There are two gates below ("checking" and
  // the device-access gate); if these hooks ran only after one of them, the
  // hook count would change when `deviceAccess`/`desktopOnboarding` transition
  // and React would throw "rendered more hooks than during the previous render".

  // Android hardware back: consume it inside the app before minimizing the
  // task. The handler is registered once and re-evaluated whenever the visible
  // overlay/state changes (dialogs first, then drawers, then the editor, and
  // finally the active tab). Without this, pressing back on the search page or
  // in the note-tree drawer sent the whole app to the background.
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    return registerAndroidBackHandler(() => {
      if (revisionHistoryOpen) {
        setRevisionHistoryOpen(false);
        return true;
      }
      if (deleteConfirmation) {
        setDeleteConfirmation(null);
        return true;
      }
      if (purgeTrashConfirmation) {
        setPurgeTrashConfirmation(false);
        return true;
      }
      if (clearUnusedAttachmentsConfirmation) {
        setClearUnusedAttachmentsConfirmation(false);
        return true;
      }
      if (migrationDialogOpen) {
        setMigrationDialogOpen(false);
        return true;
      }
      if (showSyncConflicts) {
        setShowSyncConflicts(false);
        return true;
      }
      if (contextMenu) {
        setContextMenu(null);
        return true;
      }
      if (tabMenu) {
        setTabMenu(null);
        return true;
      }
      if (childNoteMenu) {
        setChildNoteMenu(null);
        return true;
      }
      if (!treeCollapsed && isPhoneLayout()) {
        setTreeCollapsed(true);
        return true;
      }
      if (showInspector && !inspectorCollapsed && isPhoneLayout()) {
        setInspectorCollapsed(true);
        return true;
      }
      const preview = document.querySelector<HTMLDialogElement>("dialog.note-image-preview[open]");
      if (preview) {
        preview.close();
        return true;
      }
      if (handleNoteBack(
        document.documentElement.classList.contains("keyboard-open"),
        () => {
          if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
          void Keyboard.hide().catch(() => {});
        },
        editing ? toggleEditing : undefined,
        readingMode ? () => setReadingMode(false) : undefined,
      )) return true;
      if (activeTabId && !pinnedTabIds.has(activeTabId)) {
        // Close the current view. When it was the only tab, open the notes
        // home so back always lands somewhere usable instead of a blank shell.
        const remaining = tabs.filter((tab) => tab.id !== activeTabId);
        closeTab(activeTabId);
        if (remaining.length === 0) openNewTab();
        return true;
      }
      return false;
    });
  }, [
    revisionHistoryOpen,
    deleteConfirmation,
    purgeTrashConfirmation,
    clearUnusedAttachmentsConfirmation,
    migrationDialogOpen,
    showSyncConflicts,
    contextMenu,
    tabMenu,
    childNoteMenu,
    treeCollapsed,
    showInspector,
    inspectorCollapsed,
    editing, toggleEditing, readingMode,
    activeTabId,
    tabs,
    pinnedTabIds,
    set,
    closeTab,
    openNewTab,
  ]);

  // Escape closes whichever drawer is open (phone layout only).
  useEffect(() => {
    if (!document.documentElement.classList.contains("phone")) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (!treeCollapsed) setTreeCollapsed(true);
      else if (showInspector && !inspectorCollapsed) setInspectorCollapsed(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [treeCollapsed, showInspector, inspectorCollapsed]);

  // Move focus into a drawer when it opens and restore it to the trigger on
  // close, so keyboard / screen-reader users aren't stranded. Dialog semantics
  // (role="dialog" + aria-modal="true") are applied only while a drawer is open
  // (removed on close) so the desktop tree/inspector keep their normal
  // navigation semantics. While open, Tab / Shift+Tab cycle focus within the
  // panel to match the aria-modal contract. Phone layout only.
  const lastFocusedRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!document.documentElement.classList.contains("phone")) {
      for (const sel of [".note-tree-panel", ".note-inspector"]) {
        const panel = document.querySelector<HTMLElement>(sel);
        panel?.removeAttribute("role");
        panel?.removeAttribute("aria-modal");
        panel?.removeAttribute("tabindex");
      }
      return;
    }
    const open = !treeCollapsed
      ? ".note-tree-panel"
      : showInspector && !inspectorCollapsed
        ? ".note-inspector"
        : null;
    if (open) {
      lastFocusedRef.current = (document.activeElement as HTMLElement) ?? null;
      const el = document.querySelector<HTMLElement>(open);
      if (el) {
        el.setAttribute("role", "dialog");
        el.setAttribute("aria-modal", "true");
        el.setAttribute("tabindex", "-1");
        requestAnimationFrame(() => el.focus());
      }
      // Trap Tab / Shift+Tab inside the open drawer so keyboard users can't
      // escape into the (now inert) document behind the modal.
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.key !== "Tab") return;
        const panel = document.querySelector<HTMLElement>(open);
        if (!panel) return;
        const focusables = Array.from(
          panel.querySelectorAll<HTMLElement>(
            'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        ).filter((node) => node.tabIndex >= 0 && (node.offsetParent !== null || node === document.activeElement));
        if (focusables.length === 0) {
          event.preventDefault();
          panel.focus();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const activeEl = document.activeElement as HTMLElement | null;
        if (event.shiftKey) {
          if (activeEl === first || !panel.contains(activeEl)) {
            event.preventDefault();
            last.focus();
          }
        } else if (activeEl === last || !panel.contains(activeEl)) {
          event.preventDefault();
          first.focus();
        }
      };
      document.addEventListener("keydown", onKeyDown);
      return () => document.removeEventListener("keydown", onKeyDown);
    }
    // Drawer closed: restore focus to the trigger if focus was still inside the
    // drawer we just closed (the common Escape / scrim-tap case), so it isn't
    // stranded on an aria-hidden panel.
    if (lastFocusedRef.current) {
      const active = document.activeElement as HTMLElement | null;
      const stillInside =
        active && (active.closest(".note-tree-panel") || active.closest(".note-inspector"));
      if (stillInside) lastFocusedRef.current.focus?.();
      lastFocusedRef.current = null;
    }
    // Restore non-dialog semantics on both panels.
    for (const sel of [".note-tree-panel", ".note-inspector"]) {
      const panel = document.querySelector<HTMLElement>(sel);
      panel?.removeAttribute("role");
      panel?.removeAttribute("aria-modal");
      panel?.removeAttribute("tabindex");
    }
  }, [treeCollapsed, inspectorCollapsed, showInspector]);

  if (deviceAccess === "checking" || desktopOnboarding === "checking") {
    return (
      <main className="device-access-shell">
        {bootError ? (
          <section className="device-access-card" role="alert">
            <p>{t(locale, "bootConnectionFailed")}</p>
            <p className="device-access-error">{bootError}</p>
            <button type="button" onClick={retryBoot}>
              {t(locale, "retry")}
            </button>
          </section>
        ) : (
          <div className="empty">{t(locale, "loading")}</div>
        )}
      </main>
    );
  }

  const desktopMigration = desktopOnboarding === "required";
  if (desktopMigration || deviceAccess === "initialize" || deviceAccess === "login") {
    return (
      <DeviceAccessGate
        initializing={desktopMigration || deviceAccess === "initialize"}
        remoteRequiresHttps={desktopMigration}
        locale={locale}
        onSubmit={async (password, label) => {
          if (desktopMigration) {
            // Desktop-only "create" path: establish the same local master
            // password used by a future standalone-server migration.
            await session.setup(password);
            await client.setupProtectedSession(session.salt!, session.verifier!, session.timeoutMs);
            window.localStorage.setItem(DESKTOP_ONBOARDING_COMPLETE_KEY, "true");
            setProtectedSession((current) => ({ ...current, configured: true, unlocked: true }));
            setDesktopOnboarding("complete");
          } else if (deviceAccess === "initialize") {
            // First-time setup: derive BOTH the file key and the accessSecret
            // from the SAME master password, run SRP registration, and submit
            // them together so the server writes them in one atomic transaction.
            // The protected session is left unlocked (key in memory) so the
            // user can immediately protect notes without a separate setup step.
            const accessSalt = generateSaltB64();
            const accessSecret = await deriveAccessSecret(password, accessSalt);
            const registration = srpRegister(accessSecret);
            await session.setup(password);
            const credential = await client.initializeMasterPassword(
              accessSalt,
              registration.srpSalt,
              registration.verifier,
              session.salt!,
              session.verifier!,
              label,
            );
            persistDeviceToken(client, credential.deviceToken);
            setProtectedSession((current) => ({ ...current, configured: true, unlocked: true }));
          } else {
            // Login: PAKE challenge-response. No password or static hash is
            // ever sent; the server proof is verified for mutual authentication.
            const config = await client.authConfig();
            assertAuthConfigSupported(config);
            if (!config.initialized || !config.accessSalt || !config.srpSalt)
              throw new Error(t(locale, "deviceAccessNotInitialized"));
            const accessSecret = await deriveAccessSecret(password, config.accessSalt);
            const clientEphemeral = srpBeginLogin();
            const challenge = await client.srpLoginChallenge(clientEphemeral.public);
            const clientSession = srpDeriveClientSession(
              clientEphemeral,
              challenge.serverPublicEphemeral,
              challenge.srpSalt,
              accessSecret,
            );
            const result = await client.srpLoginVerify(
              challenge.challengeId,
              clientEphemeral.public,
              clientSession.proof,
              label,
            );
            // Verify the server's proof; a forged/MITM response fails here.
            srpVerifyServer(clientEphemeral, clientSession, result.serverSessionProof);
            persistDeviceToken(client, result.deviceToken);
          }
          setDeviceAccess("ready");
          refreshTree();
        }}
        onConnectExisting={
          desktopMigration || deviceAccess === "initialize"
            ? async (serverUrl, password, label) => {
                // Desktop: main process holds the token; renderer uses IPC proxy.
                // Browser: direct YgdriaClient with token in sessionStorage.
                const normalizedServerUrl = isDesktopApp ? new URL(serverUrl).origin : serverUrl;
                if (isDesktopApp) await window.ygdria!.remote!.configure(normalizedServerUrl);
                const remote = isDesktopApp
                  ? new RemoteProxyClient(normalizedServerUrl, locale)
                  : new YgdriaClient(normalizedServerUrl);
                if (desktopMigration) {
                  // A first-run desktop client attaches to an existing remote
                  // knowledge base, then pulls it into its empty local store.
                  const remoteConfig = await remote.authConfig();
                  assertAuthConfigSupported(remoteConfig);
                  if (
                    !remoteConfig.initialized ||
                    !remoteConfig.accessSalt ||
                    !remoteConfig.srpSalt
                  )
                    throw new Error(t(locale, "targetServerNotInitialized"));
                  const accessSecret = await deriveAccessSecret(password, remoteConfig.accessSalt);
                  const clientEphemeral = srpBeginLogin();
                  const challenge = await remote.srpLoginChallenge(clientEphemeral.public);
                  const clientSession = srpDeriveClientSession(
                    clientEphemeral,
                    challenge.serverPublicEphemeral,
                    challenge.srpSalt,
                    accessSecret,
                  );
                  const remoteCredential = await remote.srpLoginVerify(
                    challenge.challengeId,
                    clientEphemeral.public,
                    clientSession.proof,
                    label,
                  );
                  srpVerifyServer(
                    clientEphemeral,
                    clientSession,
                    remoteCredential.serverSessionProof,
                  );
                  if (remoteCredential.deviceToken) {
                    (remote as YgdriaClient).setDeviceToken(remoteCredential.deviceToken);
                    void saveRemoteCredential({
                      serverUrl,
                      deviceToken: remoteCredential.deviceToken,
                    });
                  }
                  await session.setup(password);
                  await client.setupProtectedSession(
                    session.salt!,
                    session.verifier!,
                    session.timeoutMs,
                  );
                  window.localStorage.setItem(DESKTOP_ONBOARDING_COMPLETE_KEY, "true");
                  setRemoteClient(remote);
                  setProtectedSession((current) => ({
                    ...current,
                    configured: true,
                    unlocked: true,
                  }));
                  setDesktopOnboarding("complete");
                  setSyncAfterBootstrap(true);
                  return;
                }
                const config = await remote.authConfig();
                assertAuthConfigSupported(config);
                if (!config.initialized || !config.accessSalt || !config.srpSalt)
                  throw new Error(t(locale, "targetServerNotInitialized"));
                const accessSecret = await deriveAccessSecret(password, config.accessSalt);
                const clientEphemeral = srpBeginLogin();
                const challenge = await remote.srpLoginChallenge(clientEphemeral.public);
                const clientSession = srpDeriveClientSession(
                  clientEphemeral,
                  challenge.serverPublicEphemeral,
                  challenge.srpSalt,
                  accessSecret,
                );
                const remoteCredential = await remote.srpLoginVerify(
                  challenge.challengeId,
                  clientEphemeral.public,
                  clientSession.proof,
                  label,
                );
                srpVerifyServer(
                  clientEphemeral,
                  clientSession,
                  remoteCredential.serverSessionProof,
                );
                if (remoteCredential.deviceToken) {
                  (remote as YgdriaClient).setDeviceToken(remoteCredential.deviceToken);
                }

                const localAccessSalt = generateSaltB64();
                const localAccessSecret = await deriveAccessSecret(password, localAccessSalt);
                const registration = srpRegister(localAccessSecret);
                await session.setup(password);
                const localCredential = await client.initializeMasterPassword(
                  localAccessSalt,
                  registration.srpSalt,
                  registration.verifier,
                  session.salt!,
                  session.verifier!,
                  label,
                );
                persistDeviceToken(client, localCredential.deviceToken);
                // The remote client (used for sync) needs its own token copy. On
                // desktop the main process already holds it; on native shells
                // the secure store is the source of truth for both clients.
                if (!isDesktopApp && remoteCredential.deviceToken) {
                  void saveRemoteCredential({
                    serverUrl,
                    deviceToken: remoteCredential.deviceToken,
                  });
                }
                setRemoteClient(remote);
                setProtectedSession((current) => ({
                  ...current,
                  configured: true,
                  unlocked: true,
                }));
                setSyncAfterBootstrap(true);
                setDeviceAccess("ready");
                refreshTree();
              }
            : undefined
        }
        onCheckClientMigration={
          !desktopMigration && deviceAccess === "initialize"
            ? async () => {
                const health = await client.health();
                if (!health.authInitialized)
                  throw new Error(t(locale, "migrationClientNotDetected"));
                setDeviceAccess("login");
              }
            : undefined
        }
      />
    );
  }

  const toggleReadingMode = note.data ? () => setReadingMode((value) => !value) : undefined;

  return (
    <>
      <WorkspaceLayout
        treeCollapsed={treeCollapsed}
        showInspector={showInspector}
        inspectorCollapsed={inspectorCollapsed}
        hasWindowControls={hasWindowControls}
        treePanelWidth={treePanelWidth}
        inspectorPanelWidth={inspectorPanelWidth}
        importInputRef={importInputRef}
        importAccept=".zip,.json,.md,.markdown,application/zip,text/markdown,application/json"
        onImport={(event) => {
          void importNotes(event).catch((error) => {
            const reason = error instanceof Error ? error.message : String(error);
            console.error("Unable to import notes", error);
            showToast(t(locale, "importFailed", { reason }));
          });
        }}
        // Full baseline sync can run immediately after first connection, before
        // the user has opened the navigation panel. Keep its phase/progress
        // visible in the global status toast instead of hiding it in the sync
        // button tooltip.
        toastMessage={
          syncing
            ? `${t(locale, "syncInProgress")} · ${syncProgress ?? t(locale, "syncPreparing")}`
            : toastMessage
        }
        onDismissContextMenus={() => {
          setContextMenu(null);
          setTabMenu(null);
        }}
      >
        <TreePanel
          locale={locale}
          tree={tree.data ?? []}
          tabs={tabs}
          selected={selected}
          selectedPlacementId={selectedPlacementId}
          selectedPlacementIds={selectedPlacementIds}
          activeTabId={activeTabId}
          settingsOpen={settingsOpen}
          collapsed={treeCollapsed}
          creatingNote={createNote.isPending}
          onCreateNote={(parentId, type) => void createNewNote(parentId, type)}
          onSelectPlacement={handleSelectTreePlacement}
          onContextMenu={(placement, x, y) => {
            setTabMenu(null);
            setContextMenu({ placement, x, y });
          }}
          onMovePlacement={(placementIds, parentPlacementId, position) => {
            void client.movePlacements(placementIds, parentPlacementId, position).then(refreshTree);
          }}
          onResizePanel={resizeTreePanel}
          onToggleCollapse={() => setTreeCollapsed((collapsed) => !collapsed)}
          onOpenHistory={openHistory}
          onCloseHistory={() => closeTab("history")}
          onOpenSettings={openSettings}
          onOpenSearch={openSearch}
          onCloseSearch={() => closeTab("search")}
          onCloseSettings={() => closeTab("settings")}
          onOpenArchive={openArchive}
          onOpenGraph={openGraph}
          onCloseGraph={() => closeTab("graph")}
          onOpenAttachments={openAttachments}
          onCloseAttachments={() => closeTab("attachments")}
          protectedSession={protectedSession}
          onProtectedSessionToggle={handleProtectedSessionToggle}
          onOpenTodayNote={openTodayNote}
          syncing={syncing}
          syncState={syncState}
          lastSyncedAt={lastSyncedAt}
          syncItemCount={syncItemCount}
          lastSyncError={lastSyncError}
          syncConflictCount={syncConflicts.length}
          onShowSyncConflicts={() => setShowSyncConflicts(true)}
          onSync={() => { void flushAll().then(() => syncNow()); }}
          onNavigateHome={openNewTab}
          focusedPlacementId={focusedPlacementId}
          onFocusPlacement={setFocusedPlacementId}
          decryptedTitles={decryptedTitles}
        />
        {showInspector && !inspectorCollapsed && (
          <div
            className="inspector-resizer"
            role="separator"
            aria-label="Resize note information panel"
            aria-orientation="vertical"
            onPointerDown={resizeInspectorPanel}
          />
        )}
        <Suspense fallback={<div className="empty">{t(locale, "loading")}</div>}>
          <WorkspaceContent
            tabs={tabs}
            activeTabId={activeTabId}
            activeTab={activeTab}
            pinnedTabIds={pinnedTabIds}
            noteTitleForTab={noteTitleForTab}
            locale={locale}
            activateTab={activateTab}
            closeTab={closeTab}
            openNewTab={openNewTab}
            openSearch={openSearch}
            onReorder={moveTab}
            onTogglePin={togglePin}
            onTabContextMenu={(tabId, x, y) => {
              setContextMenu(null);
              setTabMenu({ tabId, x, y });
            }}
            noteBreadCrumb={noteBreadCrumb}
            selectedTrashed={Boolean(selectedTrashed)}
            noteData={note.data}
            restoreNote={restoreNote}
            showInspector={showInspector}
            inspectorCollapsed={inspectorCollapsed}
            onToggleInspector={toggleInspector}
            onToggleTree={toggleTree}
            toggleMarkdownView={toggleMarkdownView}
            markdownView={markdownView}
            protectedSession={protectedSession}
            onProtectedSessionToggle={handleProtectedSessionToggle}
            readingMode={readingMode}
            onToggleReadingMode={hasWindowControls ? undefined : toggleReadingMode}
            saveState={saveState}
            retrySave={retrySave}
            prepareInput={prepareInput}
            convertNote={convertNote}
            onViewRevisionHistory={() => setRevisionHistoryOpen(true)}
            activeEditor={activeEditor}
            editing={editing}
            onToggleEditing={toggleEditing}
            importMarkdown={importMarkdown}
            client={client}
            openSearchResult={openSearchResult}
            searchSnippet={searchSnippet}
            openNote={openNote}
            archivedNotes={archivedNotes}
            treeData={tree.data}
            treeIsLoading={tree.isLoading}
            archiveNote={archiveNote}
            history={history}
            attachments={attachments}
            purgeTrash={purgeTrash}
            setPurgeTrashConfirmation={setPurgeTrashConfirmation}
            settingsOpen={settingsOpen}
            onLocaleChange={(nextLocale) => set({ locale: nextLocale })}
            clearUnusedAttachments={clearUnusedAttachments}
            setClearUnusedAttachmentsConfirmation={setClearUnusedAttachmentsConfirmation}
            clearingExcessRevisions={clearingExcessRevisions}
            revisionCleanupMessage={revisionCleanupMessage}
            onClearExcessRevisions={clearExcessRevisions}
            maintainingDatabase={maintainingDatabase}
            databaseMaintenanceMessage={databaseMaintenanceMessage}
            databaseMaintenanceMessageTarget={databaseMaintenanceMessageTarget}
            protectedSessionTimeoutMinutes={Math.floor(protectedSession.timeoutMs / 60_000)}
            canChangeProtectedPassword={protectedSession.configured}
            onChangeProtectedPassword={() => setPasswordDialog("change")}
            testingSyncConnection={testingSyncConnection}
            syncConnectionMessage={syncConnectionMessage}
            onTestSyncConnection={testSyncConnection}
            canMigrateToEmptyServer={isDesktopApp && deviceAccess === "ready"}
            onMigrateToEmptyServer={() => setMigrationDialogOpen(true)}
            canOpenFrontendConsole={Boolean(window.ygdria?.openDevTools)}
            onOpenFrontendConsole={() => {
              void window.ygdria?.openDevTools?.();
            }}
            syncRunsAutomatically={isDesktopApp}
            canEditSyncServerUrl={Capacitor.isNativePlatform()}
            syncServerDisplayUrl={isDesktopApp ? desktopRemoteServerUrl : undefined}
            etapiAccessAvailable={isDesktopApp}
            onProtectedSessionTimeoutChange={handleProtectedSessionTimeoutChange}
            onMaintainDatabase={maintainDatabase}
            noteIsLoading={note.isLoading}
            childNotes={childNotes}
            childrenByParent={childrenByParent}
            session={session}
            autoSave={autoSave}
            saveTitle={saveTitle}
            openChildNote={openChildNote}
            onChildMore={(child, event) => {
              const { right, bottom } = event.currentTarget.getBoundingClientRect();
              setContextMenu(null);
              setTabMenu(null);
              setChildNoteMenu({ placement: child, x: right, y: bottom });
            }}
            onUnarchive={() =>
              note.data && archiveNote.mutate({ noteId: note.data.id, archived: false })
            }
            onEditorReady={handleEditorReady}
            documentScrollRef={documentScrollRef}
            onUploadError={(message) =>
              showToast(`${t(locale, "imageUploadFailed")}${message ? `: ${message}` : ""}`)
            }
            createNote={createNote}
            createNewNote={createNewNote}
            decryptedTitles={decryptedTitles}
          />
        </Suspense>
        <MobileTabBar
          locale={locale}
          treeOpen={!treeCollapsed}
          onToggleTree={toggleTree}
          searchActive={activeTabId === "search"}
          onToggleSearch={() => (activeTabId === "search" ? closeTab("search") : openSearch())}
          historyActive={activeTabId === "history"}
          onToggleHistory={() => (activeTabId === "history" ? closeTab("history") : openHistory())}
          archiveActive={activeTabId === "archive"}
          onToggleArchive={() => (activeTabId === "archive" ? closeTab("archive") : openArchive())}
          graphActive={activeTabId === "graph"}
          onToggleGraph={() => (activeTabId === "graph" ? closeTab("graph") : openGraph())}
          settingsActive={settingsOpen}
          onToggleSettings={() => (settingsOpen ? closeTab("settings") : openSettings())}
        />
        {showInspector &&
          (settingsOpen ? (
            <SettingsOutline locale={locale} />
          ) : (
            note.data && (
              <NoteInspector
                // Do not let the inspector issue a size request until the
                // tree placement and loaded note describe the same entity.
                // During a tab/note switch these two queries may settle in a
                // different render, which previously showed a transient size
                // from the previous placement.
                key={`${note.data.id}:${currentPlacement?.placementId ?? "pending"}`}
                note={note.data}
                tab={inspectorTab}
                onTabChange={setInspectorTab}
                visible={!inspectorCollapsed && !readingMode}
                documentScrollRef={documentScrollRef}
                editorReady={Boolean(activeEditor && !activeEditor.isDestroyed)}
                locked={Boolean(note.data.isProtected && !protectedSession.unlocked)}
                markdownView={markdownView}
                onNavigate={() => {
                  if (isPhoneLayout() || window.matchMedia("(max-width: 900px)").matches)
                    setInspectorCollapsed(true);
                }}
                placementId={
                  currentPlacement?.noteId === note.data.id
                    ? currentPlacement?.placementId
                    : undefined
                }
                client={client}
                locale={locale}
                editing={editing}
                openNote={openNote}
                openBacklink={(sourceId, occurrence) => {
                  const targetId = note.data.id;
                  openNote(sourceId, false, false, true);
                  backlinkRequest.current = { sourceId, targetId, occurrence };
                }}
              />
            )
          ))}
        {otherIssue && <button type="button" className="draft-alert"
          onClick={() => openNote(otherIssue, false, false, true)}>
          {t(locale, "unresolvedDraft")}
        </button>}
        {hasWindowControls && (
          <WindowControls>
            {toggleReadingMode && (
              <FocusModeButton locale={locale} active={readingMode} onToggle={toggleReadingMode} />
            )}
          </WindowControls>
        )}
        {contextMenu && (
          <div ref={contextMenuRef} className="context-menu-layer">
            <TreeContextMenu
              menu={contextMenu}
              tree={tree.data ?? []}
              selectedPlacementId={selectedPlacementId}
              selectedPlacementIds={selectedPlacementIds}
              treeClipboard={treeClipboard}
              locale={locale}
              onClose={() => setContextMenu(null)}
              onCreateChild={(parentId, type) => void createNewNote(parentId, type)}
              onArchive={(noteId, archived) => archiveNote.mutate({ noteId, archived })}
              onSetClipboard={setTreeClipboard}
              onDelete={setDeleteConfirmation}
              onPaste={pastePlacements}
              onExport={exportPlacements}
              onImport={openImportDialog}
              onOpenInNewTab={(placement) =>
                openNote(
                  placement.noteId,
                  Boolean(placement.isTrashed),
                  false,
                  true,
                  placement.placementId,
                )
              }
              onProtectSubtree={async (placement, protect) => {
                if (await flushAll()) await protectSubtree(placement.noteId, protect);
                else showToast(t(locale, "unresolvedDraft"));
              }}
              onFocus={(placement) => setFocusedPlacementId(placement.placementId)}
            />
          </div>
        )}
        {tabMenu && (
          <div ref={tabMenuRef} className="context-menu-layer">
            <TabContextMenu
              menu={tabMenu}
              tabs={tabs}
              pinnedTabIds={pinnedTabIds}
              closedTabs={closedTabs}
              locale={locale}
              hasWindowControls={hasWindowControls}
              onClose={() => setTabMenu(null)}
              onTogglePin={togglePin}
              onCloseTab={closeTab}
              onCloseTabs={closeTabs}
              onReopenClosedTab={reopenClosedTab}
              onOpenInNewWindow={openTabInNewWindow}
            />
          </div>
        )}
        {childNoteMenu && (
          <div ref={childNoteMenuRef} className="context-menu-layer">
            <ChildNoteMenu
              menu={childNoteMenu}
              locale={locale}
              onClose={() => setChildNoteMenu(null)}
              onOpenInNewTab={(placement) => openChildNote(placement, false, true)}
              onQuickEdit={(placement) => openChildNote(placement, true)}
              onOpenInNewWindow={openTabInNewWindow}
            />
          </div>
        )}
        {deleteConfirmation && (
          <DeleteNotesDialog
            placements={deleteConfirmation}
            locale={locale}
            onCancel={() => setDeleteConfirmation(null)}
            onConfirm={async () => {
              const placements = deleteConfirmation;
              setDeleteConfirmation(null);
              if (!(await flushAll())) return;
              void Promise.all(placements.map((item) => client.deletePlacement(item.placementId)))
                .then(() => {
                  const deletedNoteIds = new Set(placements.map((item) => item.noteId));
                  // A deleted note must not remain open in a workspace tab. Use
                  // force mode so a pinned tab cannot keep a stale document.
                  closeTabs(
                    tabs
                      .filter((tab) => tab.kind === "note" && deletedNoteIds.has(tab.noteId))
                      .map((tab) => tab.id),
                    true,
                  );
                  if (placements.some((item) => item.placementId === selectedPlacementId))
                    setSelectedPlacementId(undefined);
                  setSelectedPlacementIds(new Set());
                  refreshTree();
                })
                .catch((error) => console.error("Unable to delete notes", error));
            }}
          />
        )}
        {purgeTrashConfirmation && (
          <ConfirmationDialog
            title={t(locale, "purgeTrash")}
            message={t(locale, "purgeTrashConfirm")}
            cancelLabel={t(locale, "cancel")}
            confirmLabel={t(locale, "purgeTrash")}
            onCancel={() => setPurgeTrashConfirmation(false)}
            onConfirm={() => {
              setPurgeTrashConfirmation(false);
              purgeTrash.mutate();
            }}
          />
        )}
        {clearUnusedAttachmentsConfirmation && (
          <ConfirmationDialog
            title={t(locale, "clearUnusedAttachments")}
            message={t(locale, "clearUnusedAttachmentsConfirm")}
            cancelLabel={t(locale, "cancel")}
            confirmLabel={t(locale, "clearNow")}
            onCancel={() => setClearUnusedAttachmentsConfirmation(false)}
            onConfirm={() => {
              setClearUnusedAttachmentsConfirmation(false);
              clearUnusedAttachments.mutate();
            }}
          />
        )}
        {revisionHistoryOpen && note.data && (
          <RevisionHistoryDialog
            client={client}
            locale={locale}
            note={note.data}
            queryClient={queryClient}
            onClose={() => setRevisionHistoryOpen(false)}
          />
        )}
        {conflict && (
          <ConflictDialog
            client={client}
            locale={locale}
            conflict={conflict}
            onResolve={resolveConflict}
            onClose={() => resolveConflict("dismiss")}
          />
        )}
        {!isDesktopApp && deviceAccess === "ready" && connection.state === "offline" && (
          <ConnectionBanner locale={locale} retry={connection.retry} />
        )}
        <CommandPalette
          open={commandPaletteOpen}
          onClose={() => setCommandPaletteOpen(false)}
          locale={locale}
          client={client}
          openNote={openNote}
          onCreateNote={() => void createNewNote()}
          onOpenTodayNote={openTodayNote}
          onOpenSearch={openSearch}
          onOpenGraph={openGraph}
          onOpenHistory={openHistory}
          onOpenArchive={openArchive}
          onOpenAttachments={openAttachments}
          onOpenSettings={openSettings}
        />
        {pullDistancePx > 0 && (
          <div
            className={`pull-refresh-indicator ${pullDistancePx >= PULL_TRIGGER_PX ? "armed" : ""} ${pullRefreshing ? "refreshing" : ""}`}
            style={{ transform: `translate(-50%, ${Math.max(0, pullDistancePx - 40)}px)` }}
            aria-hidden={!pullRefreshing}
          >
            <span className="pull-refresh-spinner" />
            <span>
              {pullRefreshing
                ? t(locale, "pullToRefreshRefreshing")
                : pullDistancePx >= PULL_TRIGGER_PX
                  ? t(locale, "pullToRefreshArmed")
                  : t(locale, "pullToRefreshHint")}
            </span>
          </div>
        )}
        {showSyncConflicts && syncConflicts.length > 0 && remoteClient && (
          <SyncConflictsDialog
            conflicts={syncConflicts}
            client={client}
            remoteClient={remoteClient}
            locale={locale}
            onResolve={(noteId, resolution) => {
              removeSyncConflict(noteId, resolution);
              void queryClient.invalidateQueries({ queryKey: ["note", noteId] });
              void queryClient.invalidateQueries({ queryKey: ["tree"] });
              void queryClient.invalidateQueries({ queryKey: ["history"] });
              showToast(t(locale, "syncConflictResolved"));
            }}
            onClose={() => setShowSyncConflicts(false)}
          />
        )}
        {remoteReauthRequired && !passwordDialog && (
          <PasswordDialog
            mode="reauth"
            locale={locale}
            onCancel={() => {
              remoteReauthInProgressRef.current = false;
              setRemoteReauthRequired(false);
            }}
            onSubmit={reauthenticateRemote}
          />
        )}
        {passwordDialog && (
          <PasswordDialog
            mode={passwordDialog}
            locale={locale}
            onCancel={() => setPasswordDialog(null)}
            onSubmit={handlePasswordSubmit}
          />
        )}
        {migrationDialogOpen && (
          <MigrationToServerDialog
            locale={locale}
            onCancel={() => setMigrationDialogOpen(false)}
            onSubmit={migrateToEmptyServer}
          />
        )}
        <div
          className="tree-drawer-scrim"
          aria-hidden="true"
          onClick={() => setTreeCollapsed(true)}
        />
        {showInspector && (
          <div
            className="inspector-drawer-scrim"
            aria-hidden="true"
            onClick={() => setInspectorCollapsed(true)}
          />
        )}
      </WorkspaceLayout>
    </>
  );
}
