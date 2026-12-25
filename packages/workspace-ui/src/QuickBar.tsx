import type { ReactNode } from "react";
import { ChevronsLeft } from "lucide-react";
import { t, type Locale } from "./i18n";

export function QuickButton({
  label,
  active = false,
  className = "",
  disabled = false,
  onClick,
  children,
}: {
  label: string;
  active?: boolean;
  className?: string;
  disabled?: boolean;
  onClick?: () => void;
  children: ReactNode;
}) {
  return (
    <button
      className={`quickbar-button ${active ? "active" : ""} ${className}`}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

export function QuickBar({
  locale,
  primary,
  children,
  collapsed,
  onToggleCollapse,
}: {
  locale: Locale;
  primary: ReactNode;
  children: ReactNode;
  collapsed: boolean;
  onToggleCollapse?: () => void;
}) {
  return (
    <nav className="quickbar" aria-label={t(locale, "quickActions")}>
      <div className="quickbar-top">{primary}</div>
      <div className="quickbar-bottom">
        {children}
        {onToggleCollapse && (
          <QuickButton
            className="quickbar-collapse"
            label={t(locale, collapsed ? "quickExpand" : "quickCollapse")}
            onClick={onToggleCollapse}
          >
            <ChevronsLeft />
          </QuickButton>
        )}
      </div>
    </nav>
  );
}
