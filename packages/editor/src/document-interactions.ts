/** Outlines and fragment identifiers never include the text behind a mask. */
export function headingText(element: HTMLElement) {
  if (!element.querySelector("[data-ygdria-redacted]")) return element.textContent.trim();
  const label = element.cloneNode(true) as HTMLElement;
  for (const hidden of label.querySelectorAll("[data-ygdria-redacted]")) hidden.replaceWith("…");
  return label.textContent.trim();
}

function hideRedactions(root: HTMLElement) {
  root.querySelectorAll("[data-ygdria-redacted].is-revealed").forEach((element) => {
    element.classList.remove("is-revealed");
  });
}

/** Keep footnote targets and revealed text local to a single document. */
export function observeDocumentInteractions(root: HTMLElement) {
  const outside = (event: PointerEvent) => {
    if (event.target instanceof Node && !root.contains(event.target)) hideRedactions(root);
  };
  const activate = (event: MouseEvent | KeyboardEvent) => {
    if (!(event.target instanceof Element)) return;
    const target = event.target;
    if (event instanceof KeyboardEvent) {
      if (event.key !== "Enter" && event.key !== " ") return;
      if (!target.matches('[data-ygdria-footnote-ref], [data-ygdria-redacted][role="button"]'))
        return;
    }
    const mask = target.closest("[data-ygdria-redacted]");
    const revealed = mask?.classList.contains("is-revealed");
    hideRedactions(root);
    if (mask) {
      if (!revealed) mask.classList.add("is-revealed");
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const ref = target.closest<HTMLElement>("[data-ygdria-footnote-ref]");
    const id =
      ref?.dataset.footnoteId ??
      target.closest<HTMLElement>("[data-ygdria-footnote-back]")?.dataset.ygdriaFootnoteBack;
    if (!id) return;
    const selector = ref ? "[data-ygdria-footnote-def]" : "[data-ygdria-footnote-ref]";
    for (const destination of root.querySelectorAll<HTMLElement>(selector)) {
      if (destination.dataset.footnoteId !== id) continue;
      event.preventDefault();
      event.stopPropagation();
      destination.scrollIntoView({ behavior: "instant", block: "center" });
      break;
    }
  };
  root.addEventListener("click", activate, true);
  root.addEventListener("keydown", activate, true);
  root.ownerDocument.addEventListener("pointerdown", outside);
  return () => {
    root.removeEventListener("click", activate, true);
    root.removeEventListener("keydown", activate, true);
    root.ownerDocument.removeEventListener("pointerdown", outside);
  };
}
