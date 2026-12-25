import { useState } from "react";
import {
  Archive,
  Calendar,
  Ellipsis,
  FileCode2,
  FilePlus2,
  FolderTree,
  History,
  Network,
  Paperclip,
  Plus,
  Search,
  Settings,
} from "lucide-react";
import { t, type Locale, type TranslationKey } from "@ygdria/workspace-ui/i18n";
import { MobileSheet } from "./MobileSheet";

type MobileTabBarProps = {
  locale: Locale;
  treeOpen: boolean;
  activeTabId?: string;
  onToggleTree: () => void;
  onSearch: () => void;
  onHistory: () => void;
  onArchive: () => void;
  onGraph: () => void;
  onAttachments: () => void;
  onSettings: () => void;
  onCreate: (type: "text" | "code") => void;
  onToday: () => void;
  creating: boolean;
};

export function MobileTabBar({
  locale,
  treeOpen,
  activeTabId,
  onToggleTree,
  onSearch,
  onHistory,
  onArchive,
  onGraph,
  onAttachments,
  onSettings,
  onCreate,
  onToday,
  creating,
}: MobileTabBarProps) {
  const [sheet, setSheet] = useState<"create" | "more" | null>(null);
  const extra = ["archive", "graph", "attachments", "settings"].includes(activeTabId ?? "");
  const action = (key: TranslationKey, Icon: typeof Plus, run: () => void, disabled = false) => (
    <button
      type="button"
      className="mobile-sheet-action"
      disabled={disabled}
      onClick={() => {
        setSheet(null);
        run();
      }}
    >
      <Icon size={21} />
      {t(locale, key)}
    </button>
  );
  return (
    <nav className="mobile-tab-bar" aria-label={t(locale, "mobileTabBar")}>
      <button
        type="button"
        className="mobile-tab"
        aria-expanded={treeOpen}
        aria-controls="note-tree-panel"
        aria-current={
          !treeOpen && !extra && activeTabId !== "search" && activeTabId !== "history"
            ? "page"
            : undefined
        }
        onClick={onToggleTree}
      >
        <FolderTree />
        <span>{t(locale, "tabNotes")}</span>
      </button>
      <button
        type="button"
        className="mobile-tab"
        aria-current={activeTabId === "search" ? "page" : undefined}
        onClick={onSearch}
      >
        <Search />
        <span>{t(locale, "searchAction")}</span>
      </button>
      <button
        type="button"
        className="mobile-tab mobile-create"
        aria-haspopup="dialog"
        aria-expanded={sheet === "create"}
        onClick={() => setSheet("create")}
      >
        <Plus />
        <span>{t(locale, "mobileNew")}</span>
      </button>
      <button
        type="button"
        className="mobile-tab"
        aria-current={activeTabId === "history" ? "page" : undefined}
        onClick={onHistory}
      >
        <History />
        <span>{t(locale, "mobileRecent")}</span>
      </button>
      <button
        type="button"
        className="mobile-tab"
        aria-current={extra ? "page" : undefined}
        aria-haspopup="dialog"
        aria-expanded={sheet === "more"}
        onClick={() => setSheet("more")}
      >
        <Ellipsis />
        <span>{t(locale, "mobileMore")}</span>
      </button>
      {sheet && (
        <MobileSheet
          title={t(locale, sheet === "create" ? "mobileNew" : "mobileMore")}
          locale={locale}
          onClose={() => setSheet(null)}
        >
          {sheet === "create" ? (
            <>
              {action("newNote", FilePlus2, () => onCreate("text"), creating)}
              {action("mobileCodeNote", FileCode2, () => onCreate("code"), creating)}
              {action("quickTodayNote", Calendar, onToday)}
            </>
          ) : (
            <>
              {action("archivedNotes", Archive, onArchive)}
              {action("attachments", Paperclip, onAttachments)}
              {action("graphView", Network, onGraph)}
              {action("quickSettings", Settings, onSettings)}
            </>
          )}
        </MobileSheet>
      )}
    </nav>
  );
}
