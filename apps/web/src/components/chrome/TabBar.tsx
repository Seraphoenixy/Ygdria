import React, { useEffect, useRef, useState } from "react";
import { MobileSheet } from "./MobileSheet";
import {
  Plus,
  Settings,
  Search,
  History,
  Archive,
  FileText,
  Paperclip,
  Network,
  PinOff,
  Ellipsis,
  Pin,
  X,
} from "lucide-react";
import { t, type Locale } from "../../lib/i18n";
import type { WorkspaceTab } from "../../types/workspace";

type TabBarProps = {
  phone?: boolean;
  tabs: WorkspaceTab[];
  activeTabId?: string;
  pinnedTabIds: Set<string>;
  /** Resolve each note tab independently; inactive tabs must not reuse the active note title. */
  noteTitleForTab: (tab: Extract<WorkspaceTab, { kind: "note" }>) => string | undefined;
  locale: Locale;
  onActivate: (tab: WorkspaceTab) => void;
  onClose: (tabId: string) => void;
  onNewTab: () => void;
  onContextMenu: (tabId: string, x: number, y: number) => void;
  onReorder: (dragId: string, dropId: string) => void;
  onTogglePin?: (tabId: string) => void;
};

export function TabBar({
  phone,
  tabs,
  activeTabId,
  pinnedTabIds,
  noteTitleForTab,
  locale,
  onActivate,
  onClose,
  onNewTab,
  onContextMenu,
  onReorder,
  onTogglePin,
}: TabBarProps) {
  const [dragId, setDragId] = useState<string>();
  const [overId, setOverId] = useState<string>();
  const activeTabRef = useRef<HTMLDivElement>(null);
  const [switching, setSwitching] = useState(false);

  useEffect(() => {
    activeTabRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTabId, tabs.length, switching]);

  const titleFor = (tab: WorkspaceTab) => {
    if (tab.kind === "note") return noteTitleForTab(tab) ?? t(locale, "newTab");
    const keys = {
      settings: "settingsTitle",
      search: "searchTitle",
      history: "recentChanges",
      archive: "archivedNotes",
      attachments: "attachments",
      graph: "graphView",
      new: "newTab",
    } as const;
    return t(locale, keys[tab.kind]);
  };

  if (phone)
    return (
      <>
        <button
          type="button"
          className="mobile-tabs-trigger"
          aria-haspopup={tabs.length ? "dialog" : undefined}
          aria-label={
            tabs.length
              ? t(locale, "mobileTabsCount", { count: String(tabs.length) })
              : t(locale, "newTab")
          }
          aria-expanded={tabs.length ? switching : undefined}
          onClick={() => (tabs.length ? setSwitching(true) : onNewTab())}
        >
          {tabs.length === 0 ? (
            <Plus size={22} />
          ) : (
            <span>{tabs.length > 99 ? "99+" : tabs.length}</span>
          )}
        </button>
        {switching && (
          <MobileSheet
            locale={locale}
            title={t(locale, "mobileTabs")}
            onClose={() => setSwitching(false)}
          >
            <button
              className="mobile-sheet-action"
              type="button"
              onClick={() => {
                setSwitching(false);
                onNewTab();
              }}
            >
              <Plus size={20} />
              {t(locale, "newTab")}
            </button>
            {tabs.map((tab) => {
              const pinned = pinnedTabIds.has(tab.id);
              return (
                <div
                  key={tab.id}
                  ref={activeTabId === tab.id ? activeTabRef : undefined}
                  className="mobile-tab-row"
                >
                  <button
                    type="button"
                    aria-current={activeTabId === tab.id ? "page" : undefined}
                    onClick={() => {
                      setSwitching(false);
                      onActivate(tab);
                    }}
                  >
                    {pinned ? <Pin size={17} /> : <FileText size={17} />}
                    <span>{titleFor(tab)}</span>
                  </button>
                  <button
                    type="button"
                    aria-label={t(locale, "mobileTabActions")}
                    onClick={(event) => {
                      setSwitching(false);
                      onContextMenu(tab.id, event.clientX, event.clientY);
                    }}
                  >
                    <Ellipsis size={20} />
                  </button>
                  <button
                    type="button"
                    aria-label={t(locale, pinned ? "unpinTab" : "closeTab")}
                    onClick={() => {
                      if (pinned) onTogglePin?.(tab.id);
                      else {
                        if (tabs.length === 1) setSwitching(false);
                        onClose(tab.id);
                      }
                    }}
                  >
                    {pinned ? <PinOff size={18} /> : <X size={20} />}
                  </button>
                </div>
              );
            })}
          </MobileSheet>
        )}
      </>
    );

  return (
    <div className="note-tabs" role="tablist" aria-label={t(locale, "notes")}>
      <div
        className="note-tabs-list"
        style={
          {
            "--tab-count": tabs.length,
            "--tab-list-width": `${tabs.length * 180}px`,
          } as React.CSSProperties
        }
      >
        {tabs.map((tab) => {
          const tabTitle = titleFor(tab);
          return (
            <div
              className={`note-tab ${activeTabId === tab.id ? "active" : ""} ${dragId === tab.id ? "dragging" : ""} ${overId === tab.id && dragId && dragId !== tab.id ? "drop-target" : ""}`}
              key={tab.id}
              ref={activeTabId === tab.id ? activeTabRef : undefined}
              role="tab"
              aria-selected={activeTabId === tab.id}
              tabIndex={0}
              draggable
              onClick={() => onActivate(tab)}
              onKeyDown={(event) => event.key === "Enter" && onActivate(tab)}
              onContextMenu={(event) => {
                event.preventDefault();
                onContextMenu(tab.id, event.clientX, event.clientY);
              }}
              onDragStart={(event) => {
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData("text/plain", tab.id);
                setDragId(tab.id);
              }}
              onDragOver={(event) => {
                if (!dragId || dragId === tab.id) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                if (overId !== tab.id) setOverId(tab.id);
              }}
              onDrop={(event) => {
                event.preventDefault();
                if (dragId) onReorder(dragId, tab.id);
                setDragId(undefined);
                setOverId(undefined);
              }}
              onDragEnd={() => {
                setDragId(undefined);
                setOverId(undefined);
              }}
            >
              {tab.kind === "settings" ? (
                <Settings size={16} />
              ) : tab.kind === "search" ? (
                <Search size={16} />
              ) : tab.kind === "history" ? (
                <History size={16} />
              ) : tab.kind === "archive" ? (
                <Archive size={16} />
              ) : tab.kind === "attachments" ? (
                <Paperclip size={16} />
              ) : tab.kind === "graph" ? (
                <Network size={16} />
              ) : (
                <FileText size={16} />
              )}
              <span>{tabTitle}</span>
              {pinnedTabIds.has(tab.id) ? (
                <button
                  className="note-tab-close"
                  aria-label={t(locale, "unpinTab")}
                  onClick={(event) => {
                    event.stopPropagation();
                    onTogglePin?.(tab.id);
                  }}
                >
                  <PinOff size={14} />
                </button>
              ) : (
                <button
                  className="note-tab-close"
                  aria-label={t(locale, "closeTab")}
                  onClick={(event) => {
                    event.stopPropagation();
                    onClose(tab.id);
                  }}
                >
                  <X size={14} />
                </button>
              )}
            </div>
          );
        })}
      </div>
      <button
        className="note-tab-new"
        aria-label={t(locale, "newTab")}
        title={t(locale, "newTab")}
        onClick={onNewTab}
      >
        <Plus size={17} />
      </button>
    </div>
  );
}
