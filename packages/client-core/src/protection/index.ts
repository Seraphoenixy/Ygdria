import type { YgdriaClient } from "@ygdria/api-client";
import {
  normalizeProtectedPayload,
  type ProtectedClientSession,
  type ProtectedPayload,
} from "./client-crypto.js";

export async function changeSubtreeProtection(
  ids: readonly string[],
  protect: boolean,
  client: Pick<YgdriaClient, "getNote" | "setProtected">,
  session: Pick<ProtectedClientSession, "encrypt" | "decrypt">,
  publishExternalNoteUpdate: (
    note: Awaited<ReturnType<YgdriaClient["setProtected"]>>,
  ) => void | Promise<void>,
) {
  let changed = 0;
  let failed = 0;
  for (const id of ids) {
    try {
      const note = await client.getNote(id);
      if (Boolean(note.isProtected) === protect || note.deletedAt) continue;
      if (protect) {
        const payload: ProtectedPayload = {
          title: note.title,
          content: note.content,
          propertiesJson: JSON.stringify({
            tags: note.tags,
            customProperties: note.customProperties,
            codeLanguage: note.type === "code" ? note.codeLanguage : undefined,
          }),
        };
        const ciphertext = await session.encrypt(payload);
        const updated = await client.setProtected(id, {
          expectedVersion: note.version,
          protected: true,
          contentCiphertext: ciphertext,
        });
        await publishExternalNoteUpdate(updated);
      } else {
        if (!note.contentCiphertext) throw new Error("Missing protected content");
        const payload = normalizeProtectedPayload(
          await session.decrypt<ProtectedPayload>(note.contentCiphertext),
        );
        const unprotectInput = {
          ...payload,
          protected: false as const,
          expectedVersion: note.version,
        };
        const updated = await client.setProtected(id, unprotectInput);
        await publishExternalNoteUpdate(updated);
      }
      changed++;
    } catch {
      failed++;
    }
  }
  return { changed, failed };
}
