import { useEffect, useRef, type RefObject } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { YgdriaClient } from "@ygdria/api-client";

/** Observe local adapter writes even when remote sync is unavailable. */
export function useWorkspaceChanges(
  client: YgdriaClient,
  enabled: boolean,
  hasDraft: boolean,
  treeVersion?: RefObject<{ client: YgdriaClient; version: number } | undefined>,
) {
  const queryClient = useQueryClient();
  const observed = useRef<{ client: YgdriaClient; version: number } | undefined>(undefined);
  const pendingNoteRefresh = useRef(false);
  const version = useQuery({
    queryKey: ["workspace-version", client.getServerUrl()],
    queryFn: () => client.workspaceVersion(),
    enabled,
    retry: 1,
    refetchInterval: 2_000,
    refetchIntervalInBackground: false,
  });
  useEffect(() => {
    if (!enabled) {
      observed.current = undefined;
      if (treeVersion) treeVersion.current = undefined;
      pendingNoteRefresh.current = false;
      return;
    }
    if (version.data?.version === undefined) return;
    if (observed.current?.client !== client || observed.current.version !== version.data.version) {
      observed.current = { client, version: version.data.version };
      pendingNoteRefresh.current = true;
      const loaded = treeVersion?.current;
      if (loaded?.client !== client || loaded.version !== version.data.version)
        void queryClient.invalidateQueries({ queryKey: ["tree"] });
      for (const key of [
        "archived",
        "attachments",
        "history",
        "search",
        "tags",
        "tag-stats",
        "graph",
        "relations",
      ])
        void queryClient.invalidateQueries({ queryKey: [key] });
    }
    // Keep the editor's live draft intact. The normal optimistic save path
    // handles any external body change before we refresh note queries.
    if (pendingNoteRefresh.current && !hasDraft) {
      pendingNoteRefresh.current = false;
      void queryClient.invalidateQueries({ queryKey: ["note"] });
    }
  }, [client, enabled, hasDraft, version.data?.version, queryClient, treeVersion]);
}
