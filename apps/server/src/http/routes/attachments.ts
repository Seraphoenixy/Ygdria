import type { AttachmentService } from "@ygdria/application";
import { NotFoundError } from "@ygdria/application";
import type { FastifyInstance } from "fastify";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { httpError, MAX_ATTACHMENT_BYTES } from "../errors.js";

export interface AttachmentRouteDeps {
  attachments: Pick<
    AttachmentService,
    | "addAttachment"
    | "assertUploadAllowed"
    | "attachment"
    | "attachmentOverview"
    | "byHash"
    | "cleanOrphanFiles"
    | "clearUnusedAttachments"
    | "countUnusedAttachments"
    | "matchesHash"
    | "runStorageCleanup"
    | "openStored"
    | "reuseAttachment"
  >;
  recordOutbound: (req: { headers: Record<string, string | string[] | undefined> }) => boolean;
}

export function registerAttachmentRoutes(app: FastifyInstance, deps: AttachmentRouteDeps) {
  const { attachments, recordOutbound } = deps;

  app.get("/api/v1/attachments", async () => attachments.attachmentOverview());

  app.get("/api/v1/attachments/unused/count", async () => ({
    count: attachments.countUnusedAttachments(),
  }));

  app.delete("/api/v1/attachments/unused", async (req) => {
    const query = req.query as { scanOrphans?: string };
    if (Object.keys(query).some((key) => key !== "scanOrphans"))
      throw httpError(400, "Unexpected attachment cleanup parameter");
    const result = attachments.clearUnusedAttachments();
    if (query.scanOrphans === "0") await attachments.runStorageCleanup();
    else await attachments.cleanOrphanFiles();
    return result;
  });

  app.get("/api/v1/attachments/:id", async (req, reply) => {
    const attachment = attachments.attachment((req.params as { id: string }).id);
    const file = attachments.openStored(attachment.storageKey);
    reply.type(attachment.mimeType);
    if (!attachment.mimeType.startsWith("image/"))
      reply.header("content-disposition", "attachment");
    reply.header("x-content-type-options", "nosniff");
    reply.header("content-length", attachment.size);
    return reply.send(file);
  });

  app.get("/api/v1/attachments/by-hash/:hash/exists", async (req) => {
    const hash = (req.params as { hash: string }).hash;
    const { attachmentId, ids } = req.query as { attachmentId?: string; ids?: string };
    if (ids !== undefined) {
      if (typeof ids !== "string" || ids.split(",").length > 64)
        throw httpError(400, "Expected up to 64 attachment IDs");
      const matchedIds = ids.split(",").filter((id) => attachments.matchesHash(hash, id));
      const source = attachments.byHash(hash);
      return { exists: !!source, id: source?.id ?? null, matchedIds };
    }
    const row = attachments.byHash(hash, attachmentId);
    return {
      exists: Boolean(row),
      id: row?.id ?? null,
      ...(row && attachmentId && row.id !== attachmentId ? { canReuse: true } : {}),
    };
  });

  app.get("/api/v1/attachments/by-hash/:hash", async (req, reply) => {
    const hash = (req.params as { hash: string }).hash;
    const row = attachments.byHash(hash);
    if (!row) throw new NotFoundError("Attachment not found by hash");
    const file = attachments.openStored(row.storageKey);
    reply.type(row.mimeType);
    if (!row.mimeType.startsWith("image/")) reply.header("content-disposition", "attachment");
    reply.header("x-content-type-options", "nosniff");
    reply.header("content-length", row.size);
    return reply.send(file);
  });

  app.post("/api/v1/attachments/by-hash/:hash", async (req, reply) => {
    const hash = (req.params as { hash: string }).hash;
    const query = req.query as {
      noteId?: string;
      filename?: string;
      attachmentId?: string;
      reuse?: string;
    };
    const noteId = query.noteId;
    const filename = query.filename;
    if (!hash || !noteId || !filename)
      throw httpError(400, "hash, noteId, and filename are required");
    if (
      query.attachmentId &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        query.attachmentId,
      )
    )
      throw httpError(400, "attachmentId must be a UUID");
    if (query.reuse === "1" && !query.attachmentId)
      throw httpError(400, "attachmentId is required to reuse an attachment");
    const ext = extname(filename);
    const tempFile = join(tmpdir(), `ygdria-sync-${randomUUID()}` + ext);
    const input = {
      noteId,
      attachmentId: query.attachmentId,
      filename,
      tempFilePath: tempFile,
      maxSizeBytes: MAX_ATTACHMENT_BYTES,
      expectedContentHash: hash,
      recordSyncChange: !recordOutbound(req),
      allowTrashed: true,
    };
    const reused = await attachments.reuseAttachment(input, query.reuse === "1");
    if (reused) return { ...reused, url: "/api/v1/attachments/" + reused.id, existed: true };
    const hashCtx = createHash("sha256");
    let bytesWritten = 0;
    const tempStream = createWriteStream(tempFile);
    const hashStream = new Transform({
      transform(chunk, _encoding, callback) {
        bytesWritten += chunk.length;
        if (bytesWritten > MAX_ATTACHMENT_BYTES) {
          callback(httpError(413, "Attachment exceeds maximum size"));
          return;
        }
        hashCtx.update(chunk);
        callback(null, chunk);
      },
    });
    try {
      await pipeline(req.raw, hashStream, tempStream);
    } catch (err) {
      await unlink(tempFile).catch(() => {});
      throw err;
    }
    const computedHash = `sha256:${hashCtx.digest("hex")}`;
    if (computedHash !== hash) {
      await unlink(tempFile).catch(() => {});
      throw httpError(400, `Content hash mismatch: expected ${hash}, got ${computedHash}`);
    }
    const attachment = await attachments
      .addAttachment(input)
      .finally(() => unlink(tempFile).catch(() => {}));
    req.log.info(
      { attachmentDeduplicated: false, contentHash: hash, bytes: attachment.size },
      "stored synced attachment",
    );
    reply.code(201);
    return { ...attachment, url: `/api/v1/attachments/${attachment.id}`, existed: false };
  });
}
