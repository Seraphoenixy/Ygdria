import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useQuery } from "@tanstack/react-query";
import type { YgdriaClient } from "@ygdria/api-client";
import type { TreePlacement } from "../../types/workspace";
import { ancestorChain } from "../../lib/tree-paths";
import { clipboardAdapter } from "../../lib/clipboard";
import type { ProtectedClientSession, ProtectedPayload } from "../../lib/client-crypto";
import { t, type Locale } from "../../lib/i18n";

type Props = {
  article: RefObject<HTMLElement | null>;
  childrenByParent: Map<string | null, TreePlacement[]>;
  locale: Locale;
  client: YgdriaClient;
  session?: ProtectedClientSession;
  onNavigateNote?: (id: string) => void;
};

const referenceSelector = ".note-reference[data-note-id]";
const linkSelector =
  referenceSelector + ', a[href^="http://" i], a[href^="https://" i], a[href^="//"]';

function linkAt(target: EventTarget | null) {
  if (!(target instanceof Element) || !target.closest(".ygdria-document")) return null;
  if (target.closest("[data-ygdria-redacted]")) return null;
  return target.closest<HTMLElement>(linkSelector);
}

function excerpt(content: unknown) {
  let text = "";
  function visit(value: unknown) {
    if (!value || typeof value !== "object" || text.length > 160) return;
    const node = value as { text?: string; marks?: { type: string }[]; content?: unknown[] };
    if (node.marks?.some((mark) => mark.type === "redacted")) {
      text += "…";
    } else if (typeof node.text === "string") {
      text += node.text;
    } else if (Array.isArray(node.content)) {
      for (const child of node.content) {
        visit(child);
        if (text.length > 160) break;
      }
      text += " ";
    }
  }
  if (typeof content === "string") text = content;
  else visit(content);
  text = text.trim().replace(/\s+/g, " ");
  return text.length > 160 ? text.slice(0, 160) + "…" : text;
}

function useProtectedPreview(session: ProtectedClientSession | undefined, ciphertext?: string) {
  const [result, setResult] = useState<{ source: string; title: string; summary: string }>();
  const unlocked = session?.isUnlocked;
  useEffect(() => {
    setResult(undefined);
    if (!unlocked || !session || !ciphertext) return;
    let cancelled = false;
    session
      .decrypt<ProtectedPayload>(ciphertext)
      .then((payload) => {
        if (!cancelled && session.isUnlocked) {
          setResult({
            source: ciphertext,
            title: payload.title,
            summary: excerpt(payload.content),
          });
        }
      })
      .catch(() => {
        // Keep the protected placeholder if this session cannot decrypt the target.
      });
    return () => {
      cancelled = true;
    };
  }, [session, unlocked, ciphertext]);
  return unlocked && result?.source === ciphertext ? result : undefined;
}

