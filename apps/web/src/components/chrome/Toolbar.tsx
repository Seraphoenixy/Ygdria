import React, { useEffect, useRef, useState } from "react";
import { EDITOR_OPEN_SEARCH_EVENT } from "@ygdria/editor/reading";
import {
  Check,
  Search,
  Ellipsis,
  FileCode2,
  FileText,
  History,
  Home,
  Lock,
  Maximize2,
  Menu,
  PanelRight,
  Pencil,
  RotateCcw,
  Unlock,
} from "lucide-react";
import { MobileSheet } from "./MobileSheet";
import type { SaveState } from "../../hooks/useNoteDrafts";
import type { NoteWidthControl } from "../../hooks/useNoteWidth";
import { t, type Locale } from "../../lib/i18n";
import { FocusModeButton } from "./FocusModeButton";

type BreadcrumbSegment =
  | { type: "root"; placementId: string; noteId: string; title: string }
  | { type: "page"; title: string }
  | { type: "note"; placementId: string; noteId: string; title: string };

type ToolbarProps = {
  mobileTabs?: React.ReactNode;
  breadcrumb: BreadcrumbSegment[];
  isTrashed: boolean;
  hasNote: boolean;
  locale: Locale;
  onNavigateHome: () => void;
  onNavigateNote: (noteId: string) => void;
  onRestore: () => void;
  isRestoring?: boolean;
  showInspector?: boolean;
  inspectorCollapsed?: boolean;
  onToggleInspector?: () => void;
  onToggleTree?: () => void;
  noteType?: "text" | "code";
  noteWidth?: NoteWidthControl;
  canConvertNote?: boolean;
  onConvertNote?: () => void;
  canViewRevisionHistory?: boolean;
  onViewRevisionHistory?: () => void;
  onToggleMarkdownView?: () => void;
  markdownView?: boolean;
  protectedSession?: { configured: boolean; unlocked: boolean };
  onProtectedSessionToggle?: () => void;
  readingMode?: boolean;
  onToggleReadingMode?: () => void;
  editing?: boolean;
  onToggleEditing?: () => void;
  saveState?: SaveState;
  retrySave?: () => void;
};

