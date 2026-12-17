import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { EtapiError, EtapiNetworkError } from "../client/etapi-client.js";

export function success(data: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    ...(data !== null && typeof data === "object" && !Array.isArray(data)
      ? { structuredContent: data as Record<string, unknown> }
      : {}),
  };
}

export function compactMutationResult(data: unknown): unknown {
  if (data !== null && typeof data === "object" && !Array.isArray(data)) {
    const record = data as Record<string, unknown>;
    if (typeof record.id === "string" && typeof record.version === "number") {
      return {
        id: record.id,
        version: record.version,
        ...(typeof record.updatedAt === "string" ? { updatedAt: record.updatedAt } : {}),
      };
    }
  }
  return data;
}

export function errorDetails(error: unknown): Record<string, unknown> {
  const message =
    error instanceof EtapiError || error instanceof EtapiNetworkError
      ? error.message
      : error instanceof Error
        ? error.message
        : "Unexpected error while communicating with Ygdria ETAPI.";
  return {
    message,
    ...(error instanceof EtapiError
      ? {
          status: error.status,
          details: error.status < 500 ? error.details : undefined,
        }
      : {}),
    nextAction:
      error instanceof EtapiError
        ? ((
            {
              401: "Enable AI and external access in Ygdria settings, then call again.",
              403: "Enable AI and external access in Ygdria settings; use a local native client.",
              404: "Resolve the target again.",
              409: "Read current state and reconsider the change.",
              422: "Read current content and regenerate unique edit targets.",
            } as Record<number, string>
          )[error.status] ?? "Correct the request using the error details.")
        : error instanceof EtapiNetworkError
          ? "Check connectivity. Retry reads freely; retry creates or appends only with the same idempotency key within 30 days."
          : "Correct parameters or local configuration using the message.",
  };
}

export function failure(error: unknown): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify(errorDetails(error)),
      },
    ],
  };
}

export async function runBatch<T>(
  entries: T[],
  run: (entry: T) => Promise<unknown>,
  meta: (entry: T) => Record<string, unknown>,
): Promise<{
  items: unknown[];
  processed: number;
  unprocessed: T[];
}> {
  const items: unknown[] = [];
  for (const entry of entries) {
    try {
      items.push({ ...meta(entry), ok: true, result: await run(entry) });
    } catch (error) {
      items.push({ ...meta(entry), ok: false, error: errorDetails(error) });
      if (
        error &&
        typeof error === "object" &&
        "status" in error &&
        (error.status === 401 || error.status === 403)
      ) {
        break;
      }
    }
  }
  return {
    items,
    processed: items.length,
    unprocessed: entries.slice(items.length),
  };
}

export async function versionConflict(
  client: { getNote(noteId: string, format: "markdown"): Promise<unknown> },
  noteId: string,
): Promise<CallToolResult> {
  try {
    const latest = await client.getNote(noteId, "markdown");
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({
            error: "version_conflict",
            message:
              "The note changed. Re-evaluate the requested edit against this latest state; do not retry the old version.",
            latest,
          }),
        },
      ],
    };
  } catch (error) {
    return failure(error);
  }
}
