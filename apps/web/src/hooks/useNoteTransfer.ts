import { useRef } from "react";
import type { YgdriaClient } from "@ygdria/api-client";
import { t, type Locale } from "@ygdria/workspace-ui/i18n";
import { readSettings } from "../settings/settingsStore";
import type { TreePlacement } from "../types/workspace";
import type { ProtectedClientSession } from "@ygdria/client-core/protection/client-crypto";
import { createTransfer, type ImportSummary } from "@ygdria/client-core/transfer";
export {
  type ImportSummary,
  type MarkdownExportNote,
  buildMarkdownExportArchive,
  markdownArchiveFilename,
  markdownDownloadFilename,
} from "@ygdria/client-core/transfer";
type UseNoteTransferOptions = {
  client: YgdriaClient;
  tree: TreePlacement[];
  locale: Locale;
  refreshTree: () => void;
  /** Client-side protected session; when unlocked, protected notes can be exported as plaintext. */
  session: ProtectedClientSession;
  /** Whether the protected session is currently unlocked. */
  unlocked: boolean;
  onImportComplete: (summary: ImportSummary) => void;
};

export function useNoteTransfer({
  client,
  tree,
  locale,
  refreshTree,
  session,
  unlocked,
  onImportComplete,
}: UseNoteTransferOptions) {
  const importInputRef = useRef<HTMLInputElement>(null);
  const importTargetRef = useRef<string>(undefined);

  const openImportDialog = (targetPlacementId: string) => {
    importTargetRef.current = targetPlacementId;
    importInputRef.current?.click();
  };

  const { exportPlacements, importFiles } = createTransfer({
    client,
    tree,
    session,
    unlocked,
    readFormat: () => readSettings().transferFormat,
    text: (key) => t(locale, key),
    download(blob, filename) {
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = filename;
      try {
        link.click();
      } finally {
        URL.revokeObjectURL(link.href);
      }
    },
  });
  const importNotes = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const files = Array.from(input.files ?? []);
    if (files.length === 0) return;
    const parentPlacementId = importTargetRef.current;
    input.value = "";
    const summary = await importFiles(files, parentPlacementId);
    refreshTree();
    onImportComplete(summary);
  };

  return { importInputRef, openImportDialog, exportPlacements, importNotes };
}
