// Boundary: Renderer-only onboarding preference and navigation; no business mutations.
import { ArrowRight, BookOpen, X } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import { accountScopedStorageKey } from "../../platform/account-scoped-storage";
import { CatalystDialog } from "../../ui/components/dialog/CatalystDialog";
import { UserGuideContext } from "./UserGuideContext";
import { guideTopics, type GuideDestination, type GuideTopicId } from "./guide-topics";
import "./user-guide.css";

function dismissedOnDevice(accountId: string | null | undefined): boolean {
  const key = accountScopedStorageKey("catalyst.user-guide.dismissed.v1", accountId);
  try { return key ? localStorage.getItem(key) === "true" : false; }
  catch { return false; } // Optional presentation storage must not prevent using help.
}

export function UserGuide({ accountId, welcome, disabled, destinations, children }: {
  accountId?: string | null;
  welcome: boolean;
  disabled: boolean;
  destinations: Partial<Record<GuideDestination, () => void>>;
  children: (welcomeCard: ReactNode, openGuide: (topic?: GuideTopicId) => void) => ReactNode;
}) {
  const [state, setState] = useState(() => ({ owner: accountId, dismissed: dismissedOnDevice(accountId), open: false, topic: "task" as GuideTopicId }));
  // Do not expose the previous account's open dialog or presentation preference for a frame.
  const current = state.owner === accountId ? state : { owner: accountId, dismissed: dismissedOnDevice(accountId), open: false, topic: "task" as GuideTopicId };
  const returnFocus = useRef<HTMLElement | null>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const dismissWelcome = () => {
    const key = accountScopedStorageKey("catalyst.user-guide.dismissed.v1", accountId);
    try { if (key) localStorage.setItem(key, "true"); }
    catch { /* Keep the in-memory dismissal when presentation storage is unavailable. */ }
    setState({ ...current, dismissed: true });
  };
  const openGuide = (topic: GuideTopicId = "task") => {
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setState({ ...current, open: true, topic });
  };
  const closeGuide = () => {
    dismissWelcome();
    setState({ ...current, dismissed: true, open: false });
  };
  const navigate = (destination: GuideDestination) => {
    if (disabled || !destinations[destination]) return;
    closeGuide();
    destinations[destination]?.();
  };
  const topic = guideTopics.find(item => item.id === current.topic) ?? guideTopics[0];
  const welcomeCard = welcome && accountId && !current.dismissed ? (
    <section className="user-guide-welcome" aria-label="新用户入门">
      <BookOpen size={20} aria-hidden="true" />
      <div><h2>欢迎使用 Cata 开源版</h2><p>填入你的 DeepSeek API Key，即可在本地开始任务、调用内置技能、制作 PPT Pro 与整理会议纪要。</p></div>
      <button type="button" className="user-guide-primary" onClick={() => openGuide()}>开始了解 <ArrowRight size={14} aria-hidden="true" /></button>
      <button type="button" className="user-guide-skip" onClick={dismissWelcome}>暂时跳过</button>
    </section>
  ) : null;
  return <UserGuideContext.Provider value={openGuide}>
    {children(welcomeCard, openGuide)}
    <CatalystDialog.Root open={current.open} onOpenChange={open => { if (!open) closeGuide(); }}>
      <CatalystDialog.Portal>
        <CatalystDialog.Viewport className="user-guide-backdrop">
          <CatalystDialog.Popup className="user-guide-dialog" initialFocus={closeButton}
            finalFocus={() => returnFocus.current?.isConnected ? returnFocus.current : document.querySelector<HTMLElement>("[data-user-guide-trigger]") ?? true}>
            <header className="user-guide-header">
              <div><CatalystDialog.Title>使用指引</CatalystDialog.Title><CatalystDialog.Description>你想先完成什么？选一个主题，边用边了解。</CatalystDialog.Description></div>
              <button ref={closeButton} type="button" className="user-guide-close" aria-label="关闭使用指引" onClick={closeGuide}><X size={19} aria-hidden="true" /></button>
            </header>
            <div className="user-guide-body">
              <nav aria-label="指引主题" className="user-guide-topics">
                {["开始使用", "研究与创作", "日常工作"].map(group => <section key={group} aria-label={group}>
                  <h3>{group}</h3>
                  {guideTopics.filter(item => item.group === group).map(item => <button key={item.id} type="button" aria-current={item.id === topic.id ? "step" : undefined} onClick={() => setState({ ...current, topic: item.id })}>{item.label}</button>)}
                </section>)}
              </nav>
              <section className="user-guide-content" aria-label={topic.label} key={topic.id}>
                <span className="user-guide-eyebrow">{topic.group} / {topic.label}</span>
                <h2>{topic.title}</h2><p>{topic.description}</p>
                <ol>{topic.steps.map(step => <li key={step}>{step}</li>)}</ol>
                {"example" in topic && <blockquote><span>可以这样描述</span>{topic.example}</blockquote>}
                <p className="user-guide-tip">{topic.tip}</p>
                <div className="user-guide-actions">
                  <button className="user-guide-primary" type="button" disabled={disabled || !destinations[topic.destination]} onClick={() => navigate(topic.destination)}>{topic.action}<ArrowRight size={15} aria-hidden="true" /></button>
                  {"secondary" in topic && <button type="button" disabled={disabled || !destinations[topic.secondary.destination]} onClick={() => navigate(topic.secondary.destination)}>{topic.secondary.label}</button>}
                </div>
                {(disabled || !destinations[topic.destination]) && <p role="status">{disabled ? "服务恢复或更新完成后，就可以打开这个功能。" : "当前工作台暂未提供此功能，可以先阅读指引。"}</p>}
              </section>
            </div>
            <footer className="user-guide-footer"><span>随时从侧栏底部的「使用指引」重新打开。</span><button type="button" onClick={closeGuide}>我知道了</button></footer>
          </CatalystDialog.Popup>
        </CatalystDialog.Viewport>
      </CatalystDialog.Portal>
    </CatalystDialog.Root>
  </UserGuideContext.Provider>;
}
