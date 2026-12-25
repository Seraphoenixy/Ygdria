import { useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { t, type Locale } from "@ygdria/workspace-ui/i18n";

/** Use the native modal layer so the workspace behind the sheet stays inert. */
export function MobileSheet({
  title,
  locale,
  onClose,
  children,
}: {
  title: string;
  locale: Locale;
  onClose: () => void;
  children: ReactNode;
}) {
  const label = useId();
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    const dismiss = () => dialog.close();
    const wide = window.matchMedia("(min-width: 681px)");
    wide.addEventListener("change", dismiss);
    return () => {
      wide.removeEventListener("change", dismiss);
      dialog.close();
    };
  }, []);
  return createPortal(
    <dialog
      ref={ref}
      className="mobile-sheet"
      aria-labelledby={label}
      onClose={(event) => {
        if (!event.currentTarget.open) onClose();
      }}
      onClick={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="mobile-sheet-panel">
        <div className="mobile-sheet-heading">
          <h2 id={label}>{title}</h2>
          <button type="button" aria-label={t(locale, "close")} onClick={onClose}>
            <X size={20} />
          </button>
        </div>
        <div className="mobile-sheet-body">{children}</div>
      </div>
    </dialog>,
    document.body,
  );
}
