import { useId, type ReactNode } from "react";

export function InspectorPanel<T extends string>({
  tabs,
  tab,
  label,
  titleFor,
  onTabChange,
  children,
}: {
  tabs: readonly T[];
  tab: T;
  label: string;
  titleFor: (key: T) => ReactNode;
  onTabChange: (key: T) => void;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <aside className="note-inspector tabbed-inspector" aria-label={label}>
      <div className="inspector-tabs" role="tablist" aria-label={label}>
        {tabs.map((key, index) => (
          <button
            key={key}
            id={`${id}-${key}`}
            type="button"
            role="tab"
            aria-selected={tab === key}
            aria-controls={`${id}-panel`}
            tabIndex={tab === key ? 0 : -1}
            onClick={() => onTabChange(key)}
            onKeyDown={(event) => {
              let next: number;
              switch (event.key) {
                case "ArrowLeft":
                  next = (index + tabs.length - 1) % tabs.length;
                  break;
                case "ArrowRight":
                  next = (index + 1) % tabs.length;
                  break;
                case "Home":
                  next = 0;
                  break;
                case "End":
                  next = tabs.length - 1;
                  break;
                default:
                  return;
              }
              event.preventDefault();
              onTabChange(tabs[next]);
              document.getElementById(`${id}-${tabs[next]}`)?.focus();
            }}
          >
            {titleFor(key)}
          </button>
        ))}
      </div>
      <div
        key={tab}
        className="inspector-body"
        id={`${id}-panel`}
        role="tabpanel"
        aria-labelledby={`${id}-${tab}`}
        tabIndex={0}
      >
        {children}
      </div>
    </aside>
  );
}
