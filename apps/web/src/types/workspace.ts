import type { TreePlacement } from "@ygdria/client-core/tree";
export type { TreePlacement };
export type ContextMenuState = { placement: TreePlacement; x: number; y: number } | null;

export type RecentHistoryItem = {
  id: string;
  title: string;
  path: string[];
  updatedAt: string;
  isTrashed?: boolean;
};

export type WorkspaceTab =
  | { id: "settings"; kind: "settings" }
  | { id: "search"; kind: "search" }
  | { id: "history"; kind: "history" }
  | { id: "archive"; kind: "archive" }
  | { id: "attachments"; kind: "attachments" }
  | { id: "graph"; kind: "graph" }
  | { id: string; kind: "new" }
  | { id: string; kind: "note"; noteId: string; isTrashed: boolean; placementId?: string };

export type TabMenuState = { tabId: string; x: number; y: number } | null;