export function LinkPreview({
  article,
  childrenByParent,
  locale,
  client,
  session,
  onNavigateNote,
}: Props) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [copyState, setCopyState] = useState<"linkCopy" | "linkCopied" | "clipboardAccessDenied">(
    "linkCopy",
  );
  const { byId, byNote } = useMemo(() => {
    const byId = new Map<string, TreePlacement>();
    const byNote = new Map<string, TreePlacement>();
    for (const siblings of childrenByParent.values()) {
      for (const item of siblings) {
        if (item.isTrash || item.isTrashed) continue;
        byId.set(item.placementId, item);
        if (!byNote.has(item.noteId)) byNote.set(item.noteId, item);
      }
    }
    return { byId, byNote };
  }, [childrenByParent]);

  useEffect(() => {
    const root = article.current;
    if (!root) return;
    function decorate(link: HTMLElement) {
      const target = byNote.get(link.dataset.noteId!);
      const state = target?.isProtected ? "protected" : !target && byId.size ? "missing" : "";
      if (state) link.dataset.linkState = state;
      else delete link.dataset.linkState;
    }
    root.querySelectorAll<HTMLElement>(referenceSelector).forEach(decorate);
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof HTMLElement)) continue;
          if (node.matches(referenceSelector)) decorate(node);
          node.querySelectorAll<HTMLElement>(referenceSelector).forEach(decorate);
        }
      }
    });
    observer.observe(root, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [article, byId, byNote]);

  useEffect(() => {
    const root = article.current;
    if (!root) return;
    let timer: number | undefined;
    let touch: { x: number; y: number; link: HTMLElement } | undefined;
    let suppressClick: HTMLElement | undefined;
    const cancel = () => window.clearTimeout(timer);
    const hide = () => {
      cancel();
      touch = undefined;
      setAnchor(null);
    };
    const show = (link: HTMLElement) => {
      cancel();
      if (!root.contains(link)) return;
      setCopyState("linkCopy");
      setAnchor(link);
    };
    const enter = (event: PointerEvent | FocusEvent) => {
      if (touch) return;
      if ("pointerType" in event && event.pointerType === "touch") return;
      const link = linkAt(event.target);
      if (!link || link === linkAt(event.relatedTarget)) return;
      cancel();
      timer = window.setTimeout(() => show(link), 350);
    };
    const leave = (event: PointerEvent | FocusEvent) => {
      if (touch) return;
      if ("pointerType" in event && event.pointerType === "touch") return;
      const link = linkAt(event.target);
      if (!link || link === linkAt(event.relatedTarget)) return;
      cancel();
      timer = window.setTimeout(() => {
        if (!panel.current?.matches(":hover, :focus-within")) hide();
      }, 200);
    };
    const down = (event: PointerEvent) => {
      if (panel.current?.contains(event.target as Node)) return;
      hide();
      suppressClick = undefined;
      const link = linkAt(event.target);
      if (event.pointerType !== "touch" || !link || !root.contains(link)) return;
      touch = { x: event.clientX, y: event.clientY, link };
      timer = window.setTimeout(() => {
        suppressClick = link;
        show(link);
      }, 500);
    };
    const move = (event: PointerEvent) => {
      if (touch && Math.hypot(event.clientX - touch.x, event.clientY - touch.y) > 10) hide();
    };
    const up = () => {
      if (touch) cancel();
      touch = undefined;
    };
    const menu = (event: MouseEvent) => {
      const link = linkAt(event.target);
      if (link && (link === touch?.link || link === suppressClick)) {
        event.preventDefault();
        suppressClick = link;
        show(link);
      }
    };
    const activate = (event: MouseEvent | KeyboardEvent) => {
      if ("key" in event && event.key !== "Enter") return;
      const link = linkAt(event.target);
      if (!link) return;
      if (
        link.dataset.linkState === "missing" ||
        (event.type === "click" && link === suppressClick)
      ) {
        event.preventDefault();
        event.stopPropagation();
        suppressClick = undefined;
        show(link);
      } else hide();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") hide();
    };
    const scroll = (event: Event) => {
      if (!panel.current?.contains(event.target as Node)) hide();
    };
    const controller = new AbortController();
    const { signal } = controller;
    root.addEventListener("pointerover", enter, { signal });
    root.addEventListener("pointerout", leave, { signal });
    root.addEventListener("focusin", enter, { signal });
    root.addEventListener("focusout", leave, { signal });
    root.addEventListener("contextmenu", menu, { signal });
    root.addEventListener("click", activate, { capture: true, signal });
    root.addEventListener("keydown", activate, { capture: true, signal });
    document.addEventListener("pointerdown", down, { signal });
    document.addEventListener("pointermove", move, { signal });
    document.addEventListener("pointerup", up, { signal });
    document.addEventListener("pointercancel", up, { signal });
    document.addEventListener("keydown", escape, { signal });
    document.addEventListener("scroll", scroll, { capture: true, signal });
    window.addEventListener("resize", hide, { signal });
    return () => {
      cancel();
      controller.abort();
    };
  }, [article]);

  const id = anchor?.dataset.noteId;
  const placement = id ? byNote.get(id) : undefined;
  const missing = Boolean(id && byId.size && !placement);
  const decrypted = useProtectedPreview(
    session,
    placement?.isProtected ? placement.contentJson : undefined,
  );
  const preview = useQuery({
    queryKey: ["note", id, false],
    queryFn: () => client.getNote(id!),
    enabled: Boolean(id && !missing && !placement?.isProtected),
    staleTime: 15_000,
    retry: false,
  });

  useLayoutEffect(() => {
    const card = panel.current;
    if (!anchor || !card) return;
    const rect = anchor.getBoundingClientRect();
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - card.offsetWidth - 8));
    const top =
      rect.bottom + 8 + card.offsetHeight <= window.innerHeight
        ? rect.bottom + 8
        : Math.max(8, rect.top - card.offsetHeight - 8);
    card.style.left = left + "px";
    card.style.top = top + "px";
  });

  if (!anchor) return null;
  const url = anchor instanceof HTMLAnchorElement ? anchor : null;
  const protectedNote = placement?.isProtected || preview.data?.isProtected;
  const path = placement
    ? ancestorChain(placement.placementId, byId)
        .slice(0, -1)
        .map((key) => {
          const parent = byId.get(key)!;
          if (parent.isProtected) return t(locale, "protectedNote");
          return parent.isSystem ? t(locale, "rootNode") : parent.title;
        })
        .join(" / ")
    : "";
  const title = url
    ? url.host
    : missing
      ? t(locale, "linkMissing")
      : protectedNote
        ? decrypted?.title || t(locale, "protectedNote")
        : preview.data?.title || placement?.title || anchor.textContent;
  const summary = url
    ? url.href
    : missing || protectedNote
      ? (decrypted?.summary ?? "")
      : preview.isError
        ? t(locale, "linkPreviewFailed")
        : preview.data
          ? excerpt(preview.data.content)
          : t(locale, "loading");
  const copy = async () => {
    try {
      await clipboardAdapter.writeText(url?.href ?? `[[note:${id}]]`);
      setCopyState("linkCopied");
    } catch {
      setCopyState("clipboardAccessDenied");
    }
  };
  return createPortal(
    <div
      className="note-link-preview"
      ref={panel}
      role="group"
      aria-label={title ?? ""}
      onPointerLeave={(event) => {
        if (event.pointerType === "mouse" && linkAt(event.relatedTarget) !== anchor)
          setAnchor(null);
      }}
    >
      <strong>{title}</strong>
      {path && <small>{path}</small>}
      {summary && <p>{summary}</p>}
      <div>
        {url ? (
          <a href={url.href} target="_blank" rel="noreferrer">
            {t(locale, "linkOpen")}
          </a>
        ) : (
          id &&
          !missing &&
          onNavigateNote && (
            <button
              onClick={() => {
                setAnchor(null);
                onNavigateNote(id);
              }}
            >
              {t(locale, "linkOpen")}
            </button>
          )
        )}
        <button onClick={copy}>{t(locale, copyState)}</button>
        <button onClick={() => setAnchor(null)}>{t(locale, "close")}</button>
      </div>
    </div>,
    document.body,
  );
}
