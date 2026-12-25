import type { NoteContent } from "@ygdria/document";
// Preserve source line breaks and adjacent text split by inline marks.
export function sourceText(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  const node = value as {
    type?: string;
    text?: string;
    attrs?: { title?: string };
    content?: unknown[];
  };
  if (node.type === "text") return node.text ?? "";
  if (node.type === "hardBreak") return "\n";
  if (node.type === "noteReference") return node.attrs?.title ?? "";
  const inline = ["paragraph", "heading", "codeBlock"].includes(node.type ?? "");
  return node.content?.map(sourceText).join(inline ? "" : "\n") ?? "";
}

export function singleBlockLanguage(document: NoteContent): string | undefined {
  if (document.content?.length !== 1) return;
  const block = document.content[0] as { type?: string; attrs?: { language?: unknown } } | null;
  const language = block?.attrs?.language;
  if (
    block?.type === "codeBlock" &&
    typeof language === "string" &&
    language &&
    language.length <= 64
  )
    return language;
}

export function projectionFor(type: string, protectedNote: boolean) {
  return { searchable: !protectedNote, links: !protectedNote && type === "text" };
}

export function mayCreateRevision(
  latest: number | undefined,
  timestamp: number,
  interval?: number,
) {
  return !interval || latest === undefined || timestamp - latest >= interval;
}

export type SaveDecision =
  | { action: "conflict"; version: number }
  | { action: "unchanged" | "ciphertext" | "convert" | "edit" };

export function decideSave(
  current: { version: number; type: string; isProtected: boolean },
  request: { expectedVersion: number; type?: string; contentCiphertext?: string },
): SaveDecision {
  if (request.expectedVersion !== current.version)
    return { action: "conflict", version: current.version };
  if (current.isProtected)
    return { action: request.contentCiphertext ? "ciphertext" : "unchanged" };
  if (request.type && request.type !== current.type) return { action: "convert" };
  return { action: "edit" };
}
