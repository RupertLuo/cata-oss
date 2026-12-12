import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LocalApiError } from "../../local-backend/local-api-client";
import { CredentialDialog } from "./CredentialDialog";

afterEach(cleanup);

describe("CredentialDialog", () => {
  it("owns and clears the masked secret after success without rendering it elsewhere", async () => {
    const onClose = vi.fn();
    const onStore = vi.fn(async (_value: string) => undefined);
    render(
      <CredentialDialog
        displayName="DeepSeek"
        onClose={onClose}
        onStore={onStore}
        open
      />,
    );
    const input = screen.getByLabelText("DeepSeek Credential");
    expect(screen.getByRole("dialog", { name: "更新 DeepSeek Credential" }))
      .toHaveAccessibleDescription(
        "Credential 只会发送给本机 Cata 本地后端，不会保存在桌面状态或日志中。",
      );
    expect(input).toHaveAttribute("type", "password");
    expect(input).toHaveAttribute("autocomplete", "new-password");
    fireEvent.change(input, { target: { value: "credential-sentinel" } });
    fireEvent.click(screen.getByRole("button", { name: "保存并验证" }));

    await waitFor(() => expect(onStore).toHaveBeenCalledWith("credential-sentinel"));
    await waitFor(() => expect(input).toHaveValue(""));
    expect(onClose).toHaveBeenCalledOnce();
    expect(document.body.textContent).not.toContain("credential-sentinel");
  });

  it("preserves safe diagnostics while redacting raw and trimmed secret echoes", async () => {
    const writeText = vi.fn(async (_value: string) => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const rawSecret = "  credential_sentinel  ";
    const trimmedSecret = rawSecret.trim();
    const onStore = vi.fn(async () => {
      throw new LocalApiError(502, {
        code: trimmedSecret,
        message: `Provider rejected ${rawSecret}.`,
        action: `Remove ${trimmedSecret} and retry.`,
        diagnostic: {
          source: "local-core",
          rawCode: "PROVIDER_AUTH_REJECTED",
          rawMessage: `Credential ${trimmedSecret} rejected upstream.`,
          rawAction: `Do not send ${rawSecret} again.`,
        },
      });
    });
    const { rerender } = render(
      <CredentialDialog displayName="DeepSeek" onClose={vi.fn()} onStore={onStore} open />,
    );
    const input = screen.getByLabelText("DeepSeek Credential");
    fireEvent.change(input, { target: { value: rawSecret } });
    fireEvent.click(screen.getByRole("button", { name: "保存并验证" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("访问凭据验证失败。");
    expect(alert).toHaveTextContent("请检查模型服务配置后重试。");
    expect(screen.getByRole("alert")).toHaveAttribute(
      "data-error-code",
      "credential_validation_failed",
    );
    expect(screen.getByRole("alert")).not.toHaveTextContent("PROVIDER_AUTH_REJECTED");
    expect(screen.getByText("PROVIDER_AUTH_REJECTED")).not.toBeVisible();
    expect(alert).not.toHaveTextContent("credential_sentinel");
    expect(alert).toHaveAttribute("data-error-code", "credential_validation_failed");
    expect(document.body.textContent).not.toContain("credential_sentinel");
    fireEvent.click(screen.getByRole("button", { name: "复制问题详情" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    expect(writeText.mock.calls[0]?.[0]).not.toContain("credential_sentinel");
    expect(input).toHaveValue("");

    rerender(
      <CredentialDialog displayName="DeepSeek" onClose={vi.fn()} onStore={onStore} open={false} />,
    );
    rerender(
      <CredentialDialog displayName="DeepSeek" onClose={vi.fn()} onStore={onStore} open />,
    );
    expect(screen.getByLabelText("DeepSeek Credential")).toHaveValue("");
  });

  it("traps focus, makes the background inert, restores focus, and prevents duplicate confirmation", async () => {
    let resolve!: () => void;
    const onStore = vi.fn(() => new Promise<void>((done) => { resolve = done; }));
    const onClose = vi.fn();
    const opener = document.createElement("button");
    opener.textContent = "opener";
    document.body.append(opener);
    opener.focus();
    const { rerender } = render(
      <div data-testid="background-root">
        <button data-testid="background" type="button">background</button>
        <CredentialDialog
          displayName="DeepSeek"
          onClose={onClose}
          onStore={onStore}
          open
          returnFocusRef={{ current: opener }}
        />
      </div>,
    );
    const input = screen.getByLabelText("DeepSeek Credential");
    await waitFor(() => expect(input).toHaveFocus());
    expect(screen.getByRole("dialog").closest("[data-base-ui-portal]")?.parentElement)
      .toBe(document.body);
    expect(screen.getByTestId("background-root").parentElement)
      .toHaveAttribute("aria-hidden", "true");

    fireEvent.change(input, { target: { value: "credential-sentinel" } });
    const confirm = screen.getByRole("button", { name: "保存并验证" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(onStore).toHaveBeenCalledTimes(1);
    resolve();
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());

    rerender(
      <div data-testid="background-root">
        <button data-testid="background" type="button">background</button>
        <CredentialDialog
          displayName="DeepSeek"
          onClose={onClose}
          onStore={onStore}
          open={false}
          returnFocusRef={{ current: opener }}
        />
      </div>,
    );
    await waitFor(() => expect(opener).toHaveFocus());
    expect(screen.getByTestId("background-root").parentElement)
      .not.toHaveAttribute("aria-hidden", "true");
    opener.remove();
  });
});
