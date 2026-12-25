export function parseExpectedVersion(ifMatch: string | string[] | undefined) {
  const raw = Array.isArray(ifMatch) ? ifMatch[0] : ifMatch;
  const version = Number(String(raw ?? "").replaceAll('"', ""));
  if (!Number.isInteger(version) || version < 1)
    throw Object.assign(new Error("If-Match must contain the current positive note version"), {
      statusCode: 400,
    });
  return version;
}
