import { attachmentIdsFromDocument } from "@ygdria/document";

export function removedAttachments(previous: unknown, next: unknown) {
  const prior = attachmentIdsFromDocument(previous);
  if (!prior.size) return [];
  const retained = attachmentIdsFromDocument(next);
  return [...prior].filter((id) => !retained.has(id));
}
