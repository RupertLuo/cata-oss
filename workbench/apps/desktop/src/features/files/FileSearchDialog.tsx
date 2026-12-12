import { File, Folder, Search, X } from "lucide-react";
import {
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import type {
  FileSearchMatchResource,
  FileSearchResource,
  FileRootDescriptor,
  FileRootTarget,
} from "../../local-backend/contracts";
import { recordFailure } from "../../platform/error-diagnostics";
import { CatalystCombobox } from "../../ui/components/combobox/CatalystCombobox";
import { CatalystDialog } from "../../ui/components/dialog/CatalystDialog";
import { LoadingView } from "../../ui/components/feedback/Loading";
import "./files.css";

export interface FileSearchDialogProps {
  debounceMs?: number;
  limit?: number;
  onClose: () => void;
  onSearch: (
    target: FileRootTarget,
    query: string,
    limit: number,
  ) => Promise<FileSearchResource>;
  onSelect: (match: FileSearchMatchResource) => void;
  open: boolean;
  root: FileRootDescriptor;
}

export function FileSearchDialog({
  debounceMs = 250,
  limit = 50,
  onClose,
  onSearch,
  onSelect,
  open,
  root,
}: FileSearchDialogProps) {
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<FileSearchResource | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const requestSequence = useRef(0);

  useEffect(() => {
    if (!open) return;
    restoreFocusRef.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    setQuery("");
    setResult(null);
    setLoading(false);
    setFailed(false);
    requestSequence.current += 1;
    queueMicrotask(() => inputRef.current?.focus());
  }, [open, root.key]);

  useEffect(() => {
    if (!open) return;
    const normalized = query.trim();
    if (!normalized) {
      requestSequence.current += 1;
      setResult(null);
      setLoading(false);
      setFailed(false);
      return;
    }
    const sequence = ++requestSequence.current;
    const timer = window.setTimeout(() => {
      setLoading(true);
      setFailed(false);
      void onSearch(root.target, normalized, limit).then(
        (next) => {
          if (requestSequence.current !== sequence) return;
          setResult(next.query === normalized ? next : { ...next, query: normalized });
          setLoading(false);
        },
        (error) => {
          recordFailure("file-search.query", error);
          if (requestSequence.current !== sequence) return;
          setFailed(true);
          setLoading(false);
          setResult(null);
        },
      );
    }, debounceMs);
    return () => window.clearTimeout(timer);
  }, [debounceMs, limit, onSearch, open, query, root.target]);

  const close = useCallback(() => {
    requestSequence.current += 1;
    onClose();
    restoreFocusRef.current?.focus();
  }, [onClose]);

  const choose = useCallback((match: FileSearchMatchResource) => {
    onSelect(match);
    close();
  }, [close, onSelect]);

  if (!open) return null;
  return (
    <CatalystDialog.Root
      onOpenChange={(nextOpen) => {
        if (!nextOpen) close();
      }}
      open={open}
    >
      <CatalystDialog.Portal>
        <CatalystDialog.Viewport className="file-dialog-backdrop">
          <CatalystDialog.Popup
            aria-label={`搜索 ${root.label}`}
            className="file-search-dialog"
            finalFocus={restoreFocusRef}
            initialFocus={inputRef}
          >
        <header className="file-search-header">
          <div>
            <p className="file-explorer-eyebrow">{root.label}</p>
            <h2>搜索文件</h2>
          </div>
          <button aria-label="关闭文件搜索" className="file-dialog-close" onClick={close} type="button">
            <X aria-hidden="true" size={17} />
          </button>
        </header>
        <CatalystCombobox.Root<FileSearchMatchResource>
          autoComplete="none"
          filter={null}
          inline
          inputValue={query}
          isItemEqualToValue={(left, right) => (
            left !== null
            && right !== null
            && left.kind === right.kind
            && left.relativePath === right.relativePath
          )}
          itemToStringLabel={(match) => match?.name ?? ""}
          items={result?.matches ?? []}
          onInputValueChange={setQuery}
          onOpenChange={(nextOpen, details) => {
            if (!nextOpen && details.reason !== "item-press") close();
          }}
          onValueChange={(match) => {
            if (match) choose(match);
          }}
          open={open}
          value={null}
        >
          <label className="file-search-input">
            <Search aria-hidden="true" size={16} />
            <CatalystCombobox.Input
              aria-label="搜索文件"
              placeholder="输入文件名或相对路径"
              ref={inputRef}
            />
          </label>
          <div className="file-search-results">
            {!query.trim() ? (
              <p className="file-search-hint">输入内容以查找文件或文件夹</p>
            ) : loading ? (
              <LoadingView className="file-search-state" label="正在搜索…" variant="inline" />
            ) : failed ? (
              <p className="file-search-state is-error" role="alert">无法搜索文件，请重试</p>
            ) : result?.matches.length === 0 ? (
              <p className="file-search-state">未找到匹配文件</p>
            ) : result ? (
              <CatalystCombobox.List
                aria-label="文件搜索结果"
                className="file-search-list"
              >
                {(match: FileSearchMatchResource) => (
                  <CatalystCombobox.Item
                    aria-label={`${match.kind === "directory" ? "文件夹" : "文件"} ${match.relativePath}`}
                    className="file-search-option"
                    key={`${match.kind}:${match.relativePath}`}
                    value={match}
                  >
                    {match.kind === "directory"
                      ? <Folder aria-hidden="true" size={16} />
                      : <File aria-hidden="true" size={16} />}
                    <span className="file-search-copy">
                      <strong>{highlightIndices(match.name, match.indices)}</strong>
                      <span>{match.relativePath}</span>
                    </span>
                  </CatalystCombobox.Item>
                )}
              </CatalystCombobox.List>
            ) : null}
          </div>
        </CatalystCombobox.Root>
          </CatalystDialog.Popup>
        </CatalystDialog.Viewport>
      </CatalystDialog.Portal>
    </CatalystDialog.Root>
  );
}

function highlightIndices(text: string, indices: number[] | null) {
  if (!indices?.length) return text;
  const characters = Array.from(text);
  const highlighted = new Set(indices.filter((index) => index >= 0 && index < characters.length));
  const parts: Array<{ highlighted: boolean; text: string }> = [];
  for (let index = 0; index < characters.length; index += 1) {
    const isHighlighted = highlighted.has(index);
    const previous = parts.at(-1);
    if (previous?.highlighted === isHighlighted) previous.text += characters[index];
    else parts.push({ highlighted: isHighlighted, text: characters[index] });
  }
  return parts.map((part, index) => (
    <Fragment key={`${index}:${part.text}`}>
      {part.highlighted ? <mark>{part.text}</mark> : part.text}
    </Fragment>
  ));
}
