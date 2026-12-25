import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { FileText, PinOff, Plus, X } from "lucide-react";
import { t, type Locale } from "./i18n";

export function DesktopTabs<T extends { id: string }>({
  tabs,
  activeTabId,
  label,
  titleFor,
  titleHint,
  iconFor,
  locale,
  pinnedTabIds,
  onActivate,
  onClose,
  onNewTab,
  newLabel,
  onContextMenu,
  onReorder,
  onTogglePin,
}: {
  tabs: T[];
  activeTabId?: string;
  label: string;
  titleFor: (tab: T) => string;
  titleHint?: (tab: T) => string;
  iconFor?: (tab: T) => ReactNode;
  locale: Locale;
  pinnedTabIds?: Set<string>;
  onActivate: (tab: T) => void;
  onClose: (id: string) => void;
  onNewTab: () => void;
  newLabel: string;
  onContextMenu?: (id: string, x: number, y: number) => void;
  onReorder: (from: string, to: string) => void;
  onTogglePin?: (id: string) => void;
}) {
  const [dragId, setDragId] = useState<string>();
  const [overId, setOverId] = useState<string>();
  const activeTabRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    activeTabRef.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [activeTabId, tabs.length]);

  return (
    <div className="note-tabs" role="tablist" aria-label={label}>
      <div
        className="note-tabs-list"
        style={
          {
            "--tab-count": Math.max(1, tabs.length),
            "--tab-list-width": `${tabs.length * 180}px`,
          } as CSSProperties
        }
      >
        {tabs.map((tab) => {
          const tabTitle = titleFor(tab);
          return (
            <div
              className={`note-tab ${activeTabId === tab.id ? "active" : ""} ${dragId === tab.id ? "dragging" : ""} ${overId === tab.id && dragId && dragId !== tab.id ? "drop-target" : ""}`}
              key={tab.id}
              ref={activeTabId === tab.id ? activeTabRef : undefined}
              title={titleHint?.(tab) ?? tabTitle}
              role="tab"
              aria-selected={activeTabId === tab.id}
              tabIndex={0}
              draggable
              onClick={() => onActivate(tab)}
              onKeyDown={(event) =>
                event.target === event.currentTarget && event.key === "Enter" && onActivate(tab)
              }
              onContextMenu={(event) => {
                if (!onContextMenu) return;
                event.preventDefault();
                onContextMenu(tab.id, event.clientX, event.clientY);
              }}
              onDragStart={(event) => {
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData("application/x-ygdria-tab", "move");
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
              {iconFor?.(tab) ?? <FileText size={16} />}
              <span>{tabTitle}</span>
              {pinnedTabIds?.has(tab.id) ? (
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
      <button className="note-tab-new" aria-label={newLabel} title={newLabel} onClick={onNewTab}>
        <Plus size={17} />
      </button>
    </div>
  );
}
