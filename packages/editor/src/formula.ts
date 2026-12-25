import katex from "katex";
import "katex/dist/katex.min.css";

export function formulaClass(displayMode: boolean) {
  return `ygdria-math ${displayMode ? "ygdria-math-block" : "ygdria-math-inline"}`;
}

export function formulaMarkup(formula: string, displayMode: boolean) {
  return katex.renderToString(formula, { displayMode, trust: false, throwOnError: false });
}

export function renderFormula(element: HTMLElement, formula: string, displayMode: boolean) {
  try {
    element.innerHTML = formulaMarkup(formula, displayMode);
  } catch {
    element.textContent = formula;
  }
}
