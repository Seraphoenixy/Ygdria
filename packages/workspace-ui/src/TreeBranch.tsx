import { ChevronRight, FileText } from "lucide-react";
import type { CSSProperties, HTMLAttributes, MouseEventHandler, ReactNode } from "react";

type Toggle = { expanded: boolean; label: string; onToggle: () => void };

type Props = {
  title: string;
  depth: number;
  active: boolean;
  visible?: boolean;
  onAuxClick?: MouseEventHandler<HTMLButtonElement>;
  rowProps?: HTMLAttributes<HTMLDivElement>;
  leafIcon?: ReactNode;
  prefix?: ReactNode;
  labelClass?: string;
  actions?: ReactNode;
  children?: ReactNode;
} & (
  | { onSelect: MouseEventHandler<HTMLButtonElement>; toggle?: Toggle }
  | { onSelect?: never; toggle: Toggle }
);

function reveal(element: HTMLDivElement | null) {
  element?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}

export function TreeBranch({
  title,
  depth,
  active,
  visible = true,
  toggle,
  onSelect,
  onAuxClick,
  rowProps,
  leafIcon,
  prefix,
  labelClass,
  actions,
  children,
}: Props) {
  const indent = depth * 10;
  const toggleClass = `tree-toggle visible${toggle?.expanded ? " expanded" : ""}`;
  const arrow = <ChevronRight size={17} aria-hidden />;

  return (
    <div
      className={toggle ? "tree-branch has-children" : "tree-branch"}
      style={{ "--tree-indent": `${indent}px` } as CSSProperties}
    >
      <div
        {...rowProps}
        ref={active && visible ? reveal : undefined}
        className={["tree-item", active && "active", rowProps?.className].filter(Boolean).join(" ")}
        style={
          {
            "--phone-indent": `${depth * 12}px`,
          } as CSSProperties
        }
      >
        <button
          type="button"
          className="tree-select-hit"
          title={title}
          aria-label={title}
          aria-current={active ? "page" : undefined}
          aria-expanded={onSelect ? undefined : toggle.expanded}
          onClick={onSelect ?? toggle.onToggle}
          onAuxClick={onAuxClick}
        />
        {toggle ? (
          !onSelect ? (
            <span className={toggleClass} aria-hidden>
              {arrow}
            </span>
          ) : (
            <button
              type="button"
              className={toggleClass}
              aria-label={toggle.label}
              aria-expanded={toggle.expanded}
              onClick={(event) => {
                event.stopPropagation();
                toggle.onToggle();
              }}
            >
              {arrow}
            </button>
          )
        ) : (
          <>
            <span className="tree-toggle" aria-hidden />
            {leafIcon ?? <FileText className="tree-icon" size={16} />}
          </>
        )}
        {prefix}
        <span className={labelClass ? `tree-label ${labelClass}` : "tree-label"}>{title}</span>
        {actions}
      </div>
      {children}
    </div>
  );
}
