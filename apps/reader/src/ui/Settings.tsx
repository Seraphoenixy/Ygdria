import { useState } from "react";
import { Sun, Moon, BookOpen } from "lucide-react";
import { tr } from "./i18n";

type Preferences = { theme: string; size: number; spacing: number; serif: boolean };
export function usePreferences() {
  const [preferences, setPreferences] = useState<Partial<Preferences>>(() => {
    const { theme, size, spacing, serif } = JSON.parse(localStorage.getItem("preferences") ?? "{}");
    return { theme, size, spacing, serif };
  });
  const settings: Preferences = {
    theme:
      preferences.theme ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"),
    size: preferences.size ?? 16,
    spacing: preferences.spacing ?? 1.65,
    serif: preferences.serif ?? true,
  };
  function update(change: Partial<Preferences>) {
    const next = { ...preferences, ...change };
    localStorage.setItem("preferences", JSON.stringify(next));
    setPreferences(next);
  }
  const controls = (
    <div className="reader-settings">
      <div className="reader-switch">
        {(
          [
            ["light", Sun, "themeLight"],
            ["paper", BookOpen, "readerPaper"],
            ["dark", Moon, "themeDark"],
          ] as const
        ).map(([theme, Icon, label]) => (
          <button
            key={theme}
            aria-pressed={theme === settings.theme}
            onClick={() => update({ theme })}
          >
            <Icon />
            {tr(label)}
          </button>
        ))}
      </div>
      <div className="reader-switch">
        <button aria-pressed={!settings.serif} onClick={() => update({ serif: false })}>
          {tr("readerSans")}
        </button>
        <button aria-pressed={settings.serif} onClick={() => update({ serif: true })}>
          {tr("readerSerif")}
        </button>
      </div>
      {(
        [
          ["size", "readerFontSize", 13, 26, 1],
          ["spacing", "readerLine", 1.3, 2.3, 0.05],
        ] as const
      ).map(([field, label, min, max, step]) => (
        <label key={field}>
          {tr(label)}
          <input
            type="range"
            min={min}
            max={max}
            step={step}
            value={settings[field]}
            onChange={(e) => update({ [field]: Number(e.target.value) })}
          />
          <output>{settings[field]}</output>
        </label>
      ))}
      <button
        type="button"
        className="reader-reset"
        onClick={() => update({ size: undefined, spacing: undefined, serif: undefined })}
      >
        {tr("readerResetTypography")}
      </button>
    </div>
  );
  return { settings, controls, preferences };
}
