import { useEffect, useRef, type RefObject } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { YgdriaClient } from "@ygdria/api-client";

// 仅接受本工作区已发布响应覆盖的连续日志区间，保留其他窗口或 ETAPI 写入造成的缺口。
export function consumePublished(
  ranges: Map<number, number>,
  previous: number | undefined,
  version: number,
) {
  let cursor = previous;
  while (cursor !== undefined && cursor < version) {
    const end = ranges.get(cursor);
    if (end === undefined || end <= cursor || end > version) break;
    cursor = end;
  }
  for (const start of ranges.keys()) if (start < version) ranges.delete(start);
  return previous !== undefined && previous < version && cursor === version;
}

/** Observe local adapter writes even when remote sync is unavailable. */
export function useWorkspaceChanges(
  client: YgdriaClient,
  enabled: boolean,
  hasDraft: boolean,
  treeVersion?: RefObject<{ client: YgdriaClient; version: number } | undefined>,
  published?: Map<number, number>,
) {
  const queryClient = useQueryClient();
  const started = useRef(Date.now());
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
      started.current = Date.now();
      published?.clear();
      observed.current = undefined;
      if (treeVersion) treeVersion.current = undefined;
      pendingNoteRefresh.current = false;
      return;
    }
    if (version.data?.version === undefined) return;
    if (observed.current?.client !== client || observed.current.version !== version.data.version) {
      const previous = observed.current?.client === client ? observed.current.version : undefined;
      observed.current = { client, version: version.data.version };
      if (published && consumePublished(published, previous, version.data.version)) {
        if (!pendingNoteRefresh.current || hasDraft) return;
      } else {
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
    }
    // Keep the editor's live draft intact. The normal optimistic save path
    // handles any external body change before we refresh note queries.
    if (pendingNoteRefresh.current && !hasDraft) {
      pendingNoteRefresh.current = false;
      void queryClient.invalidateQueries({
        queryKey: ["note"],
        predicate: (query) => {
          const note = query.state.data as { workspaceVersion?: number } | undefined;
          return (
            query.state.dataUpdatedAt < started.current ||
            note?.workspaceVersion !== version.data?.version
          );
        },
      });
    }
  }, [client, enabled, hasDraft, version.data?.version, queryClient, treeVersion, published]);
}
