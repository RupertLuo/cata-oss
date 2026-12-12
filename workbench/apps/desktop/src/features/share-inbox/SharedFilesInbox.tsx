import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, Check, ChevronDown, FileText, FolderOpen, MessageSquare, Paperclip, Plus, Search, Settings2, X } from "lucide-react";
import type { TurnAttachment } from "../../local-backend/contracts";
import { CatalystDialog } from "../../ui/components/dialog/CatalystDialog";
import { hasShareInboxSupport, shareInbox, type SharedBatch } from "../../platform/share-inbox";
import "./share-inbox.css";

export const OPEN_SHARE_INBOX = "cata:open-share-inbox";

export interface ShareConversationTarget { id: string; title: string; project?: string }

export function SharedFilesInbox({ enabled, onImport, threads = [], currentThreadId = null }: {
  enabled: boolean;
  threads?: ShareConversationTarget[];
  currentThreadId?: string | null;
  onImport(attachments: TurnAttachment[], threadId: string | null): void;
}) {
  const bridge = hasShareInboxSupport() ? shareInbox : undefined;
  const [batches, setBatches] = useState<SharedBatch[]>([]);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [selectedId, setSelectedId] = useState<string>();
  const [targetId, setTargetId] = useState<string | null>(null);
  const [choosingTarget, setChoosingTarget] = useState(false);
  const [query, setQuery] = useState("");
  const latest = useRef({ threads, currentThreadId, onImport });
  latest.current = { threads, currentThreadId, onImport };
  const seen = useRef(new Set<string>());
  const generation = useRef(0);
  const importing = useRef(false);
  useEffect(() => {
    if (!open) return;
    const current = latest.current;
    setTargetId(current.threads.some((item) => item.id === current.currentThreadId) ? current.currentThreadId : null);
    setChoosingTarget(false);
    setQuery("");
  }, [open]);
  useEffect(() => {
    const epoch = ++generation.current;
    if (!bridge || !enabled) return;
    let reading = false;
    let again = false;
    const refresh = async () => {
      if (reading) { again = true; return; }
      reading = true;
      try {
        do {
          again = false;
          const items = await bridge.list();
          if (generation.current !== epoch) return;
          setBatches(items);
          const incoming = items.find((item) => !item.imported && !seen.current.has(item.id));
          if (incoming) { setSelectedId(incoming.id); setOpen(true); }
          for (const item of items) seen.current.add(item.id);
        } while (again);
      } catch { if (generation.current === epoch) setError("无法读取分享文件，请重试，或在系统分享设置中检查入口。"); }
      finally { reading = false; }
    };
    const show = () => { setOpen(true); void refresh(); };
    const changed = () => { void refresh(); };
    const stop = bridge.onChange(changed);
    window.addEventListener(OPEN_SHARE_INBOX, show);
    window.addEventListener("focus", changed);
    void refresh();
    return () => {
      generation.current += 1;
      stop();
      window.removeEventListener(OPEN_SHARE_INBOX, show);
      window.removeEventListener("focus", changed);
    };
  }, [bridge, enabled]);

  if (!bridge || !enabled) return null;
  const attempt = async (action: () => Promise<unknown>) => {
    try { setError(""); await action(); }
    catch { setError("操作未完成，请重试。原始文件仍保留在本机。"); }
  };
  const add = async (id: string) => {
    if (importing.current) return;
    importing.current = true;
    setBusy(true);
    setError("");
    const epoch = generation.current;
    const destination = targetId;
    const validateTarget = () => {
      if (destination !== null && !latest.current.threads.some((item) => item.id === destination)) throw new Error("该对话暂不可用，请重新选择。");
    };
    try {
      validateTarget();
      const attachments = await bridge.attachments(id);
      if (generation.current !== epoch) return;
      validateTarget();
      latest.current.onImport(attachments, destination);
      await bridge.acknowledge(id);
      if (generation.current !== epoch) return;
      setBatches((items) => items.map((item) => item.id === id ? { ...item, imported: true } : item));
      setOpen(false);
    } catch (failure) {
      if (generation.current === epoch) setError(failure instanceof Error ? failure.message : "添加失败，请重试。");
    } finally { importing.current = false; setBusy(false); }
  };
  const selected = batches.find((batch) => batch.id === selectedId) ?? batches.find((batch) => !batch.imported) ?? batches[0];
  const target = threads.find((item) => item.id === targetId);
  const targetUnavailable = targetId !== null && !target;
  const matches = threads.filter((item) => `${item.title} ${item.project ?? ""}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const title = selected?.title ?? selected?.files.map((file) => file.name).join("、");
  const sizeLabel = (bytes: number) => bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return <CatalystDialog.Root open={open} onOpenChange={(value) => { if (!busy) setOpen(value); }}>
    <CatalystDialog.Portal>
      <CatalystDialog.Viewport className="share-inbox-backdrop">
        <CatalystDialog.Popup className="share-inbox-dialog">
          <header className="share-inbox-header">
            <span className="share-inbox-mark"><MessageSquare size={21} strokeWidth={1.7} /></span>
            <div>
              <CatalystDialog.Title>{selected?.expanded ? "聊天记录已就绪" : "收到分享"}</CatalystDialog.Title>
              <CatalystDialog.Description>选择一个对话，继续提问或整理内容。</CatalystDialog.Description>
            </div>
            <button className="share-inbox-close" type="button" aria-label="关闭" disabled={busy} onClick={() => setOpen(false)}><X size={18} /></button>
          </header>
          <div className="share-inbox-body">
            {error ? <p className="share-inbox-error" role="alert">{error}</p> : null}
            {selected ? <article className="share-inbox-card">
              <div className="share-inbox-meta">
                <span>{selected.expanded ? "微信聊天记录" : "分享文件"}</span>
                {selected.imported ? <span className="share-inbox-status"><Check size={13} />已加入过任务</span> : null}
              </div>
              <h3>{selected.error ?? title}</h3>
              <div className="share-inbox-caption">
                {selected.messageCount ? <span>{selected.messageCount} 条消息</span> : null}
                <span>{selected.files.length} 个文件</span>
                {selected.createdAt ? <time>{new Date(selected.createdAt).toLocaleString("zh-CN", { month: "long", day: "numeric", hour: "2-digit", minute: "2-digit" })} 收到</time> : null}
              </div>
              {selected.preview ? <div className="share-inbox-preview"><span>内容预览</span><p>{selected.preview}</p></div> : null}
              {selected.warning ? <p className="share-inbox-warning">{selected.warning}</p> : null}
              {selected.files.length ? <div className="share-inbox-files" aria-label="将加入任务的文件">
                {selected.files.map((file, index) => <div className="share-inbox-file" key={`${index}-${file.name}`}>
                  {file.name.endsWith(".txt") ? <FileText size={17} /> : <Paperclip size={17} />}
                  <span title={file.name}>{file.name}</span><small>{sizeLabel(file.size)}</small>
                </div>)}
              </div> : null}
            </article> : <div className="share-inbox-empty"><MessageSquare size={30} /><h3>把微信里的讨论带过来</h3><p>多选消息 → 合并转发 → 转发到其他应用 → 发给 Cata</p></div>}
            {selected ? <section className="share-inbox-destination" aria-label="分享目标">
              <span>加入到</span>
              <button className="share-inbox-target-toggle" type="button" aria-label="选择目标对话" aria-expanded={choosingTarget} disabled={busy} onClick={() => setChoosingTarget((value) => !value)}>
                {targetId === null ? <Plus size={17} /> : <MessageSquare size={17} />}
                <span>{targetUnavailable ? "对话已不可用，请重新选择" : target?.title ?? "新建任务"}</span>
                {target?.id === currentThreadId ? <small>当前对话</small> : null}<ChevronDown size={15} />
              </button>
              {choosingTarget ? <div className="share-inbox-target-picker">
                <label className="share-inbox-search"><Search size={15} /><input aria-label="搜索目标对话" placeholder="搜索对话或项目" value={query} disabled={busy} onChange={(event) => setQuery(event.target.value)} /></label>
                <button type="button" className="share-inbox-target" disabled={busy} aria-pressed={targetId === null} onClick={() => { setTargetId(null); setChoosingTarget(false); setError(""); }}><Plus size={16} /><span>新建任务</span>{targetId === null ? <Check size={14} /> : null}</button>
                <div className="share-inbox-target-list" aria-label="已有对话">
                  {matches.map((item) => <button type="button" className="share-inbox-target" key={item.id} disabled={busy} aria-pressed={targetId === item.id} onClick={() => { setTargetId(item.id); setChoosingTarget(false); setError(""); }}>
                    <MessageSquare size={16} /><span>{item.title}{item.project ? <small>{item.project}</small> : null}</span>{item.id === currentThreadId ? <small>当前对话</small> : null}{targetId === item.id ? <Check size={14} /> : null}
                  </button>)}
                  {!matches.length ? <p>{query.trim() ? "没有找到匹配的对话" : "还没有可加入的对话"}</p> : null}
                </div>
              </div> : null}
              <p>添加到输入框，保留已有草稿，由你发送。</p>
            </section> : null}
            {batches.length > 1 ? <details className="share-inbox-history"><summary>最近分享 · {batches.length}</summary>
              <div>{batches.map((batch) => <button type="button" key={batch.id} disabled={busy} aria-pressed={selected?.id === batch.id} onClick={() => { setSelectedId(batch.id); setError(""); }}>
                <FileText size={15} /><span>{batch.title ?? batch.files.map((file) => file.name).join("、") ?? "分享文件"}</span>{batch.imported ? <Check size={14} /> : null}
              </button>)}</div>
            </details> : null}
          </div>
          <footer className="share-inbox-footer">
            <details className="share-inbox-help"><summary>分享帮助</summary><div>
              <p>微信 4.1.13 及以上：多选消息 → 合并转发 → 转发到其他应用 → 发给 Cata。</p>
              <button type="button" onClick={() => void attempt(() => bridge.settings())}><Settings2 size={14} />共享扩展设置</button>
              <button type="button" onClick={() => void attempt(() => bridge.reveal())}><FolderOpen size={14} />查看原始文件</button>
            </div></details>
            <div className="share-inbox-actions">
              <button type="button" disabled={busy} onClick={() => setOpen(false)}>稍后</button>
              {selected ? <button className="share-inbox-primary" type="button" disabled={busy || Boolean(selected.error) || targetUnavailable} onClick={() => void add(selected.id)}>
                {busy ? "正在添加…" : targetId === null ? "加入新任务草稿" : "加入所选对话"}<ArrowUpRight size={16} />
              </button> : null}
            </div>
          </footer>
        </CatalystDialog.Popup>
      </CatalystDialog.Viewport>
    </CatalystDialog.Portal>
  </CatalystDialog.Root>;
}
