import { useMemo, useState } from "react";

export type NoteWidth = "auto" | "full";
export type NoteWidthControl = { value: NoteWidth; onChange: (value: NoteWidth) => void };

function readWidth(key: string): NoteWidth {
  try {
    return localStorage.getItem(key) === "full" ? "full" : "auto";
  } catch {
    return "auto";
  }
}

export function useNoteWidth(id: string | undefined) {
  const [overrides, setOverrides] = useState(() => new Map<string, NoteWidth>());
  const key = id && "ygdria.width." + id;
  const value = useMemo(
    () => (key ? overrides.get(key) ?? readWidth(key) : "auto"),
    [key, overrides],
  );

  function setWidth(next: NoteWidth) {
    if (!key || next === value) return;
    setOverrides((previous) => new Map(previous).set(key, next));
    try {
      if (next === "full") localStorage.setItem(key, next);
      else localStorage.removeItem(key);
    } catch {
      // The window retains the preference when storage is unavailable.
    }
  }

  return { value, setWidth };
}
