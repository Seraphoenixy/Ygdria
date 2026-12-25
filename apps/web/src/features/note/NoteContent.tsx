import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { Archive, ArchiveRestore, Lock, X } from "lucide-react";
import { readSettings } from "../../settings/settingsStore";
import { isPhoneLayout } from "../../platform/mobileLayout";
import type { FocusTarget } from "../../hooks/useNotePosition";
import { YgdriaClient } from "@ygdria/api-client";
import { CodeNoteEditor, YgdriaEditor } from "@ygdria/editor";
import { t, type Locale } from "@ygdria/workspace-ui/i18n";
import type { TreePlacement } from "../../types/workspace";
import { treeIndex } from "@ygdria/client-core/tree";
import { ProtectedClientSession, normalizeProtectedPayload, type ProtectedPayload } from "@ygdria/client-core/protection/client-crypto";
import { clipboardAdapter } from "../../lib/clipboard";
import { ChildNoteList } from "./ChildNoteList";
import { customPropertiesSchema, type CustomProperties as Properties } from "@ygdria/contracts";
import { CustomProperties } from "./CustomProperties";
import { TagEditor } from "./TagEditor";
import { LinkPreview } from "./LinkPreview";

export type NoteContentData = {
  id: string;
  title: string;
  type?: "text" | "code";
  codeLanguage?: string;
  content: any;
  contentCiphertext?: string;
  archivedAt?: number | null;
  isProtected?: boolean;
  tags?: string[];
  customProperties?: Properties;
};

