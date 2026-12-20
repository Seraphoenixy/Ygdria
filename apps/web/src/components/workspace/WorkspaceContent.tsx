import React, { Suspense, lazy, useCallback, type RefObject } from "react";
import { Capacitor } from "@capacitor/core";
import { SYSTEM_ROOT_NOTE_ID } from "@ygdria/shared";
import type { FocusTarget } from "../../hooks/useNotePosition";
import type { NoteWidthControl } from "../../hooks/useNoteWidth";
import type { SearchPreset } from "../../hooks/useWorkspaceTabs";
import type { useNoteDrafts, SaveState } from "../../hooks/useNoteDrafts";
import type { YgdriaClient } from "@ygdria/api-client";
import { ConfirmationDialog } from "../chrome/ConfirmationDialog";
import { t, type Locale } from "../../lib/i18n";
import type { TreePlacement, WorkspaceTab } from "../../types/workspace";
import type { BreadcrumbSegment } from "../chrome/Toolbar";
import { TabBar } from "../chrome/TabBar";
import { Toolbar } from "../chrome/Toolbar";
import { NewTabSearch } from "../../features/workspace/NewTabSearch";
import type { NoteContentData } from "../../features/note/NoteContent";
import type { ProtectedClientSession } from "../../lib/client-crypto";

// Feature pages are code-split: they are large, rarely on the critical path,
// and mobile clients pay for every byte over the network.
const loadNote = () => import("../../features/note/NoteContent");
const NoteContent = lazy(() => loadNote().then((m) => ({ default: m.NoteContent })));
const EditorToolbar = lazy(() =>
  import("@ygdria/editor").then((m) => ({ default: m.EditorToolbar })),
);
const SearchPage = lazy(() =>
  import("../../features/workspace/SearchPage").then((m) => ({ default: m.SearchPage })),
);
const ArchivedNotesPage = lazy(() =>
  import("../../features/workspace/pages").then((m) => ({ default: m.ArchivedNotesPage })),
);
const RecentHistory = lazy(() =>
  import("../../features/workspace/pages").then((m) => ({ default: m.RecentHistory })),
);
const AttachmentsView = lazy(() =>
  import("../../features/workspace/AttachmentsView").then((m) => ({ default: m.AttachmentsView })),
);
const GraphView = lazy(() =>
  import("../graph/GraphView").then((m) => ({ default: m.GraphView })),
);
const SettingsPage = lazy(() =>
  import("../../features/settings/SettingsPage").then((m) => ({ default: m.SettingsPage })),
);

export interface WorkspaceContentProps {
  phone: boolean;
  // Tab management
  tabs: WorkspaceTab[];
  activeTabId: string | undefined;
  activeTab: WorkspaceTab | undefined;
  pinnedTabIds: Set<string>;
  noteTitleForTab: (tab: WorkspaceTab) => string | undefined;
  locale: Locale;
  activateTab: (tab: WorkspaceTab) => void;
  closeTab: (tabId: string) => void;
  openNewTab: () => void;
  openSearch: (options?: SearchPreset & { replaceActiveNewTab?: boolean }) => void;
  searchPreset?: SearchPreset;
  focusedPlacementId?: string;
  onExitFocus: () => void;
  onTabContextMenu: (tabId: string, x: number, y: number) => void;
  onReorder: (dragId: string, dropId: string) => void;
  onTogglePin?: (tabId: string) => void;

  // Toolbar
  noteBreadCrumb: BreadcrumbSegment[];
  selectedTrashed: boolean;
  noteData: NoteContentData | undefined;
  noteWidth: NoteWidthControl;
  restoreNote: { isPending: boolean; mutate: (noteId: string) => void };
  showInspector: boolean;
  inspectorCollapsed: boolean;
  onToggleInspector: () => void;
  onToggleTree?: () => void;
  toggleMarkdownView?: () => void;
  markdownView: boolean;
  protectedSession?: { configured: boolean; unlocked: boolean };
  onProtectedSessionToggle?: () => void;
  readingMode?: boolean;
  onToggleReadingMode?: () => void;
  convertNote: { mutate: (type: "text" | "code") => void };
  onViewRevisionHistory: () => void;

  // Editor toolbar
  activeEditor: any;
  editing: boolean;
  onToggleEditing: (target?: FocusTarget) => void;
  saveState?: SaveState;
  retrySave: () => void;
  prepareInput: (commit: () => void) => void;
  importMarkdown?: () => void;

