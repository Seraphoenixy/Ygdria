import { Maximize2, Minimize2 } from "lucide-react";
import { t, type Locale } from "../../lib/i18n";

type FocusModeButtonProps = {
  locale: Locale;
  active?: boolean;
  onToggle: () => void;
};

export function FocusModeButton({ locale, active, onToggle }: FocusModeButtonProps) {
  return (
    <button
      type="button"
      className="toolbar-icon focus-action"
      onClick={(event) => {
        if (event.detail) event.currentTarget.blur();
        onToggle();
      }}
      title={t(locale, active ? "exitReadingMode" : "readingMode")}
      aria-label={t(locale, active ? "exitReadingMode" : "readingMode")}
      aria-pressed={active}
      aria-keyshortcuts="F11"
    >
      {active ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
    </button>
  );
}
