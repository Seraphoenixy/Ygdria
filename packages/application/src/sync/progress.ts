type ProgressStore = {
  getCursor(key: string): unknown;
  isLocalSyncCursor(key: string): boolean;
  canResumeChangeLog(cursor: number): boolean;
  hasLegacySyncPosition(peer: string, cursor: number): boolean;
  hasCompleteSyncHistory(cursor: number): boolean;
  isPeerRebaselineRequired(key: string): boolean;
  canCompletePeerRebaseline(key: string, cursor: number): boolean;
  compacted(): boolean;
  requireSnapshot(key: string): void;
  touchPeerActivity(key: string): void;
};

export function syncProgress(store: ProgressStore) {
  return {
    startPush(key: string, remote: boolean) {
      if (remote && store.compacted() && !store.getCursor(key)) store.requireSnapshot(key);
      if (store.isPeerRebaselineRequired(key)) return "peer-gated";
      store.touchPeerActivity(key);
    },
    startPull(key: string, remote: boolean, cursor: number) {
      if (store.isPeerRebaselineRequired(key)) return "peer-gated";
      if (remote && !store.canResumeChangeLog(cursor)) return "cursor-out-of-range";
      store.touchPeerActivity(key);
    },
    checkAdvance(
      key: string,
      peer: string,
      cursor: number,
      remote: boolean,
      proof: "valid" | "invalid" | "missing",
    ) {
      if (remote && !store.canResumeChangeLog(cursor)) return "cursor-out-of-range";
      const unknownPeer = remote && !store.getCursor(key);
      const confirmed =
        proof === "valid" ||
        (unknownPeer && proof === "missing" && store.hasLegacySyncPosition(peer, cursor));
      if (confirmed && unknownPeer && !store.hasCompleteSyncHistory(cursor))
        return "incomplete-history";
      if (!confirmed && unknownPeer && store.compacted()) store.requireSnapshot(key);
      if (
        !confirmed &&
        !store.isLocalSyncCursor(key) &&
        store.isPeerRebaselineRequired(key) &&
        !store.canCompletePeerRebaseline(key, cursor)
      )
        return "peer-gated";
    },
  };
}
