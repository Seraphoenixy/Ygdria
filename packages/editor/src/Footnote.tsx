import type { ReactNode } from "react";
import { useCodeBlockHost } from "./code-block-host.js";

export function FootnoteContent({ id, children }: { id: string; children: ReactNode }) {
  const { tr } = useCodeBlockHost();
  return (
    <>
      <span className="ygdria-footnote-label" contentEditable={false}>
        {id}.
      </span>
      {children}
      <button
        type="button"
        className="ygdria-footnote-back"
        data-ygdria-footnote-back={id}
        contentEditable={false}
        title={tr("footnoteBack")}
        aria-label={tr("footnoteBack")}
      >
        ↩
      </button>
    </>
  );
}
