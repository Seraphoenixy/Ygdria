import type { UseQueryResult } from "@tanstack/react-query";
import type { NoteRelations } from "@ygdria/contracts";
import { t, type Locale } from "@ygdria/workspace-ui/i18n";

type RelationsPanelProps = {
  relations: Pick<UseQueryResult<NoteRelations>, "data" | "isLoading" | "isError">;
  locale: Locale;
  openNote: (noteId: string) => void;
  openBacklink: (sourceId: string, occurrence: number) => void;
};

export function RelationsPanel({ relations, locale, openNote, openBacklink }: RelationsPanelProps) {
  const links = relations.data?.outgoingLinks ?? [];
  const backlinks = relations.data?.backlinks ?? [];
  return (
    <section className="inspector-section relations-panel">
      {relations.isLoading ? (
        <p>{t(locale, "loading")}</p>
      ) : relations.isError ? (
        <p role="alert">{t(locale, "relationFailed")}</p>
      ) : (
        <>
          <div className="relations-group">
            <div className="relations-group-title">
              {t(locale, "outgoingRelations")} ({links.length})
            </div>
            {links.map((link) => (
              <button
                type="button"
                key={link.noteId}
                className="relation-link"
                onClick={() => openNote(link.noteId)}
              >
                {link.isProtected
                  ? t(locale, "protectedNote")
                  : link.title || t(locale, "untitledNote")}
              </button>
            ))}
            {!links.length && <p className="relation-empty">{t(locale, "noOutgoingLinks")}</p>}
          </div>
          <div className="relations-group">
            <div className="relations-group-title">
              {t(locale, "incomingRelations")} ({backlinks.length})
            </div>
            {backlinks.map((link) => (
              <button
                type="button"
                className="relation-link"
                key={`${link.noteId}:${link.occurrence}`}
                onClick={() => openBacklink(link.noteId, link.occurrence)}
              >
                {link.title || t(locale, "untitledNote")}
                <span className="relation-context">
                  {link.before}
                  <mark>{link.label}</mark>
                  {link.after}
                </span>
              </button>
            ))}
            {!backlinks.length && <p className="relation-empty">{t(locale, "noBacklinks")}</p>}
          </div>
        </>
      )}
    </section>
  );
}
