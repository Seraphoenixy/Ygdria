import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { CodeXml, Maximize2, Minus, Plus, Scan, Workflow, X } from "lucide-react";
import { CopyCodeButton } from "./CopyCodeButton.js";
import { useCodeBlockHost } from "../code-block-host.js";
import { renderDiagram } from "./renderDiagram.js";

type DiagramImage = { src: string; width: number; height: number };

type View = { x: number; y: number; scale: number };
const centered: View = { x: 0, y: 0, scale: 1 };

function Preview({ image, close }: { image: DiagramImage; close: () => void }) {
  const { tr } = useCodeBlockHost();
  const dialog = useRef<HTMLDialogElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; pointer: number }>(null);
  const [view, setView] = useState(centered);
  function fit(opening = false) {
    const box = canvas.current!;
    const width = (box.clientWidth - 48) / image.width;
    const height = (box.clientHeight - 48) / image.height;
    const scale = Math.min(1.5, width, opening ? Math.max(1, height) : height);
    setView({ x: 0, y: Math.max(0, (image.height * scale - box.clientHeight + 48) / 2), scale });
  }
  function constrain(next: View) {
    const box = canvas.current!;
    const bound = (offset: number, size: number, viewport: number) => {
      const limit = Math.max(0, (size * next.scale - viewport) / 2 + 32);
      return Math.min(limit, Math.max(-limit, offset));
    };
    return {
      ...next,
      x: bound(next.x, image.width, box.clientWidth),
      y: bound(next.y, image.height, box.clientHeight),
    };
  }
  function zoom(factor: number, x = 0, y = 0) {
    setView((old) => {
      const scale = Math.min(6, Math.max(Math.min(old.scale, 0.08), old.scale * factor));
      return constrain({
        scale,
        x: x + ((old.x - x) * scale) / old.scale,
        y: y + ((old.y - y) * scale) / old.scale,
      });
    });
  }
  useLayoutEffect(() => {
    const panel = dialog.current!;
    panel.showModal();
    const box = canvas.current!;
    const observer = new ResizeObserver(() => fit(true));
    observer.observe(box);
    fit(true);
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = box.getBoundingClientRect();
      zoom(
        Math.exp(-Math.max(-200, Math.min(200, event.deltaY)) * 0.002),
        event.clientX - rect.left - rect.width / 2,
        event.clientY - rect.top - rect.height / 2,
      );
    };
    box.addEventListener("wheel", wheel, { passive: false });
    return () => {
      box.removeEventListener("wheel", wheel);
      observer.disconnect();
      panel.close();
    };
  }, [image]);
  return (
    <dialog
      className="diagram-modal"
      ref={dialog}
      onClose={close}
      onDoubleClick={(event) => event.stopPropagation()}
      aria-label="Mermaid"
      onKeyDown={(event) => {
        if (event.key === "+" || event.key === "=") zoom(1.25);
        else if (event.key === "-") zoom(0.8);
        else if (event.key === "0") fit();
        else if (event.key === "1") setView(centered);
        else if (event.key === "ArrowUp" || event.key === "ArrowDown")
          setView(constrain({ ...view, y: view.y + (event.key === "ArrowUp" ? 64 : -64) }));
        else return;
        event.preventDefault();
      }}
    >
      <div className="diagram-tools">
        <Workflow />
        Mermaid
        <div className="diagram-zoom">
          <button title={tr("readerZoomOut")} onClick={() => zoom(0.8)}>
            <Minus />
          </button>
          <button title={tr("readerActualSize")} onClick={() => setView(centered)}>
            {Math.round(view.scale * 100)}%
          </button>
          <button title={tr("readerZoomIn")} onClick={() => zoom(1.25)}>
            <Plus />
          </button>
          <button title={tr("readerFit")} onClick={() => fit()}>
            <Scan />
          </button>
        </div>
        <button
          title={tr("close")}
          aria-label={tr("close")}
          onClick={() => dialog.current?.close()}
        >
          <X />
        </button>
      </div>
      <div
        ref={canvas}
        className="diagram-canvas"
        onDoubleClick={() => (view.scale === 1 ? fit() : setView(centered))}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = {
            x: event.clientX - view.x,
            y: event.clientY - view.y,
            pointer: event.pointerId,
          };
        }}
        onPointerMove={(event) => {
          const start = drag.current;
          if (!start || start.pointer !== event.pointerId) return;
          setView(constrain({ ...view, x: event.clientX - start.x, y: event.clientY - start.y }));
        }}
        onLostPointerCapture={() => {
          drag.current = null;
        }}
      >
        <img
          alt="Mermaid"
          src={image.src}
          draggable={false}
          style={{
            width: image.width * view.scale,
            height: image.height * view.scale,
            transform: "translate(-50%, -50%) translate(" + view.x + "px," + view.y + "px)",
          }}
        />
      </div>
    </dialog>
  );
}

