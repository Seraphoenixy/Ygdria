import { Copy, Minus, Square, X } from "lucide-react";
import { useState, type ReactNode } from "react";

import { t, type Locale } from "./i18n";

type WindowAction = "minimize" | "toggle-maximize" | "close";

export function WindowControls({
  children,
  onControl,
  locale,
}: {
  children?: ReactNode;
  onControl: (action: WindowAction) => Promise<boolean>;
  locale: Locale;
}) {
  const [isMaximized, setIsMaximized] = useState(false);
  const control = async (action: WindowAction) => {
    const maximized = await onControl(action);
    if (typeof maximized === "boolean") setIsMaximized(maximized);
  };

  return (
    <div className="window-controls" aria-label={t(locale, "windowControls")}>
      {children}
      <button
        aria-label={t(locale, "windowMinimize")}
        title={t(locale, "windowMinimize")}
        onClick={() => void control("minimize")}
      >
        <Minus size={17} />
      </button>
      <button
        aria-label={t(locale, isMaximized ? "windowRestore" : "windowMaximize")}
        title={t(locale, isMaximized ? "windowRestore" : "windowMaximize")}
        onClick={() => void control("toggle-maximize")}
      >
        {isMaximized ? <Copy size={14} /> : <Square size={14} />}
      </button>
      <button
        className="window-close"
        aria-label={t(locale, "close")}
        title={t(locale, "close")}
        onClick={() => void control("close")}
      >
        <X size={18} />
      </button>
    </div>
  );
}
