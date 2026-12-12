// Boundary: read-only Monaco source preview, loaded only when a source file is opened.

import { Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { recordBestEffortFailure } from "../../platform/error-diagnostics";
import { themeColorScheme } from "../../platform/workbench-theme";
import { fileExtension } from "./preview-format";

type Monaco = typeof import("monaco-editor");
type MonacoWorker = new () => Worker;

let monacoPromise: Promise<Monaco> | null = null;

function loadMonaco(): Promise<Monaco> {
  if (monacoPromise) return monacoPromise;
  monacoPromise = Promise.all([
    import("monaco-editor/editor/editor.worker.js?worker"),
    import("monaco-editor/language/css/css.worker.js?worker"),
    import("monaco-editor/language/html/html.worker.js?worker"),
    import("monaco-editor/language/json/json.worker.js?worker"),
    import("monaco-editor/language/typescript/ts.worker.js?worker"),
  ])
    .then(([editor, css, html, json, typescript]) => {
      const workers = {
        css: css.default as MonacoWorker,
        editor: editor.default as MonacoWorker,
        html: html.default as MonacoWorker,
        json: json.default as MonacoWorker,
        typescript: typescript.default as MonacoWorker,
      };
      (
        globalThis as typeof globalThis & {
          MonacoEnvironment: {
            getWorker(_moduleId: string, label: string): Worker;
          };
        }
      ).MonacoEnvironment = {
        getWorker(_moduleId, label) {
          if (label === "json") return new workers.json();
          if (["css", "less", "scss"].includes(label)) return new workers.css();
          if (["handlebars", "html", "razor"].includes(label))
            return new workers.html();
          if (["javascript", "typescript"].includes(label))
            return new workers.typescript();
          return new workers.editor();
        },
      };
      return import("monaco-editor");
    })
    .catch((error) => {
      monacoPromise = null;
      throw error;
    });
  return monacoPromise;
}

const MONACO_LANGUAGE: Record<string, string> = {
  bash: "shell",
  c: "cpp",
  cc: "cpp",
  cs: "csharp",
  h: "cpp",
  hpp: "cpp",
  js: "javascript",
  jsx: "javascript",
  ps1: "powershell",
  py: "python",
  rb: "ruby",
  sh: "shell",
  ts: "typescript",
  tsx: "typescript",
  yml: "yaml",
};

function monacoTheme(): "vs" | "vs-dark" {
  return themeColorScheme(document.documentElement.dataset.theme) === "dark"
    ? "vs-dark"
    : "vs";
}

export function CodePreview({ code, name }: { code: string; name: string }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "failed">(
    "loading",
  );
  const extension = fileExtension(name);
  const language = MONACO_LANGUAGE[extension] ?? (extension || "plaintext");

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    let editor: ReturnType<Monaco["editor"]["create"]> | null = null;
    let themeObserver: MutationObserver | null = null;
    setStatus("loading");

    void loadMonaco()
      .then((monaco) => {
        if (disposed) return;
        editor = monaco.editor.create(host, {
          ariaLabel: `${name} 代码`,
          automaticLayout: true,
          bracketPairColorization: { enabled: true },
          cursorBlinking: "solid",
          domReadOnly: true,
          folding: true,
          fontFamily: '"JetBrains Mono", "Cascadia Code", Consolas, monospace',
          fontLigatures: false,
          fontSize: 14,
          glyphMargin: false,
          guides: { bracketPairs: true, indentation: true },
          language,
          lineDecorationsWidth: 8,
          lineHeight: 22,
          lineNumbersMinChars: 3,
          minimap: {
            enabled: true,
            maxColumn: 80,
            renderCharacters: false,
            showSlider: "mouseover",
            size: "fit",
          },
          overviewRulerBorder: false,
          overviewRulerLanes: 0,
          padding: { bottom: 24, top: 10 },
          readOnly: true,
          renderLineHighlight: "all",
          renderWhitespace: "selection",
          roundedSelection: false,
          scrollbar: {
            horizontalScrollbarSize: 10,
            verticalScrollbarSize: 10,
          },
          scrollBeyondLastLine: false,
          selectionHighlight: true,
          stickyScroll: { enabled: false },
          theme: monacoTheme(),
          value: code,
          wordWrap: "off",
        });
        themeObserver = new MutationObserver(() => {
          monaco.editor.setTheme(monacoTheme());
        });
        themeObserver.observe(document.documentElement, {
          attributeFilter: ["data-theme"],
          attributes: true,
        });
        setStatus("ready");
      })
      .catch((error) => {
        if (disposed) return;
        recordBestEffortFailure("preview.code.monaco", error);
        setStatus("failed");
      });

    return () => {
      disposed = true;
      themeObserver?.disconnect();
      editor?.dispose();
    };
  }, [code, language, name]);

  return (
    <div
      aria-label={`${name} 代码`}
      className={`document-preview-code is-${status}`}
    >
      <div className="document-preview-code-editor" ref={hostRef} />
      {status === "loading" ? (
        <div className="document-preview-code-loading" role="status">
          <Loader2
            aria-hidden="true"
            className="document-preview-spin"
            size={16}
          />
          正在加载代码编辑器…
        </div>
      ) : null}
      {status === "failed" ? (
        <pre className="document-preview-code-fallback">{code}</pre>
      ) : null}
    </div>
  );
}
