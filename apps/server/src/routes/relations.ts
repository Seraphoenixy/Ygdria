import type { FastifyInstance } from "fastify";
import { RelationService } from "@ygdria/domain";
import { httpError } from "../http/errors.js";
import type { SqliteDatabase } from "@ygdria/database";

export interface RelationRouteDeps {
  sqlite: SqliteDatabase;
}

export function registerRelationRoutes(app: FastifyInstance, deps: RelationRouteDeps) {
  const relations = new RelationService({ sqlite: deps.sqlite });

  app.get("/api/v1/relations", async (req) => {
    const noteId = (req.query as { noteId?: string }).noteId;
    if (!noteId) throw httpError(400, "noteId is required");
    return relations.listRelations(noteId);
  });

  /** Whole-base projection for the knowledge graph view. */
  app.get("/api/v1/graph", async () => relations.graph());
}
