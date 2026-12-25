import type { NoteService } from "@ygdria/application";
import { ConflictError, NotFoundError } from "@ygdria/application";
import {
  archiveNoteSchema,
  changeProtectionSchema,
  createNoteSchema,
  movePlacementsSchema,
  noteSearchQuerySchema,
  placementSchema,
  restoreRevisionSchema,
  tagStatsQuerySchema,
  updateNoteSchema,
  type NoteSearchQuery,
} from "@ygdria/contracts";
import type { FastifyInstance } from "fastify";
import { parse } from "../errors.js";

export interface NoteRouteDeps {
  notes: Pick<
    NoteService,
    | "addPlacement"
    | "archiveSubtree"
    | "children"
    | "clearExcessRevisions"
    | "create"
    | "createToday"
    | "deletePlacement"
    | "ensureTodayNote"
    | "get"
    | "listArchivedNotes"
    | "movePlacement"
    | "movePlacements"
    | "purge"
    | "purgeTrash"
    | "recentHistory"
    | "remove"
    | "restore"
    | "restoreRevision"
    | "revisionContent"
    | "revisions"
    | "searchPage"
    | "setProtected"
    | "sizeForPlacement"
    | "tagStats"
    | "trashDetail"
    | "tree"
    | "undoPlacementDeletion"
    | "update"
    | "version"
    | "versionedTree"
    | "versionedUpdate"
    | "versionedGet"
  >;
}

export function registerNoteRoutes(app: FastifyInstance, deps: NoteRouteDeps) {
  const { notes } = deps;

  // AUTOINCREMENT's sequence survives pruning and is cheap to poll independently
  // of remote sync. External adapters write the same domain change log.
  app.get("/api/v1/tree/version", async () => ({ version: notes.version() }));
  app.get("/api/v1/tree", async (req) =>
    (req.query as { withVersion?: string }).withVersion === "1"
      ? notes.versionedTree((req.query as { metadataOnly?: string }).metadataOnly === "1")
      : notes.tree(),
  );

  app.get("/api/v1/placements/:id/children", async (req) =>
    notes.children((req.params as { id: string }).id),
  );

  app.get("/api/v1/placements/:id/size", async (req) =>
    notes.sizeForPlacement((req.params as { id: string }).id),
  );

  app.post("/api/v1/notes", async (req, reply) => {
    const n = notes.create(parse(createNoteSchema, req.body));
    reply.code(201);
    return n;
  });

  app.post("/api/v1/notes/today", async (req, reply) => {
    const input = parse(createNoteSchema, req.body);
    const n = notes.createToday({ title: input.title, content: input.content });
    reply.code(201);
    return n;
  });

  app.post("/api/v1/notes/today/ensure", async (_req, reply) => {
    const n = notes.ensureTodayNote();
    reply.code(201);
    return n;
  });

  app.get("/api/v1/notes/:id", async (req) => {
    const n = notes.versionedGet((req.params as { id: string }).id);
    if (!n) throw new NotFoundError();
    return n;
  });

  app.patch("/api/v1/notes/:id", async (req) =>
    notes.versionedUpdate((req.params as { id: string }).id, parse(updateNoteSchema, req.body)),
  );

  app.patch("/api/v1/notes/:id/archive", async (req) => {
    const archivedCount = notes.archiveSubtree(
      (req.params as { id: string }).id,
      parse(archiveNoteSchema, req.body).archived,
    );
    return { archivedCount };
  });

  app.get("/api/v1/notes/:id/revisions", async (req) =>
    notes.revisions((req.params as { id: string }).id),
  );

  app.post("/api/v1/revisions/cleanup", async (req) => {
    const limit = Number((req.body as { limit?: unknown } | undefined)?.limit);
    if (!Number.isInteger(limit) || limit < -1)
      throw new ConflictError("Revision limit must be -1 or a non-negative integer");
    return notes.clearExcessRevisions(limit);
  });

  app.get("/api/v1/notes/:id/revisions/:revisionId", async (req) =>
    notes.revisionContent(
      (req.params as { id: string; revisionId: string }).id,
      (req.params as { id: string; revisionId: string }).revisionId,
    ),
  );

  app.post("/api/v1/notes/:id/revisions/:revisionId/restore", async (req) =>
    notes.restoreRevision(
      (req.params as { id: string; revisionId: string }).id,
      (req.params as { id: string; revisionId: string }).revisionId,
      parse(restoreRevisionSchema, req.body).expectedVersion,
    ),
  );

  app.delete("/api/v1/notes/:id", async (req, reply) => {
    const result = notes.remove((req.params as { id: string }).id);
    reply.code(200);
    return result;
  });

  app.post("/api/v1/notes/:id/restore", async (req) =>
    notes.restore((req.params as { id: string }).id),
  );

  app.delete("/api/v1/notes/:id/permanent", async (req, reply) => {
    const result = notes.purge((req.params as { id: string }).id);
    reply.code(200);
    return result;
  });

  app.get("/api/v1/trash/:id", async (req) => {
    const noteId = (req.params as { id: string }).id;
    return notes.trashDetail(noteId);
  });

  app.delete("/api/v1/trash", async (req) => {
    const before = Number((req.query as { before?: string }).before);
    return notes.purgeTrash(Number.isSafeInteger(before) && before >= 0 ? before : undefined);
  });

  app.post("/api/v1/placements", async (req, reply) => {
    const b = parse(placementSchema, req.body);
    reply.code(201);
    return notes.addPlacement(b.noteId, b.parentPlacementId, b.position);
  });

  app.patch("/api/v1/placements/:id", async (req) => {
    const b = parse(placementSchema.pick({ parentPlacementId: true, position: true }), req.body);
    notes.movePlacement((req.params as { id: string }).id, b.parentPlacementId, b.position ?? 0);
    return { ok: true };
  });

  app.patch("/api/v1/placements", async (req) => {
    const b = parse(movePlacementsSchema, req.body);
    notes.movePlacements(b.placementIds, b.parentPlacementId, b.position);
    return { ok: true };
  });

  app.delete("/api/v1/placements/:id", async (req) => {
    return notes.deletePlacement((req.params as { id: string }).id);
  });

  app.post("/api/v1/placement-deletions/:id/undo", async (req) =>
    notes.undoPlacementDeletion((req.params as { id: string }).id),
  );

  app.patch("/api/v1/notes/:id/protected", async (req) =>
    notes.setProtected(
      (req.params as { id: string }).id,
      parse(changeProtectionSchema, req.body),
    ),
  );

  app.get("/api/v1/search", async (req) => {
    const input: NoteSearchQuery = parse(noteSearchQuerySchema, req.query);
    const shorthand = input.q?.match(/^tag:(.+)$/);
    if (shorthand && !input.tag) {
      input.tag = shorthand[1].trim();
      input.q = "";
    }
    const page = notes.searchPage(input);
    return input.limit !== undefined || input.offset !== undefined ? page : page.items;
  });

  app.get("/api/v1/tags", async (req) =>
    notes.tagStats(parse(tagStatsQuerySchema, req.query).placementId),
  );

  app.get("/api/v1/history", async (req) => {
    const limit = Number((req.query as { limit?: string }).limit ?? 200);
    return notes.recentHistory(
      Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 500) : 200,
      String((req.query as { includeArchived?: string }).includeArchived ?? "") === "true",
    );
  });

  app.get("/api/v1/archived", async () => notes.listArchivedNotes());
}
