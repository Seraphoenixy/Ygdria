import type { ReconciliationRecords } from "../ports/records.js";
import {
  CALENDAR_NOTE_ID,
  SYSTEM_ROOT_NOTE_ID,
  SYSTEM_ROOT_PLACEMENT_ID,
  SYSTEM_TRASH_NOTE_ID,
  SYSTEM_TRASH_PLACEMENT_ID,
} from "@ygdria/contracts";
import { absenceAction } from "@ygdria/domain";
import { randomUUID } from "node:crypto";
import { applyNoteChange } from "../notes/apply.js";
import type { Notebook } from "../ports/index.js";
import type { treeCommands } from "../tree/index.js";
type ReconciliationStore = ReconciliationRecords &
  Pick<Notebook, "addNoteToSearchIndex" | "recordChange" | "replaceNoteLinks" | "run">;

export function reconciliation(repo: ReconciliationStore, tree: ReturnType<typeof treeCommands>) {
  const { remove, purge } = tree;
  /** Snapshot absence applies only to identities previously held by this peer.
   * Offline edits are copied under a fresh identity before permanent deletion. */
  function reconcileRemoteNotes(
    peer: string,
    presentIds: string[],
    recoverySuffix: string,
    generation = 0,
  ) {
    const present = new Set(presentIds);
    const recovered: string[] = [];
    let removed = 0;
    repo.run(() => {
      const known = repo.peerObjects(peer);
      const origins = new Map(known.map((row) => [row.id, row]));
      const candidates = generation > 0 ? repo.allIds() : known;
      const cursor = repo.outCursor(`out:${peer}`);
      for (const { id } of candidates) {
        if (
          present.has(id) ||
          [SYSTEM_ROOT_NOTE_ID, SYSTEM_TRASH_NOTE_ID, CALENDAR_NOTE_ID].includes(id)
        )
          continue;
        const origin = origins.get(id);
        const action = absenceAction(generation, origin, repo.changedLocally(id, cursor?.seq ?? 0));
        if (action === "keep") continue;
        const note = repo.absentNote(id);
        if (!note) {
          repo.forgetObject(peer, id);
          continue;
        }
        if (action === "recover") {
          const replacement = randomUUID();
          const timestamp = Date.now();
          const suffix = recoverySuffix ? ` ${recoverySuffix}` : "";
          const title = suffix && !note.title.endsWith(suffix) ? note.title + suffix : note.title;
          repo.copyNote({
            replacement,
            title,
            deletedAt: note.deletedAt,
            createdAt: timestamp,
            updatedAt: timestamp,
            id,
          });
          repo.copyPlacement({
            id: randomUUID(),
            noteId: replacement,
            parentId:
              note.deletedAt === null ? SYSTEM_ROOT_PLACEMENT_ID : SYSTEM_TRASH_PLACEMENT_ID,
            createdAt: timestamp,
            updatedAt: timestamp,
          });
          const content = repo.copyBody(replacement);
          applyNoteChange(repo, {
            id: replacement,
            type: note.type,
            protected: !!note.isProtected,
            body: content,
            kind: "created",
          });
          const revisions = repo.sourceRevisions(id);
          for (const revision of revisions) {
            const revisionId = randomUUID();
            repo.copyRevision(revisionId, replacement, revision.id);
            repo.recordChange("revision", revisionId, "created");
          }

          const placement = repo.copyPosition(replacement);
          repo.recordChange("placement", placement.id, "created");
          recovered.push(replacement);
          if (generation > 0) repo.rememberCopy(peer, replacement, generation);
        }
        const children = repo.childPositions(id);
        for (const child of children) {
          repo.rerootChild(SYSTEM_ROOT_PLACEMENT_ID, Date.now(), child.id);
          repo.recordChange("placement", child.id, "updated");
        }
        if (note.deletedAt === null) remove(id);
        purge(id);
        repo.forgetObject(peer, id);
        removed++;
      }
    });
    return { removed, recovered };
  }

  return { reconcileRemoteNotes };
}
