// Boundary: Workbench Renderer top-level error boundary; catches render exceptions anywhere in the
// tree so a single malformed message/turn degrades to a recoverable card instead of a blank window.

import { Component, type ErrorInfo, type ReactNode } from "react";

import { toAppFailure } from "../local-backend/app-failure";
import { recordFailure } from "../platform/error-diagnostics";

interface State {
  error: Error | null;
}

export class AppErrorBoundary extends Component<{ children: ReactNode }, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    const failure = toAppFailure(error, {
      status: null,
      code: "renderer_failure",
      message: "界面渲染失败。",
      action: "请重新加载工作区。",
      retryable: null,
      diagnostic: { source: "renderer", rawCode: null, rawMessage: null, rawAction: null },
    });
    return { error: new Error(failure.message) };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // Surface the failure for diagnostics rather than swallowing it silently.
    console.error("[workbench] uncaught render error", error, info.componentStack);
    recordFailure("react.render", error);
  }

  private readonly reload = (): void => window.location.reload();

  render(): ReactNode {
    if (!this.state.error) return this.props.children;
    // Inline styles only — the app stylesheet may itself be implicated, so the fallback stays
    // self-contained and always renders.
    return (
      <div
        role="alert"
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: "14px",
          height: "100vh",
          padding: "32px",
          textAlign: "center",
          font: "15px/1.6 system-ui, -apple-system, 'Segoe UI', sans-serif",
          color: "#0b0b0b",
          background: "#f9f9f7",
        }}
      >
        <strong style={{ fontSize: "18px" }}>界面出现异常</strong>
        <p style={{ maxWidth: "440px", color: "#52514e" }}>
          当前界面无法正常显示。请重新加载工作区；如仍无法打开，请重启 Cata 并联系支持。
        </p>
        <pre
          style={{
            maxWidth: "560px",
            maxHeight: "160px",
            overflow: "auto",
            padding: "10px 14px",
            borderRadius: "8px",
            background: "#f0efec",
            color: "#b91c1c",
            fontSize: "12px",
            textAlign: "left",
            whiteSpace: "pre-wrap",
          }}
        >
          {this.state.error.message}
        </pre>
        <button
          onClick={this.reload}
          style={{
            padding: "8px 18px",
            borderRadius: "8px",
            border: "1px solid #c3c2b7",
            background: "#fff",
            cursor: "pointer",
            fontSize: "14px",
          }}
          type="button"
        >
          重新加载工作区
        </button>
      </div>
    );
  }
}
