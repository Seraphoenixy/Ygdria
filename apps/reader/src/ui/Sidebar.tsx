import { useEffect, useState, type ReactNode, type RefObject } from "react";
import { TreeFilter } from "@ygdria/workspace-ui/TreeFilter";
import { TreeBranch } from "@ygdria/workspace-ui/TreeBranch";
import { NoteOutline } from "@ygdria/workspace-ui/NoteOutline";
import type { Entry, Location } from "../api";
import { basename, key } from "@ygdria/client-core/reader";
import { locale, tr } from "./i18n";
import { InspectorPanel } from "@ygdria/workspace-ui/InspectorPanel";

type Props = { current: Location; open: (location: Location, newTab?: boolean) => void };
type DirectoryProps = Props & { dir?: string; depth?: number; visible: boolean; filter: string };

function Directory({ current, open, dir = "", depth = 0, visible, filter }: DirectoryProps) {
  const [entries, setEntries] = useState<Entry[]>();
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    const read = () =>
      window.reader.list({ root: current.root, file: dir }).then(
        (list) => {
          if (live) {
            setEntries(list);
            setFailed(false);
          }
        },
        () => {
          if (live) setFailed(true);
        },
      );
    void read();
    window.addEventListener("focus", read);
    return () => {
      live = false;
      window.removeEventListener("focus", read);
    };
  }, [current.root, dir]);
  useEffect(() => {
    const prefix = dir ? dir + "/" : "";
    if (!current.file.startsWith(prefix)) return;
    const end = current.file.indexOf("/", prefix.length);
    if (end < 0) return;
    const child = current.file.slice(prefix.length, end);
    setExpanded((old) => (old.has(child) ? old : new Set(old).add(child)));
  }, [dir, current.file]);
  if (failed) return <p>{tr("readerError")}</p>;
  if (!entries) return null;
  if (!entries.length) return <p>{tr("readerNoFiles")}</p>;
  return entries.map(({ directory, name }) => {
    const file = dir ? dir + "/" + name : name;
    if (!directory) {
      if (filter && !file.toLocaleLowerCase().includes(filter)) return null;
      return (
        <TreeBranch
          key={file}
          title={name}
          depth={depth}
          active={current.file === file}
          visible={visible}
          onSelect={(event) => {
            const location = { root: current.root, file };
            if (event.ctrlKey || event.metaKey) open(location, true);
            else open(location);
          }}
          onAuxClick={(event) => {
            if (event.button !== 1) return;
            event.preventDefault();
            open({ root: current.root, file }, true);
          }}
        />
      );
    }
    const shown = expanded.has(name);
    return (
      <TreeBranch
        key={file}
        title={name}
        active={false}
        depth={depth}
        toggle={{
          expanded: shown,
          label: name,
          onToggle: () =>
            setExpanded((old) => {
              const next = new Set(old);
              if (next.has(name)) next.delete(name);
              else next.add(name);
              return next;
            }),
        }}
      >
        {shown && (
          <Directory
            dir={file}
            depth={depth + 1}
            open={open}
            current={current}
            visible={visible}
            filter={filter}
          />
        )}
      </TreeBranch>
    );
  });
}

export function FileTree({ current, open, visible }: Props & { visible: boolean }) {
  const [filter, setFilter] = useState("");
  const [expanded, setExpanded] = useState(true);
  useEffect(() => {
    setFilter("");
    setExpanded(true);
  }, [current.file]);
  return (
    <aside id="note-tree-panel" className="note-tree-panel" inert={!visible}>
      <TreeFilter
        value={filter}
        onChange={setFilter}
        placeholder={tr("readerFilter")}
        label={tr("readerFilter")}
      />
      <nav className="note-tree" aria-label={tr("readerFiles")}>
        <TreeBranch
          title={basename(current.root)}
          depth={0}
          active={false}
          toggle={{
            expanded,
            label: basename(current.root),
            onToggle: () => setExpanded((v) => !v),
          }}
        >
          {expanded && (
            <Directory
              current={current}
              depth={1}
              open={open}
              visible={visible}
              filter={filter.trim().toLocaleLowerCase()}
            />
          )}
        </TreeBranch>
      </nav>
    </aside>
  );
}

export type ReaderPanel = "outline" | "readerStyle";

export function ReaderInspector({
  current,
  documentScrollRef,
  ready,
  visible,
  onNavigate,
  tab,
  onTabChange,
  controls,
}: {
  current?: Location;
  documentScrollRef: RefObject<HTMLElement | null>;
  ready: boolean;
  visible: boolean;
  onNavigate?: () => void;
  tab: ReaderPanel;
  onTabChange: (tab: ReaderPanel) => void;
  controls: ReactNode;
}) {
  return (
    <InspectorPanel
      tabs={["outline", "readerStyle"] as const}
      tab={tab}
      label={tr("readerSidebar")}
      onTabChange={onTabChange}
      titleFor={tr}
    >
      {tab === "readerStyle" ? (
        controls
      ) : current?.file && ready ? (
        <NoteOutline
          key={key(current)}
          documentScrollRef={documentScrollRef}
          visible={visible}
          locale={locale}
          emptyLabel={tr("readerNoHeadings")}
          onNavigate={onNavigate}
        />
      ) : (
        <p>{tr("readerNoHeadings")}</p>
      )}
    </InspectorPanel>
  );
}
