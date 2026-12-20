import { skipToken, useQuery } from "@tanstack/react-query";
import type { YgdriaClient } from "@ygdria/api-client";

export function useTagStats(
  client: YgdriaClient | undefined,
  placementId: string | undefined,
  enabled: boolean,
) {
  return useQuery({
    queryKey: ["tag-stats", client?.getServerUrl(), placementId],
    queryFn: client ? () => client.tagStats(placementId) : skipToken,
    enabled: !!client && enabled,
    staleTime: 30_000,
  });
}
