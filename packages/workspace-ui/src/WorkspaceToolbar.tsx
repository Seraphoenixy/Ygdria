import type { ReactNode } from "react";
import { PanelRight } from "lucide-react";
import { t, type Locale } from "./i18n";

export function WorkspaceToolbar({
  locale,
  leading,
  breadcrumb,
  children,
  showInspector,
  inspectorCollapsed,
  onToggleInspector,
}: {
  locale: Locale;
  leading?: ReactNode;
  breadcrumb: ReactNode;
  children: ReactNode;
  showInspector?: boolean;
  inspectorCollapsed?: boolean;
  onToggleInspector?: () => void;
}) {
  return (
    <header className="note-toolbar">
      {leading}
      <div className="crumb">{breadcrumb}</div>
      <div className="toolbar-actions">
        {children}
        {showInspector && onToggleInspector && (
          <button
            type="button"
            className="toolbar-icon inspector-toolbar-toggle"
            title={t(locale, inspectorCollapsed ? "inspectorExpand" : "inspectorCollapse")}
            aria-label={t(locale, inspectorCollapsed ? "inspectorExpand" : "inspectorCollapse")}
            onClick={onToggleInspector}
          >
            <PanelRight size={18} />
          </button>
        )}
      </div>
    </header>
  );
}
