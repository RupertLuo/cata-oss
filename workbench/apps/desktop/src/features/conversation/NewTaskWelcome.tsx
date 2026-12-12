// Boundary: Workbench Renderer onboarding; owns visible task starters, never Runtime execution.
import { useEffect, useState } from "react";
import {
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  NotebookPen,
  Pause,
  Play,
  Sparkles,
} from "lucide-react";
import {
  WELCOME_SHOWCASES,
  WELCOME_STARTERS,
  type WelcomeStarter,
} from "./welcome-starters";
export { WELCOME_STARTERS, type WelcomeStarter } from "./welcome-starters";

export function NewTaskWelcome({
  contextCount,
  onMeeting,
  onStarter,
  projectName,
}: {
  contextCount: number;
  onMeeting: () => void;
  onStarter: (starter: WelcomeStarter) => void;
  projectName: string | null;
}) {
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  useEffect(() => {
    const preference = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    if (!preference) return;
    const update = () => setReducedMotion(preference.matches);
    update();
    preference.addEventListener("change", update);
    return () => preference.removeEventListener("change", update);
  }, []);
  useEffect(() => {
    if (paused || hovered || focused || reducedMotion) return;
    const timer = window.setInterval(() => {
      if (!document.hidden)
        setIndex((current) => (current + 1) % WELCOME_SHOWCASES.length);
    }, 7000);
    return () => window.clearInterval(timer);
  }, [paused, hovered, focused, reducedMotion]);
  const showcase = WELCOME_SHOWCASES[index]!;
  const select = (next: number) => {
    setIndex((next + WELCOME_SHOWCASES.length) % WELCOME_SHOWCASES.length);
    setPaused(true);
  };
  return (
    <section
      aria-label="新建任务欢迎页"
      className="new-task-welcome new-task-hub"
    >
      <header>
        <span className="new-task-eyebrow">
          <Sparkles size={14} aria-hidden="true" /> 与 Cata 一起，推进每一项工作
        </span>
        <h1>今天让我帮你做点什么？</h1>
        <p>研究、分析、创作，把一个想法变成看得见的成果。</p>
      </header>
      <div
        className="new-task-shortcuts"
        role="group"
        aria-label="选择任务类型"
      >
        {WELCOME_STARTERS.map(({ icon: Icon, ...starter }) => (
          <button
            key={starter.id}
            onClick={() => onStarter(starter)}
            title={starter.summary}
            type="button"
          >
            <Icon aria-hidden="true" size={17} />
            <span>{starter.title}</span>
          </button>
        ))}
        <button
          onClick={onMeeting}
          title="进入会议纪要专用工作台"
          type="button"
        >
          <NotebookPen aria-hidden="true" size={17} />
          <span>会议纪要</span>
        </button>
      </div>
      <section
        className="new-task-discover"
        aria-label="探索 Cata 的能力"
        aria-roledescription="轮播"
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onFocusCapture={() => setFocused(true)}
        onBlurCapture={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget))
            setFocused(false);
        }}
      >
        <div className="new-task-discover-heading">
          <div>
            <strong>从这里获得灵感</strong>
            <span>让 Cata 帮你完成更多</span>
          </div>
          <div className="new-task-carousel-controls">
            <span>
              {String(index + 1).padStart(2, "0")} /{" "}
              {String(WELCOME_SHOWCASES.length).padStart(2, "0")}
            </span>
            {!reducedMotion && (
              <button
                type="button"
                aria-label={paused ? "播放功能轮播" : "暂停功能轮播"}
                onClick={() => setPaused((value) => !value)}
              >
                {paused ? <Play size={14} /> : <Pause size={14} />}
              </button>
            )}
            <button
              type="button"
              aria-label="上一个功能"
              onClick={() => select(index - 1)}
            >
              <ChevronLeft size={17} />
            </button>
            <button
              type="button"
              aria-label="下一个功能"
              onClick={() => select(index + 1)}
            >
              <ChevronRight size={17} />
            </button>
          </div>
        </div>
        <div
          className={`new-task-showcase is-${showcase.id}`}
          role="group"
          aria-roledescription="幻灯片"
          aria-label={`${index + 1} / ${WELCOME_SHOWCASES.length}：${showcase.label}`}
        >
          <div className="new-task-showcase-copy" key={showcase.id}>
            <span className="new-task-showcase-label">{showcase.label}</span>
            <h2>{showcase.title}</h2>
            <p>{showcase.description}</p>
            <div className="new-task-showcase-tags">
              {showcase.tags.map((tag) => (
                <span key={tag}>{tag}</span>
              ))}
            </div>
            <button
              className="new-task-showcase-action"
              type="button"
              onClick={() =>
                onStarter(
                  WELCOME_STARTERS.find(
                    (starter) => starter.id === showcase.starterId,
                  )!,
                )
              }
            >
              {showcase.action}
              <ArrowUpRight size={16} aria-hidden="true" />
            </button>
          </div>
          <div
            className={`new-task-artifact is-${showcase.id}`}
            aria-hidden="true"
          >
            <div className="new-task-artifact-top">
              <span>CATA / {showcase.label}</span>
              <span>产物示意</span>
            </div>
            <strong>{showcase.artifact}</strong>
            <p>{showcase.subtitle}</p>
            <div className="new-task-artifact-chart">
              {[38, 58, 45, 76, 65, 92, 82].map((height, bar) => (
                <i key={bar} style={{ height: `${height}%` }} />
              ))}
            </div>
            <div className="new-task-artifact-sections">
              {showcase.sections.map((section) => (
                <span key={section}>{section}</span>
              ))}
            </div>
          </div>
        </div>
        <div
          className="new-task-carousel-pages"
          role="group"
          aria-label="选择展示场景"
        >
          {WELCOME_SHOWCASES.map((item, page) => (
            <button
              type="button"
              key={item.id}
              aria-label={`查看${item.label}`}
              aria-pressed={page === index}
              onClick={() => select(page)}
            >
              <span />
              {item.label}
            </button>
          ))}
        </div>
      </section>
      {projectName ? (
        <div className="new-task-context-summary">
          <span>
            <strong>{projectName}</strong>
            {` · ${contextCount} 份已载入资料`}
          </span>
        </div>
      ) : null}
    </section>
  );
}
