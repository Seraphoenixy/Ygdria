import { externalCommands } from "./external/index.js";
import { noteCommands } from "./notes/index.js";
import type { Notebook } from "./ports/index.js";
import { noteQueries } from "./queries/index.js";
import { reconciliation } from "./sync/reconcile.js";
import { treeCommands } from "./tree/index.js";
export { ConflictError, NotFoundError } from "@ygdria/domain";
export * from "./access/devices.js";
export * from "./attachments/index.js";
export { PatchTargetError } from "./external/index.js";
export * from "./maintenance/index.js";
export * from "./protection/index.js";
export { applySyncChanges, type SyncEntityChange } from "./sync/apply.js";
export { syncProgress } from "./sync/progress.js";

export function createNoteService(repo: Notebook) {
  const notes = noteCommands(repo);
  const tree = treeCommands(repo, notes);
  const {
    get,
    create,
    update,
    createToday,
    ensureTodayNote,
    isArchived,
    archiveNote,
    archiveSubtree,
    setProtected,
    trashDetail,
    purgePlaintextResidue,
    listArchivedNotes,
  } = notes;
  return {
    get,
    create,
    update,
    createToday,
    ensureTodayNote,
    isArchived,
    archiveNote,
    archiveSubtree,
    setProtected,
    trashDetail,
    purgePlaintextResidue,
    listArchivedNotes,
    version: repo.version,
    versionedTree: () => repo.run(() => ({ version: repo.version(), items: tree.tree() })),
    ...tree,
    ...repo.queries,
    ...noteQueries(repo, notes),
    ...externalCommands(repo, notes),
    ...reconciliation(repo, tree),
  };
}
export type NoteService = ReturnType<typeof createNoteService>;
