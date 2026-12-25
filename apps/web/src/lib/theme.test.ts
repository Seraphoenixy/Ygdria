// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";
import { t } from "@ygdria/workspace-ui/i18n";
import { readSettings, writeSettings } from "../settings/settingsStore";
import { applyTheme } from "./theme";

// REQ-045
it("按存储的语言取词，仅跟随系统时随系统明暗变化", () => {
  const settings = readSettings();
  const media = vi.fn();
  vi.stubGlobal("matchMedia", media);
  try {
    for (const locale of ["zh-CN", "en"] as const) {
      for (const theme of ["light", "dark", "system"] as const) {
        writeSettings({ ...settings, locale, theme });
        expect(t(readSettings().locale, "rootNode")).toBe(locale === "zh-CN" ? "根节点" : "Root");
        for (const system of ["dark", "light"] as const) {
          media.mockReturnValue({ matches: system === "dark" });
          applyTheme();
          expect(document.documentElement.dataset.theme).toBe(theme === "system" ? system : theme);
        }
      }
    }
  } finally {
    window.localStorage.clear();
    delete document.documentElement.dataset.theme;
    vi.unstubAllGlobals();
  }
});