function watchTheme(changed: () => void) {
  const observer = new MutationObserver(changed);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  return () => observer.disconnect();
}

function currentTheme() {
  return document.documentElement.dataset.theme ?? "light";
}

type DiagramProps = {
  code: string;
  onSourceChange?: (visible: boolean) => void;
  // 笔记源码由 ProseMirror 持有，切换预览时保留原来的 contentDOM。
  editor?: { editable: boolean; languagePicker: ReactNode };
};

export function Diagram({ code, editor, onSourceChange }: DiagramProps) {
  const host = useCodeBlockHost();
  const { tr, imageMode, diagramMode, diagramScope = host } = host;
  const theme = useSyncExternalStore(watchTheme, currentTheme, () => "light");
  const [result, setResult] = useState<{
    code: string;
    theme: string;
    imageMode: string;
    image: DiagramImage | null;
  }>();
  const image =
    result?.code === code && result.theme === theme && result.imageMode === imageMode
      ? result.image
      : undefined;
  const [previewCode, setPreviewCode] = useState<string | null>(editor?.editable ? null : code);
  const source = previewCode === null || (!!editor?.editable && previewCode !== code);
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    const src = result?.image?.src;
    if (src?.startsWith("blob:")) return () => URL.revokeObjectURL(src);
  }, [result]);
  const requestPreview = useCallback(() => {
    if (source || image !== undefined) return;
    const controller = new AbortController();
    const { signal } = controller;
    const preview = renderDiagram(code, theme, diagramScope, signal, diagramMode);
    const failed = () => {
      if (!signal.aborted) setResult({ code, theme, imageMode, image: null });
    };
    function show({ svg, width, height }: Awaited<typeof preview>) {
      if (signal.aborted) return;
      try {
        // 笔记服务允许 blob 图片，Reader 的本地页面仅允许 data 图片。
        const src =
          imageMode === "blob"
            ? URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }))
            : "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
        setResult({ code, theme, imageMode, image: { src, width, height } });
      } catch {
        failed();
      }
    }
    // Reader 命中缓存时在本帧内更新图片。Blob URL 在挂载确认后创建。
    if (imageMode === "data" && "svg" in preview) show(preview);
    else void Promise.resolve(preview).then(show, failed);
    return () => controller.abort();
  }, [code, theme, source, image, imageMode, diagramScope, diagramMode]);
  useLayoutEffect(() => {
    if (diagramMode === "reader") return requestPreview();
  }, [diagramMode, requestPreview]);
  useEffect(() => {
    if (diagramMode === "note") return requestPreview();
  }, [diagramMode, requestPreview]);
  const showCode = source || image === null;
  useLayoutEffect(() => onSourceChange?.(showCode), [onSourceChange, showCode]);
  return (
    <figure className="diagram" data-source={showCode} contentEditable={false}>
      <div className="diagram-tools">
        <Workflow />
        {editor?.editable ? editor.languagePicker : "Mermaid"}
        <div className="diagram-switch">
          <button
            aria-pressed={!showCode}
            disabled={image === null}
            onClick={() => setPreviewCode(code)}
          >
            {tr("readerPreview")}
          </button>
          <button aria-pressed={showCode} onClick={() => setPreviewCode(null)}>
            <CodeXml />
            {tr("readerCode")}
          </button>
        </div>
        <CopyCodeButton code={code} diagram />
        <button
          disabled={!image}
          title={tr("readerZoom")}
          aria-label={tr("readerZoom")}
          onClick={() => setExpanded(true)}
        >
          <Maximize2 />
        </button>
      </div>
      {image === null && <small>{tr("readerDiagram")}</small>}
      {showCode && !editor && (
        <pre className="diagram-source">
          <code>{code}</code>
        </pre>
      )}
      {image ? (
        <div className="diagram-scroll">
          <button
            className="diagram-preview"
            title={tr("readerZoom")}
            onClick={() => setExpanded(true)}
          >
            <img
              alt="Mermaid"
              src={image.src}
              style={{ width: image.width }}
              onError={() => setResult({ code, theme, imageMode, image: null })}
            />
          </button>
        </div>
      ) : (
        !showCode && <div className="loading">Mermaid …</div>
      )}
      {image &&
        expanded &&
        createPortal(<Preview image={image} close={() => setExpanded(false)} />, document.body)}
    </figure>
  );
}