export function NoteContent({ note, searchSnippet, editing, isTrashed, locale, childNotes, tree, client, onSaveContent, onSaveTitle, onOpenChild, onChildMore, onUnarchive, onEditorReady, onNavigateNote, session, markdownView, onUnlock, onUploadError, onEnterEdit, prepareInput }: {
  note: NoteContentData;
  searchSnippet?: string;
  editing: boolean;
  isTrashed: boolean;
  locale: Locale;
  childNotes: TreePlacement[];
  tree?: TreePlacement[];
  client: YgdriaClient;
  onSaveContent: (content: any) => void;
  onSaveTitle: (title: string) => void;
  onEnterEdit?: (target: FocusTarget) => void;
  prepareInput?: (commit: () => void, field?: "title" | "markdown") => void;
  onOpenChild: (placement: TreePlacement) => void;
  onChildMore: (placement: TreePlacement, event: MouseEvent<HTMLButtonElement>) => void;
  onUnarchive: () => void;
  onEditorReady?: (editor: any) => void;
  onNavigateNote?: (noteId: string) => void;
  session?: ProtectedClientSession;
  markdownView?: boolean;
  onUnlock?: () => void;
  onUploadError?: (message: string) => void;
}) {
  const index = treeIndex(tree);
  const { childrenByParent } = index;
  const editorRef = useRef<Parameters<NonNullable<React.ComponentProps<typeof YgdriaEditor>["onEditorReady"]>>[0] | null>(null);
  const ready = (editor: NonNullable<typeof editorRef.current>) => {
    editorRef.current = editor;
    onEditorReady?.(editor);
  };
  useEffect(() => () => onEditorReady?.(null), [onEditorReady, note.id, note.isProtected && session?.isUnlocked]);
  const article = useRef<HTMLElement>(null);
  const [codeError, setCodeError] = useState<"invalid" | "clipboard" | null>(null);
  const [image, setImage] = useState<{ src: string; alt: string } | null>(null);
  const [decryptedPayload, setDecryptedPayload] = useState<ProtectedPayload | null>(null);
  const [protectedDecryptFailed, setProtectedDecryptFailed] = useState(false);
  // A note switch renders before its decryption effect runs. Associate the
  // plaintext with its source note so the previous protected note is never
  // shown (or saved) under the newly selected note during that render.
  const [decryptedPayloadNoteId, setDecryptedPayloadNoteId] = useState<string | null>(null);
  const [title, setTitle] = useState(note.title);
  const [propertiesDraft, setPropertiesDraft] = useState<{ id: string; values: Properties }>();
  const [tagDraft, setTagDraft] = useState<string[] | null>(null);
  // Encryption completes asynchronously. Keep the latest complete payload
  // locally and discard older crypto completions so they cannot become stale
  // writes after a newer edit.
  const protectedPayloadRef = useRef<ProtectedPayload | null>(null);
  const decryptingGenerationRef = useRef(0);
  const titleRef = useRef(title);
  const savedTitleRef = useRef(note.title);
  titleRef.current = title;

  // Decrypt protected note content when note or session state changes
  useEffect(() => {
    if (note.isProtected && note.contentCiphertext && session?.isUnlocked) {
      let cancelled = false;
      const generation = ++decryptingGenerationRef.current;
      session.decrypt<ProtectedPayload>(note.contentCiphertext)
        .then((value) => {
          if (cancelled || generation !== decryptingGenerationRef.current) return;
          const payload = normalizeProtectedPayload(value);
          setProtectedDecryptFailed(false);
          setDecryptedPayload(payload);
          setDecryptedPayloadNoteId(note.id);
          protectedPayloadRef.current = payload;
          setTitle(payload.title);
          savedTitleRef.current = payload.title;
        })
        .catch(() => {
          if (!cancelled && generation === decryptingGenerationRef.current) {
            setProtectedDecryptFailed(true);
            setDecryptedPayload(null);
            setDecryptedPayloadNoteId(note.id);
          }
        });
      return () => { cancelled = true; };
    } else {
      setProtectedDecryptFailed(false);
      setDecryptedPayload(null);
      setDecryptedPayloadNoteId(null);
      protectedPayloadRef.current = null;
      setTitle(note.title);
      savedTitleRef.current = note.title;
    }
  }, [note.id, note.isProtected, note.contentCiphertext, session?.isUnlocked]);

  useEffect(() => {
    if (!note.isProtected) {
      setTitle(note.title);
      savedTitleRef.current = note.title;
    }
  }, [note.id, note.title, note.isProtected]);

  const activeDecryptedPayload = decryptedPayloadNoteId === note.id ? decryptedPayload : null;
  const displayTitle = note.isProtected ? (activeDecryptedPayload?.title ?? "") : note.title;
  const displayContent = note.isProtected ? (activeDecryptedPayload?.content ?? null) : note.content;
  const displayCodeLanguage = note.isProtected
    ? readCodeLanguage(activeDecryptedPayload?.propertiesJson)
    : note.codeLanguage ?? "plaintext";
  const isLockedProtected = note.isProtected && !session?.isUnlocked;
  const isLoadingProtected = note.isProtected && session?.isUnlocked && !activeDecryptedPayload && !protectedDecryptFailed;
  const persistedTags = note.isProtected
    ? readTagsFromProperties(activeDecryptedPayload?.propertiesJson)
    : (note.tags ?? []);

  // Tag writes are asynchronous. Keep an optimistic footer value so adding or
  // removing a tag redraws immediately instead of waiting for the note query.
  useEffect(() => {
    setTagDraft(null);
  }, [note.id, note.tags, activeDecryptedPayload?.propertiesJson]);

  const handleSaveTitle = (nextTitle: string) => {
    if (note.isProtected) {
      if (!session?.isUnlocked) return;
      persistProtectedPayload({
        title: nextTitle,
        content: protectedPayloadRef.current?.content,
        propertiesJson: protectedPayloadRef.current?.propertiesJson ?? "{}",
      });
    } else {
      onSaveTitle(nextTitle);
    }
  };

  // A tab switch or closing the current tab unmounts this input without
  // guaranteeing a blur event. Route blur and unmount through one de-duplicated
  // save function so a title change is not lost on those exit paths.
  const saveTitleIfChanged = () => {
    const nextTitle = titleRef.current;
    if (nextTitle === savedTitleRef.current) return;
    savedTitleRef.current = nextTitle;
    handleSaveTitle(nextTitle);
  };

  const commitTitle = useRef(saveTitleIfChanged);
  commitTitle.current = saveTitleIfChanged;
  useEffect(() => () => {
    if (editing && !isTrashed) commitTitle.current();
  }, [note.id, editing, isTrashed]);

  const handleSaveContent = (content: any, codeLanguage?: string, tags?: string[]) => {
    if (note.isProtected) {
      if (!session?.isUnlocked) return;
      const currentProperties = safeParseProperties(protectedPayloadRef.current?.propertiesJson);
      const nextProperties = { ...currentProperties };
      if (codeLanguage !== undefined) nextProperties.codeLanguage = codeLanguage;
      if (tags !== undefined) nextProperties.tags = tags;
      persistProtectedPayload({
        title: protectedPayloadRef.current?.title ?? "",
        content,
        propertiesJson: JSON.stringify(nextProperties),
      });
    } else {
      onSaveContent(note.type === "code" ? { code: content, codeLanguage, tags } : { content, tags });
    }
  };

  const savedProperties = note.isProtected
    ? customPropertiesSchema.safeParse(safeParseProperties(activeDecryptedPayload?.propertiesJson).customProperties).data
    : note.customProperties;
  const displayProperties = propertiesDraft?.id === note.id ? propertiesDraft.values : savedProperties ?? {};
  useEffect(() => setPropertiesDraft(undefined), [
    note.id, note.customProperties, activeDecryptedPayload?.propertiesJson,
  ]);

  const handleSaveProperties = (customProperties: Properties) => {
    if (note.isProtected) {
      const payload = protectedPayloadRef.current;
      if (!session?.isUnlocked || !payload) return;
      persistProtectedPayload({
        ...payload,
        propertiesJson: JSON.stringify({ ...safeParseProperties(payload.propertiesJson), customProperties }),
      });
    } else {
      onSaveContent({ customProperties });
    }
    setPropertiesDraft({ id: note.id, values: customProperties });
  };

  const handleSaveTags = (tags: string[]) => {
    setTagDraft(tags);
    if (note.isProtected) {
      if (!session?.isUnlocked) return;
      const currentProperties = safeParseProperties(protectedPayloadRef.current?.propertiesJson);
      const nextProperties = { ...currentProperties, tags };
      persistProtectedPayload({
        title: protectedPayloadRef.current?.title ?? "",
        content: protectedPayloadRef.current?.content,
        propertiesJson: JSON.stringify(nextProperties),
      });
    } else {
      onSaveContent({ tags });
    }
  };

  const displayTags = tagDraft ?? persistedTags;

  const persistProtectedPayload = (payload: ProtectedPayload) => {
    if (!session?.isUnlocked) return;
    protectedPayloadRef.current = payload;
    ++decryptingGenerationRef.current;
    onSaveContent(() => session.encrypt(payload));
  };

  const uploadImage = async (file: File) => {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
    const hash = `sha256:${Array.from(digest, (part) => part.toString(16).padStart(2, "0")).join("")}`;
    const result = await client.uploadAttachmentByHash(hash, note.id, file.name, file);
    return result.url;
  };
  const resolveImageSrc = useCallback(async (src: string, signal?: AbortSignal) => {
    const attachmentId = attachmentIdFromSource(src);
    if (!attachmentId) return src;
    // Attachment endpoints require the device credential, which an <img>
    // element cannot send. Fetch through the API client and display the
    // authenticated response as an object URL instead.
    return URL.createObjectURL(await client.downloadAttachment(attachmentId, signal));
  }, [client]);

  const enterAtPointer = (event: MouseEvent<HTMLElement>) => {
    if (
      editing ||
      !onEnterEdit ||
      isTrashed ||
      isPhoneLayout() ||
      window.matchMedia("(pointer: coarse)").matches ||
      !readSettings().doubleClickEdit ||
      event.button !== 0 ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    const target = event.target as Element;
    if (
      target.closest(
        "a,button,input,select,textarea,label,img,video,audio,[role=button],[data-note-id],[data-ygdria-redacted],[data-ygdria-footnote-ref],[data-ygdria-footnote-back],[contenteditable=false]:not(.ygdria-editor)",
      )
    )
      return;
    if (target.closest(".note-content > h1")) {
      event.preventDefault();
      onEnterEdit("title");
    } else if (target.closest(".ygdria-editor")) {
      const hit = editorRef.current?.view.posAtCoords({ left: event.clientX, top: event.clientY });
      if (!hit) return;
      event.preventDefault();
      onEnterEdit(hit.pos);
    }
  };
  return <article className={`note-content${note.type === "code" ? " note-content-code" : ""}`}
    ref={article}
    onDoubleClick={enterAtPointer}
    onClick={(event) => {
      const target = event.target;
      if (!editing && target instanceof HTMLImageElement && target.closest(".ygdria-editor") &&
          !target.closest("a,button") && target.src)
        setImage({ src: target.src, alt: target.alt || t(locale, "viewImage") });
    }}>
    {!isLockedProtected && !markdownView && (
      <LinkPreview
        key={note.id}
        article={article}
        index={index}
        locale={locale}
        client={client}
        session={session}
        onNavigateNote={onNavigateNote}
      />
    )}
    {image && !isLockedProtected && <dialog className="note-image-preview" aria-label={image.alt}
      ref={(element) => { if (element && !element.open) element.showModal(); }}
      onClose={() => setImage(null)} onClick={(event) => event.currentTarget.close()}>
      <button type="button" aria-label={t(locale, "close")}><X size={20} /></button>
      <img src={image.src} alt={image.alt} />
    </dialog>}
    {note.archivedAt && !isTrashed && <div className="archived-notice"><Archive size={16} /><span><strong>{t(locale, "archived")}</strong> {t(locale, "archivedHint")}</span><button onClick={onUnarchive}><ArchiveRestore size={16} /> {t(locale, "unarchive")}</button></div>}
    {isLockedProtected ? (
      <div className="protected-note-locked">
        <Lock size={24} />
        <p>{t(locale, "protectedNoteLocked")}</p>
        {onUnlock && <button type="button" className="protected-note-unlock" onClick={onUnlock}>{t(locale, "unlockProtectedSession")}</button>}
      </div>
    ) : protectedDecryptFailed ? (
      <div className="protected-note-locked">
        <Lock size={24} />
        <p>{t(locale, "protectedNoteDecryptFailed")}</p>
        {onUnlock && <button type="button" className="protected-note-unlock" onClick={onUnlock}>{t(locale, "unlockProtectedSession")}</button>}
      </div>
    ) : isLoadingProtected ? (
      <div className="protected-note-locked"><p>{t(locale, "loading")}</p></div>
    ) : (
      <>
        {editing && !isTrashed ? <input className="note-title-input" value={title} onChange={(event) => {
          titleRef.current = event.target.value;
          setTitle(event.target.value);
          prepareInput?.(saveTitleIfChanged, "title");
        }} onBlur={saveTitleIfChanged} onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Enter") {
            event.preventDefault();
            event.currentTarget.blur();
            editorRef.current?.commands.focus();
          } else if (event.key === "Escape") {
            event.preventDefault();
            titleRef.current = savedTitleRef.current;
            setTitle(savedTitleRef.current);
            event.currentTarget.blur();
          }
        }} aria-label={t(locale, "noteTitle")} spellCheck={false} /> : <h1>{displayTitle}</h1>}
        {note.type === "code"
          ? typeof displayContent !== "string"
            ? <p role="alert">{t(locale, "invalidCodeNote")}</p>
            : <>
              {codeError && <p role="alert">{t(locale, codeError === "invalid" ? "invalidCodeNote" : "clipboardReadFailed")}</p>}
              <CodeNoteEditor
                key={note.id}
                code={displayContent}
                language={displayCodeLanguage}
                onEditorReady={ready}
                searchSnippet={searchSnippet}
                locale={locale}
                readOnly={!editing || isTrashed}
                onChange={(source, language) => {
                  if (!editing || isTrashed) return;
                  if (codeError) setCodeError(null);
                  handleSaveContent(source, language);
                }}
                onError={setCodeError}
                readClipboardText={clipboardAdapter.readText}
                writeClipboardText={clipboardAdapter.writeText}
              />
            </>
          : <YgdriaEditor
              key={note.id}
              content={displayContent}
              documentId={note.id}
              searchSnippet={searchSnippet}
              onSave={editing && !isTrashed ? handleSaveContent : undefined}
              locale={locale}
              onUploadImage={note.isProtected ? undefined : uploadImage}
              resolveImageSrc={resolveImageSrc}
              onEditorReady={ready}
              onPendingInput={prepareInput}
              onNavigateNote={onNavigateNote}
              readOnly={!editing || isTrashed}
              markdownView={markdownView}
                markdownNotices={{ html: t(locale, "markdownHtmlPreservation"), unsupported: t(locale, "markdownUnsupportedFormatting") }}
              onUploadError={onUploadError}
              readClipboardText={clipboardAdapter.readText}
              readClipboardHtml={clipboardAdapter.readHtml}
              writeClipboardText={clipboardAdapter.writeText}
            />}
        {(editing && !isTrashed) || displayTags.length > 0 || Object.keys(displayProperties).length > 0 ? (
          <footer className="note-content-footer">
            {editing && !isTrashed ? (
              <TagEditor tags={displayTags} locale={locale} onChange={handleSaveTags} />
            ) : (
              displayTags.length > 0 && <div className="tag-editor tag-editor-readonly">
                <div className="tag-editor-tags">
                  {displayTags.slice(0, 2).map((tag) => (
                    <span key={tag} className="tag-badge">{tag}</span>
                  ))}
                  {displayTags.length > 2 && (
                    <span className="tag-badge tag-more">+{displayTags.length - 2}</span>
                  )}
                </div>
              </div>
            )}
            <CustomProperties key={note.id} values={displayProperties} locale={locale}
              onChange={editing && !isTrashed ? handleSaveProperties : undefined} />
          </footer>
        ) : null}
      </>
    )}
    <ChildNoteList children={childNotes} childrenByParent={childrenByParent} client={client} locale={locale} onOpen={onOpenChild} onMore={onChildMore} onNavigateNote={onNavigateNote} />
  </article>;
}

/**
 * Imported Markdown/HTML and older clients can store either a relative API
 * path or an absolute URL (occasionally with a cache-busting query). Match
 * the path instead of the complete source string so all of those forms use
 * the authenticated attachment fetch above.
 */
function attachmentIdFromSource(source: string) {
  try {
    const path = new URL(source, window.location.origin).pathname;
    const match = path.match(/^\/api\/v1\/attachments\/([^/]+)$/);
    return match?.[1] ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

/**
 * Safely parse a properties JSON string into a typed record.
 * Never throws — invalid JSON degrades to an empty object.
 * Only returns known keys to avoid unintentional prototype pollution.
 */
function safeParseProperties(propertiesJson: string | undefined): Record<string, unknown> {
  try {
    const parsed = JSON.parse(propertiesJson ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, unknown>;
  } catch { return {}; }
}

function readCodeLanguage(propertiesJson?: string): string {
  const props = safeParseProperties(propertiesJson);
  return typeof props.codeLanguage === "string" && props.codeLanguage
    ? props.codeLanguage
    : "plaintext";
}

function readTagsFromProperties(propertiesJson?: string): string[] {
  const props = safeParseProperties(propertiesJson);
  return Array.isArray(props.tags) ? props.tags as string[] : [];
}
