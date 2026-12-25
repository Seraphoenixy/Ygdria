import type { RelationService } from "@ygdria/database";
import type { FastifyInstance } from "fastify";
import { httpError } from "../errors.js";

export interface RelationRouteDeps {
  relations: RelationService;
}

export function registerRelationRoutes(app: FastifyInstance, deps: RelationRouteDeps) {
  const { relations } = deps;

  app.get("/api/v1/relations", async (req) => {
    const noteId = (req.query as { noteId?: string }).noteId;
    if (!noteId) throw httpError(400, "noteId is required");
    return relations.listRelations(noteId);
  });

  /** Whole-base projection for the knowledge graph view. */
  app.get("/api/v1/graph", async () => relations.graph());
}
