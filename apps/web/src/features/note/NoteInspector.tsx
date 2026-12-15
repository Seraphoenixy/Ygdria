import { Info, Clock3, ListTree } from "lucide-react";
import { useId, type RefObject } from "react";
import { NoteOutline } from "./NoteOutline";
import { useQuery } from "@tanstack/react-query";
import type { YgdriaClient } from "@ygdria/api-client";
import { t, type Locale } from "../../lib/i18n";
import { RelationsPanel } from "./RelationsPanel";

function formatBytes(bytes: number, locale: Locale) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(value)} ${units[unit]}`;
}

const tabs = ["outline", "links", "info"] as const;
export type InspectorTab = (typeof tabs)[number];

type NoteInspectorProps = {
  tab: InspectorTab;
  onTabChange: (tab: InspectorTab) => void;
  visible: boolean;
  documentScrollRef: RefObject<HTMLDivElement | null>;
  editorReady: boolean;
  locked: boolean;
  markdownView: boolean;
  onNavigate: () => void;
  note: {
    id: string;
    createdAt: string;
    updatedAt: string;
    version: number;
  };
  placementId?: string;
  client: YgdriaClient;
  locale: Locale;
  editing?: boolean;
  openNote: (noteId: string) => void;
  openBacklink: (sourceId: string, occurrence: number) => void;
};

export function NoteInspector({
  note,
  tab,
  onTabChange,
  visible,
  onNavigate,
  documentScrollRef,
  editorReady,
  locked,
  markdownView,
  placementId,
  client,
  locale,
  editing = false,
  openNote,
  openBacklink,
}: NoteInspectorProps) {
  const id = useId();
  const relations = useQuery({
    queryKey: ["relations", note.id],
    queryFn: () => client.listRelations(note.id),
    enabled: visible,
  });
  const linkCount =
    (relations.data?.outgoingLinks?.length ?? 0) + (relations.data?.backlinks?.length ?? 0);
  const size = useQuery({
    // A placement can be selected before the corresponding note query has
    // completed. Keep the note identity in the key as well, so a response
    // started for the previous note can never be rendered for the new one.
    queryKey: ["placement-size", placementId, note.id, note.version],
    queryFn: () => client.placementSize(placementId!),
    enabled: visible && tab === "info" && Boolean(placementId) && !editing,
  });
  return (
    <aside className="note-inspector tabbed-inspector" aria-label={t(locale, "noteInfo")}>
      <div className="inspector-tabs" role="tablist" aria-label={t(locale, "noteInfo")}>
        {tabs.map((key, index) => (
          <button
            key={key}
            id={`${id}-${key}`}
            type="button"
            role="tab"
            aria-selected={tab === key}
            aria-controls={`${id}-panel`}
            tabIndex={tab === key ? 0 : -1}
            onClick={() => onTabChange(key)}
            onKeyDown={(event) => {
              let next: number;
              switch (event.key) {
                case "ArrowLeft":
                  next = (index + tabs.length - 1) % tabs.length;
                  break;
                case "ArrowRight":
                  next = (index + 1) % tabs.length;
                  break;
                case "Home":
                  next = 0;
                  break;
                case "End":
                  next = tabs.length - 1;
                  break;
                default:
                  return;
              }
              event.preventDefault();
              onTabChange(tabs[next]);
              document.getElementById(`${id}-${tabs[next]}`)?.focus();
            }}
          >
            {t(locale, key)}
            {key === "links" && linkCount > 0 && (
              <span className="inspector-count" title={String(linkCount)}>
                {linkCount > 99 ? "99+" : linkCount}
              </span>
            )}
          </button>
        ))}
      </div>
      <div
        key={tab}
        className="inspector-body"
        id={`${id}-panel`}
        role="tabpanel"
        aria-labelledby={`${id}-${tab}`}
        tabIndex={0}
      >
        {tab === "outline" &&
          (locked ? (
            <p>{t(locale, "protectedNoteLocked")}</p>
          ) : markdownView ? (
            <p>{t(locale, "outlineMarkdown")}</p>
          ) : (
            <NoteOutline
              documentScrollRef={documentScrollRef}
              visible={visible && editorReady}
              locale={locale}
              onNavigate={onNavigate}
            />
          ))}
        {tab === "links" && (
          <RelationsPanel
            relations={relations}
            locale={locale}
            openNote={(noteId) => {
              openNote(noteId);
              onNavigate();
            }}
            openBacklink={(sourceId, occurrence) => {
              openBacklink(sourceId, occurrence);
              onNavigate();
            }}
          />
        )}
        {tab === "info" && (
          <>
            <section className="inspector-section">
              <div className="inspector-label">
                <Clock3 size={14} /> {t(locale, "created")}
              </div>
              <time>{new Date(note.createdAt).toLocaleString()}</time>
            </section>
            <section className="inspector-section">
              <div className="inspector-label">
                <Clock3 size={14} /> {t(locale, "updated")}
              </div>
              <time>{new Date(note.updatedAt).toLocaleString()}</time>
            </section>
            {!editing && size.data && (
              <section className="inspector-section">
                <div className="inspector-label">
                  <Info size={14} /> {t(locale, "noteSize")}
                </div>
                <p>
                  {t(locale, "logicalSize")}: {formatBytes(size.data.note.totalBytes, locale)}
                </p>
                <p>
                  {t(locale, "storedSize")}: {formatBytes(size.data.note.storedTotalBytes, locale)}
                </p>
                <div className="inspector-label">
                  <ListTree size={14} /> {t(locale, "subtreeSize")}
                </div>
                <p>
                  {t(locale, "logicalSize")}: {formatBytes(size.data.subtree.totalBytes, locale)}
                </p>
                <p>
                  {t(locale, "storedSize")}:{" "}
                  {formatBytes(size.data.subtree.storedTotalBytes, locale)}
                </p>
                <p>{t(locale, "subtreeNotes", { count: String(size.data.subtree.noteCount) })}</p>
              </section>
            )}
            {size.isLoading && <p role="status">{t(locale, "loading")}</p>}
            {size.isError && <p role="alert">{t(locale, "sizeLoadFailed")}</p>}
          </>
        )}
      </div>
    </aside>
  );
}
