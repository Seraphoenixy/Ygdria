import { ConflictError,DeviceError,NotFoundError,PatchTargetError } from "@ygdria/application";
import type { FastifyInstance } from "fastify";

export function registerErrorHandler(app: FastifyInstance) {
  app.setErrorHandler((error, req, reply) => {
    const issue = error as Error & { statusCode?: number };
    let code: number;
    if (issue instanceof NotFoundError) code = 404;
    else if (issue instanceof ConflictError) code = 409;
    else if (issue instanceof DeviceError) {
      code =
        issue.code === "device_not_found"
          ? 404
          : issue.code === "label_required"
            ? 400
            : issue.code === "already_bootstrapped" || issue.code === "not_bootstrapped"
              ? 409
              : 401;
    } else code = issue.statusCode ?? 500;
    app.log.error({ err: issue, statusCode: code }, "request failed");
    // Internal exceptions can carry SQLite, filesystem, or implementation
    // details. Log them above, but never disclose them to an API client.
    const message = code >= 500 ? "Internal server error" : issue.message;
    // Prefer an explicit machine code (e.g. SYNC_REBASELINE_REQUIRED) when the
    // error carries one; otherwise fall back to the constructor name so existing
    // clients that branch on the code string keep working.
    const errorCode = (issue as Error & { code?: string }).code ?? issue.constructor.name;
    const readableEtapi =
      req.url.startsWith("/etapi/");
    const diagnostics =
      readableEtapi && issue instanceof PatchTargetError ? issue.diagnostics : undefined;
    reply
      .code(code)
      .send({
        error: {
          code: errorCode,
          message,
          ...(diagnostics ? { diagnostics } : {}),
          ...(readableEtapi && "currentVersion" in issue && typeof issue.currentVersion === "number"
            ? { currentVersion: issue.currentVersion }
            : {}),
          ...(req.url.startsWith("/etapi/") && code === 400 && "validationIssues" in issue
            ? { validation: issue.validationIssues }
            : {}),
        },
      });
  });
}