  // Search
  client: YgdriaClient;
  openSearchResult: (noteId: string, snippet?: string, placementId?: string) => void;
  searchSnippet?: string;
  openNote: (noteId: string, isTrashed?: boolean, editing?: boolean, openInNewTab?: boolean, placementId?: string) => void;

  // Archive
  archivedNotes: { data?: Array<{ id: string; title: string; archivedAt: number; updatedAt: string }>; isLoading: boolean };
  treeData: TreePlacement[] | undefined;
  /** True while the initial note-tree request is still in flight. */
  treeIsLoading: boolean;
  archiveNote: { mutate: (params: { noteId: string; archived: boolean }) => void };

  // History
  history: { data?: Array<{ id: string; title: string; path: string[]; updatedAt: string; isTrashed: boolean }>; isLoading: boolean };
  attachments: {
    data?: { attachments: import("../../features/workspace/AttachmentsView").AttachmentItem[]; unusedCount: number };
    isLoading: boolean;
  };
  purgeTrash: { isPending: boolean; mutate: () => void };
  setPurgeTrashConfirmation: (value: boolean) => void;

  // Settings
  settingsOpen: boolean;
  onLocaleChange: (nextLocale: Locale) => void;
  clearUnusedAttachments: { isPending: boolean; mutate: () => void };
  setClearUnusedAttachmentsConfirmation: (value: boolean) => void;
  clearingExcessRevisions: boolean;
  revisionCleanupMessage: string | undefined;
  onClearExcessRevisions: (limit: number) => void;
  maintainingDatabase: boolean;
  databaseMaintenanceMessage: string | undefined;
  databaseMaintenanceMessageTarget: "compact" | "fts";
  protectedSessionTimeoutMinutes: number;
  canChangeProtectedPassword: boolean;
  onChangeProtectedPassword: () => void;
  testingSyncConnection: boolean;
  syncConnectionMessage: string | undefined;
  onTestSyncConnection: (serverUrl: string, timeoutSeconds: number) => void;
  canMigrateToEmptyServer: boolean;
  onMigrateToEmptyServer: () => void;
  canOpenFrontendConsole: boolean;
  syncRunsAutomatically?: boolean;
  canEditSyncServerUrl?: boolean;
  /** Desktop only: remote URL tracked by the main process, shown read-only. */
  syncServerDisplayUrl?: string | null;
  etapiAccessAvailable?: boolean;
  onOpenFrontendConsole: () => void;
  onProtectedSessionTimeoutChange: (minutes: number) => void;
  onMaintainDatabase: (rebuildFts?: boolean) => void;

  // Note content
  noteIsLoading: boolean;
  childNotes: TreePlacement[];
  session: ProtectedClientSession;
  autoSave: ReturnType<typeof useNoteDrafts>["autoSave"];
  saveTitle: { mutate: (nextTitle: string) => void };
  openChildNote: (placement: TreePlacement, nextEditing?: boolean, openInNewTab?: boolean) => void;
  onChildMore: (child: TreePlacement, event: React.MouseEvent<HTMLElement>) => void;
  onUnarchive: () => void;
  onEditorReady: (editor: any) => void;
  documentScrollRef: RefObject<HTMLDivElement | null>;
  onUploadError?: (message: string) => void;

  // Empty / create
  createNote: { isPending: boolean };
  createNewNote: () => Promise<void>;
  decryptedTitles: Map<string, string>;
}

