import { detectLocale, type Locale } from "@ygdria/workspace-ui/i18n";

export type TimeUnit = "seconds" | "minutes" | "hours" | "days";

/** User theme preference. "system" follows the OS `prefers-color-scheme`. */
export type ThemePreference = "light" | "dark" | "system";

export type StoredSettings = {
  locale: Locale;
  theme: ThemePreference;
  doubleClickEdit: boolean;
  trashRetentionDays: number;
  trashRetentionUnit: TimeUnit;
  revisionIntervalMinutes: number;
  revisionIntervalUnit: TimeUnit;
  revisionLimit: number;
  transferFormat: "markdown" | "html" | "json";
  syncServerUrl: string;
  syncConnectionTimeoutSeconds: number;
};

const defaultSettings: StoredSettings = {
  locale: detectLocale(),
  theme: "system",
  doubleClickEdit: true,
  trashRetentionDays: 7,
  trashRetentionUnit: "days",
  revisionIntervalMinutes: 10,
  revisionIntervalUnit: "minutes",
  revisionLimit: 3,
  transferFormat: "markdown",
  syncServerUrl: "",
  syncConnectionTimeoutSeconds: 10,
};

export function readSettings(): StoredSettings {
  try {
    const saved = window.localStorage.getItem("ygdria.settings");
    if (!saved) return defaultSettings;
    const values = JSON.parse(saved);
    const known = Object.entries(values).filter(([key]) => Object.hasOwn(defaultSettings, key));
    return { ...defaultSettings, ...Object.fromEntries(known) };
  } catch {
    return defaultSettings;
  }
}

export function writeSettings(settings: StoredSettings) {
  window.localStorage.setItem("ygdria.settings", JSON.stringify(settings));
}
