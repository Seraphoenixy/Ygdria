import React, { type ReactNode } from "react";
import { WorkspaceFrame } from "@ygdria/workspace-ui/WorkspaceFrame";
import type { Locale } from "@ygdria/workspace-ui/i18n";
import { RefreshCw } from "lucide-react";

export interface WorkspaceLayoutProps {
  treeCollapsed: boolean;
  showInspector: boolean;
  inspectorCollapsed: boolean;
  hasWindowControls: boolean;
  locale: Locale;
  importInputRef?: React.RefObject<HTMLInputElement | null>;
  importAccept: string;
  onImport: (event: React.ChangeEvent<HTMLInputElement>) => void;
  toastMessage?: string;
  syncStatusMessage?: string;
  onDismissContextMenus: () => void;
  children: ReactNode;
}

export function WorkspaceLayout({
  treeCollapsed,
  showInspector,
  inspectorCollapsed,
  hasWindowControls,
  locale,
  importInputRef,
  importAccept,
  onImport,
  toastMessage,
  syncStatusMessage,
  onDismissContextMenus,
  children,
}: WorkspaceLayoutProps) {
  return (
    <WorkspaceFrame
      locale={locale}
      treeCollapsed={treeCollapsed}
      inspectorCollapsed={!showInspector || inspectorCollapsed}
      hasWindowControls={hasWindowControls}
      onClick={onDismissContextMenus}
    >
      {importInputRef && <input
        ref={importInputRef}
        className="file-import-input"
        type="file"
        accept={importAccept}
        multiple
        onChange={onImport}
      />}
      {syncStatusMessage ? (
        <div className="sync-status-toast" role="status" aria-live="polite">
          <RefreshCw size={14} className="sync-status-spinner" aria-hidden="true" />
          <span>{syncStatusMessage}</span>
        </div>
      ) : toastMessage ? (
        <div className="import-complete-toast" role="status">
          {toastMessage}
        </div>
      ) : null}
      {children}
    </WorkspaceFrame>
  );
}