export function WorkspaceContent({
  phone,
  tabs,
  activeTabId,
  activeTab,
  pinnedTabIds,
  noteTitleForTab,
  locale,
  activateTab,
  closeTab,
  openNewTab,
  openSearch,
  searchPreset,
  focusedPlacementId,
  onExitFocus,
  onTabContextMenu,
  onReorder,
  onTogglePin,
  noteBreadCrumb,
  selectedTrashed,
  noteData,
  noteWidth,
  restoreNote,
  showInspector,
  inspectorCollapsed,
  onToggleInspector,
  onToggleTree,
  toggleMarkdownView,
  markdownView,
  protectedSession,
  onProtectedSessionToggle,
  readingMode,
  onToggleReadingMode,
  convertNote,
  onViewRevisionHistory,
  activeEditor,
  editing,
  onToggleEditing,
  saveState,
  retrySave,
  prepareInput,
  importMarkdown,
  client,
  openSearchResult,
  searchSnippet,
  openNote,
  archivedNotes,
  treeData,
  treeIsLoading,
  archiveNote,
  history,
  attachments,
  purgeTrash,
  setPurgeTrashConfirmation,
  settingsOpen,
  onLocaleChange,
  clearUnusedAttachments,
  setClearUnusedAttachmentsConfirmation,
  clearingExcessRevisions,
  revisionCleanupMessage,
  onClearExcessRevisions,
  maintainingDatabase,
  databaseMaintenanceMessage,
  databaseMaintenanceMessageTarget,
  protectedSessionTimeoutMinutes,
  canChangeProtectedPassword,
  onChangeProtectedPassword,
  testingSyncConnection,
  syncConnectionMessage,
  onTestSyncConnection,
  canMigrateToEmptyServer,
  onMigrateToEmptyServer,
  canOpenFrontendConsole,
  syncRunsAutomatically,
  canEditSyncServerUrl,
  syncServerDisplayUrl,
  etapiAccessAvailable,
  onOpenFrontendConsole,
  onProtectedSessionTimeoutChange,
  onMaintainDatabase,
  noteIsLoading,
  childNotes,
  session,
  autoSave,
  saveTitle,
  openChildNote,
  onChildMore,
  onUnarchive,
  onEditorReady,
  documentScrollRef,
  onUploadError,
  createNote,
  createNewNote,
  decryptedTitles,
}: WorkspaceContentProps) {
  const [convertTarget, setConvertTarget] = React.useState<string>();
  React.useEffect(() => {
    if (activeTab?.kind === "note" && noteIsLoading) void loadNote().catch(() => {});
  }, [activeTab?.kind, noteIsLoading]);
  React.useEffect(() => setConvertTarget(undefined), [activeTabId, noteData?.type]);
  // Toolbar image insertion: upload through the by-hash endpoint so images
  // stay attachments instead of inline base64 blobs. Camera capture reuses
  // the same path on the native shell; protected notes never accept inserts.
  const toolbarUploadImage = useCallback(
    async (file: File) => {
      if (!noteData || noteData.isProtected) throw new Error("no target note");
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
      const hash = `sha256:${Array.from(digest, (part) => part.toString(16).padStart(2, "0")).join("")}`;
      const result = await client.uploadAttachmentByHash(hash, noteData.id, file.name, file);
      return result.url;
    },
    [client, noteData],
  );
  const toolbarCaptureImage = useCallback(async (): Promise<File | null> => {
    if (!Capacitor.isNativePlatform()) return null;
    const { Camera, CameraResultType, CameraSource } = await import("@capacitor/camera");
    const photo = await Camera.getPhoto({
      resultType: CameraResultType.Uri,
      source: CameraSource.Prompt,
      quality: 85,
    });
    if (!photo.webPath) return null;
    const response = await fetch(photo.webPath);
    const blob = await response.blob();
    return new File([blob], `photo-${Date.now()}.jpg`, { type: blob.type || "image/jpeg" });
  }, []);

  const editableNote = noteData && noteData.id !== SYSTEM_ROOT_NOTE_ID && !selectedTrashed &&
    (!noteData.isProtected || protectedSession?.unlocked);
  const canEdit = editableNote && activeEditor && !activeEditor.isDestroyed;
  const tabBar = <TabBar
        phone={phone}
        tabs={tabs}
        activeTabId={activeTabId}
        pinnedTabIds={pinnedTabIds}
        noteTitleForTab={noteTitleForTab}
        locale={locale}
        onActivate={activateTab}
        onClose={closeTab}
        onNewTab={openNewTab}
        onContextMenu={onTabContextMenu}
        onReorder={onReorder}
        onTogglePin={onTogglePin}
      />;
  return (
    <section className={`content${editing ? " is-editing" : ""}`}>
      {!phone && tabBar}
      <Toolbar
        mobileTabs={phone ? tabBar : undefined}
        breadcrumb={noteBreadCrumb}
        isTrashed={selectedTrashed}
        hasNote={Boolean(noteData)}
        locale={locale}
        onNavigateHome={openNewTab}
        onNavigateNote={(noteId) => openNote(noteId, false, false)}
        onRestore={() => noteData && restoreNote.mutate(noteData.id)}
        isRestoring={restoreNote.isPending}
        showInspector={showInspector}
        inspectorCollapsed={inspectorCollapsed}
        onToggleInspector={onToggleInspector}
        onToggleTree={phone ? onToggleTree : undefined}
        noteType={noteData?.type}
        noteWidth={
          noteData &&
          noteData.type !== "code" &&
          !markdownView &&
          (!noteData.isProtected || protectedSession?.unlocked)
            ? noteWidth
            : undefined
        }
        canConvertNote={Boolean(
          noteData && !selectedTrashed && !noteData.isProtected,
        )}
        onConvertNote={() => {
          if (noteData?.type === "code") convertNote.mutate("text");
          else if (noteData) setConvertTarget(noteData.id);
        }}
        canViewRevisionHistory={Boolean(
          noteData && !selectedTrashed && !noteData.isProtected,
        )}
        onViewRevisionHistory={onViewRevisionHistory}
        onToggleMarkdownView={
          noteData?.type === "text" && !noteData.isProtected && !selectedTrashed && editing ? toggleMarkdownView : undefined
        }
        markdownView={markdownView}
        protectedSession={protectedSession}
        onProtectedSessionToggle={onProtectedSessionToggle}
        readingMode={readingMode}
        onToggleReadingMode={onToggleReadingMode}
        editing={editing}
        onToggleEditing={canEdit ? () => onToggleEditing() : undefined}
        saveState={saveState}
        retrySave={retrySave}
      />
      {convertTarget && noteData?.id === convertTarget && noteData.type === "text" &&
        !selectedTrashed && !noteData.isProtected && (
        <ConfirmationDialog
          title={t(locale, "convertToCodeNote")}
          message={t(locale, "convertToCodeWarning")}
          cancelLabel={t(locale, "cancel")}
          confirmLabel={t(locale, "convertToCodeNote")}
          onCancel={() => setConvertTarget(undefined)}
          onConfirm={() => {
            setConvertTarget(undefined);
            convertNote.mutate("code");
          }}
        />
      )}
      {editableNote && !markdownView && noteData?.type === "text" && (
        <Suspense fallback={null}>
          <EditorToolbar
            editor={activeEditor?.schema.nodes.paragraph ? activeEditor : null}
            locale={locale}
            editing={Boolean(canEdit && editing)}
            onImportMarkdown={importMarkdown}
            onUploadImage={noteData.isProtected ? undefined : toolbarUploadImage}
            onCaptureImage={noteData.isProtected ? undefined : toolbarCaptureImage}
          />
        </Suspense>
      )}
      {tabs.some((tab) => tab.id === "search") && (
        <div className="document-scroll" data-tab-id="search" hidden={activeTabId !== "search"}>
          <Suspense fallback={<PageSuspenseFallback />}>
            <SearchPage
              client={client}
              locale={locale}
              isActive={activeTabId === "search"}
              onOpenNote={openSearchResult}
              preset={searchPreset}
              tree={treeData}
              focusedPlacementId={focusedPlacementId}
              onExitFocus={onExitFocus}
            />
          </Suspense>
        </div>
      )}
      {activeTabId === "search" ? null : activeTabId === "archive" ? (
        <div className="document-scroll" data-tab-id="archive">
          <Suspense fallback={<PageSuspenseFallback />}>
            <ArchivedNotesPage
              items={archivedNotes.data ?? []}
              placements={treeData ?? []}
              loading={archivedNotes.isLoading}
              locale={locale}
              onOpen={(id) => openNote(id)}
              onUnarchive={(id) => archiveNote.mutate({ noteId: id, archived: false })}
            />
          </Suspense>
        </div>
      ) : activeTabId === "history" ? (
        <div className="document-scroll" data-tab-id="history">
          <Suspense fallback={<PageSuspenseFallback />}>
            <RecentHistory
              items={history.data ?? []}
              loading={history.isLoading}
              locale={locale}
              restoringNoteId={restoreNote.isPending ? (restoreNote as any).variables : undefined}
              purgingTrash={purgeTrash.isPending}
              onOpen={openNote as any}
              onRestore={(noteId) => restoreNote.mutate(noteId)}
              onPurgeTrash={() => setPurgeTrashConfirmation(true)}
            />
          </Suspense>
        </div>
      ) : activeTabId === "attachments" ? (
        <div className="document-scroll" data-tab-id="attachments">
          <Suspense fallback={<PageSuspenseFallback />}>
            <AttachmentsView
              data={attachments.data}
              isLoading={attachments.isLoading}
              locale={locale}
              onOpenNote={(noteId) => openNote(noteId)}
              onClearUnusedAttachments={() => setClearUnusedAttachmentsConfirmation(true)}
              clearingUnusedAttachments={clearUnusedAttachments.isPending}
              onDownloadAttachment={(hash) => client.downloadAttachmentByHash(hash)}
            />
          </Suspense>
        </div>
      ) : activeTabId === "graph" ? (
        <div className="document-scroll graph-scroll" data-tab-id="graph">
          <Suspense fallback={<PageSuspenseFallback />}>
            <GraphView
              client={client}
              locale={locale}
              onOpenNote={(noteId, placementId) => openNote(noteId, false, false, false, placementId)}
            />
          </Suspense>
        </div>
      ) : settingsOpen ? (
        <div className="document-scroll" data-tab-id="settings">
          <Suspense fallback={<PageSuspenseFallback />}>
          <SettingsPage
            locale={locale}
            onLocaleChange={onLocaleChange}
            purgingTrash={purgeTrash.isPending}
            onPurgeTrash={() => setPurgeTrashConfirmation(true)}
            clearingUnusedAttachments={clearUnusedAttachments.isPending}
            onClearUnusedAttachments={() => setClearUnusedAttachmentsConfirmation(true)}
            clearingExcessRevisions={clearingExcessRevisions}
            revisionCleanupMessage={revisionCleanupMessage}
            onClearExcessRevisions={onClearExcessRevisions}
            maintainingDatabase={maintainingDatabase}
            databaseMaintenanceMessage={databaseMaintenanceMessage}
            databaseMaintenanceMessageTarget={databaseMaintenanceMessageTarget}
            protectedSessionTimeoutMinutes={protectedSessionTimeoutMinutes}
            canChangeProtectedPassword={canChangeProtectedPassword}
            onChangeProtectedPassword={onChangeProtectedPassword}
            testingSyncConnection={testingSyncConnection}
            syncConnectionMessage={syncConnectionMessage}
            onTestSyncConnection={onTestSyncConnection}
            canMigrateToEmptyServer={canMigrateToEmptyServer}
            onMigrateToEmptyServer={onMigrateToEmptyServer}
            canOpenFrontendConsole={canOpenFrontendConsole}
            onOpenFrontendConsole={onOpenFrontendConsole}
            syncRunsAutomatically={syncRunsAutomatically}
            canEditSyncServerUrl={canEditSyncServerUrl}
            syncServerDisplayUrl={syncServerDisplayUrl}
            etapiAccessAvailable={etapiAccessAvailable}
            client={client}
            onProtectedSessionTimeoutChange={onProtectedSessionTimeoutChange}
            onMaintainDatabase={onMaintainDatabase}
          />
          </Suspense>
        </div>
      ) : activeTab?.kind === "new" ? (
        <div className="document-scroll" data-tab-id={activeTab.id}>
          <NewTabSearch
            focusedPlacementId={focusedPlacementId}
            treeData={treeData}
            loading={treeIsLoading}
            locale={locale}
            decryptedTitles={decryptedTitles}
            openNote={openNote}
            createNewNote={createNewNote}
            creatingNote={createNote.isPending}
            client={client}
            onOpenTagSearch={(tag) => openSearch({ replaceActiveNewTab: true, tag })}
          />
        </div>
      ) : noteIsLoading ? (
        <div className="document-scroll" data-tab-id={activeTabId}>
          <div className="empty">Loading...</div>
        </div>
      ) : noteData ? (
        <div
          ref={documentScrollRef}
          className="document-scroll"
          data-tab-id={activeTabId}
          data-note-width={noteWidth.value}
        >
          <Suspense fallback={<PageSuspenseFallback />}>
            <NoteContent
              key={noteData.id}
              note={noteData}
              onEnterEdit={canEdit ? onToggleEditing : undefined}
              prepareInput={prepareInput}
              searchSnippet={activeTab?.kind === "note" && activeTab.noteId === noteData.id ? searchSnippet : undefined}
              editing={editing}
              isTrashed={selectedTrashed}
              locale={locale}
              childNotes={childNotes}
              tree={treeData}
              client={client}
              session={session}
              onSaveContent={autoSave}
              onSaveTitle={(nextTitle) => saveTitle.mutate(nextTitle)}
              onOpenChild={openChildNote}
              onNavigateNote={(noteId) => openNote(noteId, false, false)}
              onChildMore={onChildMore}
              onUnarchive={onUnarchive}
              onEditorReady={onEditorReady}
              markdownView={markdownView}
              onUnlock={onProtectedSessionToggle}
              onUploadError={onUploadError}
            />
          </Suspense>
        </div>
      ) : (
        <div className="document-scroll" data-tab-id={activeTabId}>
          <NewTabSearch
            focusedPlacementId={focusedPlacementId}
            treeData={treeData}
            loading={treeIsLoading}
            locale={locale}
            decryptedTitles={decryptedTitles}
            openNote={openNote}
            createNewNote={createNewNote}
            creatingNote={createNote.isPending}
            client={client}
            onOpenTagSearch={(tag) => openSearch({ replaceActiveNewTab: true, tag })}
          />
        </div>
      )}
    </section>
  );
}

/** Keeps the scrolling tab container sized while a split page chunk loads. */
function PageSuspenseFallback() {
  return <div className="empty" />;
}
