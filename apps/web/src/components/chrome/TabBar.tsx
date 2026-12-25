import { DesktopTabs } from "@ygdria/workspace-ui/DesktopTabs";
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
  Ellipsis,
  Pin,
  PinOff,
  X,
} from "lucide-react";
import { t, type Locale } from "@ygdria/workspace-ui/i18n";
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
    <DesktopTabs
      tabs={tabs}
      activeTabId={activeTabId}
      locale={locale}
      label={t(locale, "notes")}
      titleFor={titleFor}
      pinnedTabIds={pinnedTabIds}
      iconFor={(tab) =>
        tab.kind === "settings" ? (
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
        )
      }
      onActivate={onActivate}
      onClose={onClose}
      onNewTab={onNewTab}
      newLabel={t(locale, "newTab")}
      onReorder={onReorder}
      onContextMenu={onContextMenu}
      onTogglePin={onTogglePin}
    />
  );
}