export function Toolbar({
  mobileTabs,
  breadcrumb,
  isTrashed,
  hasNote,
  locale,
  onNavigateHome,
  onNavigateNote,
  onRestore,
  isRestoring,
  showInspector,
  inspectorCollapsed,
  onToggleInspector,
  onToggleTree,
  noteType,
  noteWidth,
  canConvertNote,
  onConvertNote,
  canViewRevisionHistory,
  onViewRevisionHistory,
  onToggleMarkdownView,
  markdownView,
  protectedSession,
  onProtectedSessionToggle,
  readingMode,
  onToggleReadingMode,
  editing,
  onToggleEditing,
  saveState,
  retrySave,
}: ToolbarProps) {
  const [moreOpen, setMoreOpen] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const convertLabel = t(locale, noteType === "code" ? "convertToTextNote" : "convertToCodeNote");

  useEffect(() => {
    if (!moreOpen || mobileTabs) return;
    const closeOnOutsidePointerDown = (event: PointerEvent) => {
      if (!moreMenuRef.current?.contains(event.target as Node)) setMoreOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setMoreOpen(false);
      }
    };
    document.addEventListener("pointerdown", closeOnOutsidePointerDown);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOnOutsidePointerDown);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [moreOpen, mobileTabs]);

  return (
    <header className="note-toolbar">
      {onToggleTree && (
        <button
          type="button"
          className="toolbar-icon mobile-tree-toggle"
          title={t(locale, "openNoteTree")}
          aria-label={t(locale, "openNoteTree")}
          onClick={onToggleTree}
        >
          <Menu size={18} />
        </button>
      )}
      <div className="crumb">
        {mobileTabs && !breadcrumb.some((segment) => segment.type !== "root") && (
          <span className="crumb-current">{t(locale, "mobileHome")}</span>
        )}
        {breadcrumb.map((segment, index) => {
          const isLast = index === breadcrumb.length - 1;
          return (
            <React.Fragment key={segment.type === "page" ? `page-${index}` : segment.placementId}>
              {index > 0 && <span className="crumb-separator">&gt;</span>}
              {segment.type === "root" ? (
                <button
                  className="crumb-link crumb-root"
                  onClick={onNavigateHome}
                  title={segment.title}
                >
                  <Home size={14} />
                </button>
              ) : segment.type === "page" || isLast ? (
                <span className="crumb-current">{segment.title}</span>
              ) : (
                <button
                  className="crumb-link"
                  onClick={() => onNavigateNote(segment.noteId)}
                  title={segment.title}
                >
                  {segment.title}
                </button>
              )}
            </React.Fragment>
          );
        })}
      </div>
      <div className="toolbar-actions">
        {saveState && (
          <span className={`note-save-state is-${saveState}`} role="status">
            {saveState === "failed" || saveState === "conflict" ? (
              <button type="button" onClick={retrySave}>
                {t(locale, saveState === "failed" ? "retrySave" : "reviewConflict")}
              </button>
            ) : (
              t(locale, saveState === "pending" ? "pendingSave" : saveState)
            )}
          </span>
        )}
        {!mobileTabs && onToggleMarkdownView && (
          <button
            type="button"
            className="toolbar-icon toolbar-markdown-toggle"
            title={t(locale, markdownView ? "richTextView" : "markdownView")}
            aria-label={t(locale, markdownView ? "richTextView" : "markdownView")}
            aria-pressed={markdownView}
            onClick={onToggleMarkdownView}
          >
            <FileCode2 size={18} />
          </button>
        )}
        {onToggleEditing && (
          <button
            type="button"
            className="note-mode-action"
            onClick={onToggleEditing}
            aria-label={t(locale, editing ? "finishEditing" : "edit")}
            aria-keyshortcuts="Control+E Meta+E"
            title={t(locale, editing ? "finishEditing" : "edit")}
          >
            {editing ? <Check size={15} /> : <Pencil size={15} />}
            <span aria-hidden={!!editing}>{t(locale, "edit")}</span>
            <span aria-hidden={!editing}>{t(locale, "finishEditing")}</span>
          </button>
        )}
        {onToggleReadingMode && (!mobileTabs || readingMode) && (
          <FocusModeButton locale={locale} active={readingMode} onToggle={onToggleReadingMode} />
        )}
        {hasNote && isTrashed && (
          <button onClick={onRestore} disabled={isRestoring}>
            <RotateCcw size={17} /> {t(locale, "restoreNote")}
          </button>
        )}
        {!readingMode && mobileTabs}
        {(noteWidth ||
          (canConvertNote && onConvertNote) ||
          (canViewRevisionHistory && onViewRevisionHistory) ||
          (onProtectedSessionToggle && !mobileTabs) ||
          (mobileTabs && hasNote)) && (
          <div ref={moreMenuRef} className="toolbar-more">
            <button
              type="button"
              className="toolbar-icon toolbar-more-trigger"
              title={t(locale, "moreActions")}
              aria-label={t(locale, "moreActions")}
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((open) => !open)}
            >
              <Ellipsis size={18} />
            </button>
            {moreOpen && (
              <NoteActions mobile={!!mobileTabs} locale={locale} onClose={() => setMoreOpen(false)}>
                {noteWidth && (
                  <div
                    className="note-width-options"
                    role="group"
                    aria-label={t(locale, "noteWidth")}
                  >
                    <span aria-hidden="true">{t(locale, "noteWidth")}</span>
                    {(["auto", "full"] as const).map((width) => (
                      <button
                        key={width}
                        type="button"
                        role="menuitemradio"
                        aria-checked={noteWidth.value === width}
                        value={width}
                        onClick={() => {
                          noteWidth.onChange(width);
                          setMoreOpen(false);
                        }}
                      >
                        {t(locale, width === "auto" ? "noteWidthAuto" : "noteWidthFull")}
                      </button>
                    ))}
                  </div>
                )}
                {mobileTabs && onToggleReadingMode && hasNote && !readingMode && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreOpen(false);
                      onToggleReadingMode();
                    }}
                  >
                    <Maximize2 size={18} />
                    {t(locale, "readingMode")}
                  </button>
                )}
                {mobileTabs && onToggleMarkdownView && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreOpen(false);
                      onToggleMarkdownView();
                    }}
                  >
                    <FileCode2 size={18} />
                    {t(locale, markdownView ? "richTextView" : "markdownView")}
                  </button>
                )}
                {(noteType === "code" || mobileTabs) && onToggleEditing && (
                  <button
                    role="menuitem"
                    onClick={() => {
                      setMoreOpen(false);
                      window.dispatchEvent(new CustomEvent(EDITOR_OPEN_SEARCH_EVENT));
                    }}
                  >
                    <Search size={16} /> <span>{t(locale, "findReplace")}</span>
                  </button>
                )}
                {canViewRevisionHistory && onViewRevisionHistory && (
                  <button
                    role="menuitem"
                    onClick={() => {
                      onViewRevisionHistory();
                      setMoreOpen(false);
                    }}
                  >
                    <History size={16} /> <span>{t(locale, "viewRevisionHistory")}</span>
                  </button>
                )}
                {canConvertNote && onConvertNote && (
                  <button
                    role="menuitem"
                    onClick={() => {
                      onConvertNote();
                      setMoreOpen(false);
                    }}
                  >
                    {noteType === "code" ? <FileText size={16} /> : <FileCode2 size={16} />}{" "}
                    <span>{convertLabel}</span>
                  </button>
                )}
                {onProtectedSessionToggle && (
                  <button
                    role="menuitem"
                    onClick={() => {
                      onProtectedSessionToggle();
                      setMoreOpen(false);
                    }}
                  >
                    {protectedSession?.unlocked ? <Unlock size={16} /> : <Lock size={16} />}{" "}
                    <span>
                      {protectedSession?.unlocked
                        ? t(locale, "lockProtectedSession")
                        : protectedSession?.configured
                          ? t(locale, "unlockProtectedSession")
                          : t(locale, "setupProtectedSession")}
                    </span>
                  </button>
                )}
              </NoteActions>
            )}
          </div>
        )}
        {showInspector && onToggleInspector && (
          <button
            type="button"
            className="toolbar-icon inspector-toolbar-toggle"
            title={t(locale, inspectorCollapsed ? "inspectorExpand" : "inspectorCollapse")}
            aria-label={t(locale, inspectorCollapsed ? "inspectorExpand" : "inspectorCollapse")}
            onClick={onToggleInspector}
          >
            <PanelRight size={18} />
          </button>
        )}
      </div>
    </header>
  );
}

export type { BreadcrumbSegment };

function NoteActions({
  mobile,
  locale,
  onClose,
  children,
}: {
  mobile: boolean;
  locale: Locale;
  onClose: () => void;
  children: React.ReactNode;
}) {
  if (!mobile)
    return (
      <div className="action-menu toolbar-more-menu" role="menu">
        {children}
      </div>
    );
  return (
    <MobileSheet title={t(locale, "mobileNoteActions")} locale={locale} onClose={onClose}>
      <div role="menu" className="mobile-sheet-menu">
        {children}
      </div>
    </MobileSheet>
  );
}
