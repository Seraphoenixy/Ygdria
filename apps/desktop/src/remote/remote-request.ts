/** Fetch and consume a remote response under one deadline. */
export async function readRemoteResponse(url: string, init: RequestInit, timeoutMs: number) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const isBinary = !response.headers.get("content-type")?.includes("application/json");
    const body = isBinary ? await response.arrayBuffer() : await response.text();
    return { response, body, isBinary };
  } catch (error) {
    if (controller.signal.aborted)
      throw new Error(`Remote request timed out after ${timeoutMs / 1000}s`);
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

// Electron logs every rejected IPC invocation. Return transport failures as data
// so the renderer can report a single failure after the request retries finish.
export async function readRemoteResponseForIpc(url: string, init: RequestInit, timeoutMs: number) {
  try {
    return await readRemoteResponse(url, init, timeoutMs);
  } catch (error) {
    const cause = error instanceof Error ? error.cause : undefined;
    const code = cause && typeof cause === "object" && "code" in cause ? String(cause.code) : "";
    const transportError =
      error instanceof Error && error.message.startsWith("Remote request timed out")
        ? error.message
        : `Remote request failed${code ? ` (${code})` : ""}`;
    return { transportError };
  }
}
