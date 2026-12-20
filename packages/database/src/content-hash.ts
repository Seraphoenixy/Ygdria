import { createHash } from "node:crypto";

export function rawContentHash(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

export function stableContentHash(value: unknown) {
  return rawContentHash(stableJson(value));
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
