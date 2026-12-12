import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { McpServerResource } from "../../local-backend/contracts";
import { McpServerDialog } from "./McpServerDialog";

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
});

function choose(label: string, option: string) {
  fireEvent.click(screen.getByRole("combobox", { name: label }));
  const target = screen.getByRole("option", { name: option });
  fireEvent.pointerDown(target, { pointerType: "mouse" });
  fireEvent.click(target);
}

describe("McpServerDialog", () => {
  it("focuses the first enabled control when reconfiguring projected state", async () => {
    render(
      <McpServerDialog
        onCancel={vi.fn()}
        onSubmit={vi.fn()}
        server={{
          name: "docs",
          enabled: true,
          required: false,
          transport: null,
          serverName: null,
          serverVersion: null,
          authStatus: null,
          toolNames: [],
          resourceCount: 0,
          resourceTemplateCount: 0,
        }}
      />,
    );

    expect(screen.getByRole("textbox", { name: "服务器名称" })).toBeDisabled();
    await waitFor(() => {
      expect(screen.getByRole("checkbox", { name: "启用服务器" })).toHaveFocus();
    });
  });

  it("validates secret-free HTTPS configuration in a modal surface", async () => {
    const cancel = vi.fn();
    const submit = vi.fn();
    const trigger = document.createElement("button");
    trigger.textContent = "trigger";
    document.body.append(trigger);
    trigger.focus();
    render(<McpServerDialog onCancel={cancel} onSubmit={submit} />);

    const dialog = screen.getByRole("dialog", { name: "添加 MCP 服务器" });
    const name = screen.getByRole("textbox", { name: "服务器名称" });
    expect(name).toHaveAttribute("data-catalyst-input");
    await waitFor(() => expect(name).toHaveFocus());
    expect(trigger).toHaveAttribute("aria-hidden", "true");
    fireEvent.change(name, { target: { value: "docs" } });
    const httpsRadio = screen.getByRole("radio", { name: "HTTPS" });
    expect(httpsRadio).toHaveAttribute("data-catalyst-radio");
    fireEvent.click(httpsRadio);
    fireEvent.change(screen.getByRole("textbox", { name: "HTTPS 地址" }), {
      target: { value: "http://mcp.example.com" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存服务器" }));
    expect(screen.getByRole("alert")).toHaveTextContent("必须使用不含凭据的 HTTPS 地址");
    expect(submit).not.toHaveBeenCalled();

    fireEvent.change(screen.getByRole("textbox", { name: "HTTPS 地址" }), {
      target: { value: "https://mcp.example.com" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Bearer Token 环境变量名" }), {
      target: { value: "MCP_TOKEN" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "请求头环境变量映射" }), {
      target: { value: "X-Tenant=TENANT_ID" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存服务器" }));

    expect(submit).toHaveBeenCalledWith("docs", {
      enabled: true,
      required: false,
      transport: {
        type: "http",
        url: "https://mcp.example.com",
        bearerTokenEnvVar: "MCP_TOKEN",
        envHttpHeaders: [{ header: "X-Tenant", environmentVariable: "TENANT_ID" }],
      },
    });
    expect(within(dialog).queryByDisplayValue("secret")).not.toBeInTheDocument();
    expect(within(dialog).queryAllByDisplayValue(/./).every((input) => (
      (input as HTMLInputElement).type !== "password"
    ))).toBe(true);
  });

  it("closes on Escape and restores the opening control", () => {
    const trigger = document.createElement("button");
    trigger.textContent = "open";
    document.body.append(trigger);
    trigger.focus();
    const cancel = vi.fn();
    const { unmount } = render(<McpServerDialog onCancel={cancel} onSubmit={vi.fn()} />);

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(cancel).toHaveBeenCalledOnce();
    unmount();
    expect(trigger).toHaveFocus();
  });

  it("closes an open Cata select before closing the dialog", () => {
    const cancel = vi.fn();
    render(<McpServerDialog
      onCancel={cancel}
      onSubmit={vi.fn()}
      recipes={[{
        id: "fetch-uvx",
        version: "1",
        displayName: "Fetch (UVX)",
        runtimeLabel: "uvx",
        packageLabel: "mcp-server-fetch",
        requiresProject: false,
      }]}
    />);

    fireEvent.click(screen.getByRole("combobox", { name: "受控配方" }));
    fireEvent.keyDown(screen.getByRole("listbox", { name: "受控配方" }), { key: "Escape" });

    expect(cancel).not.toHaveBeenCalled();
    expect(screen.queryByRole("listbox", { name: "受控配方" })).not.toBeInTheDocument();
  });

  it("rejects inline credential header names", () => {
    render(<McpServerDialog onCancel={vi.fn()} onSubmit={vi.fn()} />);
    fireEvent.change(screen.getByRole("textbox", { name: "服务器名称" }), {
      target: { value: "docs" },
    });
    fireEvent.click(screen.getByRole("radio", { name: "HTTPS" }));
    fireEvent.change(screen.getByRole("textbox", { name: "HTTPS 地址" }), {
      target: { value: "https://mcp.example.com" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "请求头环境变量映射" }), {
      target: { value: "Authorization=AUTH_HEADER" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存服务器" }));
    expect(screen.getByRole("alert")).toHaveTextContent("不允许凭据请求头");
  });

  it("builds only an authoritative filesystem recipe and Project reference", () => {
    const submit = vi.fn();
    render(<McpServerDialog
      onCancel={vi.fn()}
      onSubmit={submit}
      projects={[
        { id: "project-1", name: "Docs", root: "C:/private", createdAt: 1, updatedAt: 1 },
        { id: "project-2", name: "Research", root: "C:/research", createdAt: 1, updatedAt: 1 },
      ]}
      recipes={[{
        id: "filesystem-npx",
        version: "1",
        displayName: "Filesystem (NPX)",
        runtimeLabel: "npx",
        packageLabel: "@modelcontextprotocol/server-filesystem",
        requiresProject: true,
      }]}
    />);
    fireEvent.change(screen.getByRole("textbox", { name: "服务器名称" }), {
      target: { value: "docs" },
    });
    expect(screen.queryByRole("textbox", { name: "参数" })).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: /命令|参数|Flags|环境变量引用/ })).not.toBeInTheDocument();
    choose("授权项目", "Research");

    fireEvent.click(screen.getByRole("button", { name: "保存服务器" }));

    expect(submit).toHaveBeenCalledWith("docs", {
      enabled: true,
      required: false,
      transport: {
        type: "stdioRecipe",
        recipeId: "filesystem-npx",
        recipeVersion: "1",
        project: { projectId: "project-2", relativePath: "." },
      },
    });
  });

  it("builds the authoritative uvx recipe without exposing literal fields", () => {
    const submit = vi.fn();
    render(<McpServerDialog
      onCancel={vi.fn()}
      onSubmit={submit}
      recipes={[{
        id: "fetch-uvx",
        version: "1",
        displayName: "Fetch (UVX)",
        runtimeLabel: "uvx",
        packageLabel: "mcp-server-fetch",
        requiresProject: false,
      }]}
    />);
    fireEvent.change(screen.getByRole("textbox", { name: "服务器名称" }), {
      target: { value: "fetch" },
    });
    expect(screen.queryByRole("textbox", { name: /命令|参数|Flags|环境变量引用/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "授权项目" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "保存服务器" }));
    expect(submit).toHaveBeenCalledWith("fetch", {
      enabled: true,
      required: false,
      transport: { type: "stdioRecipe", recipeId: "fetch-uvx", recipeVersion: "1" },
    });
  });

  it("round-trips managed recipe metadata and never guesses for unmanaged stdio", () => {
    const submit = vi.fn();
    const recipe = {
      id: "filesystem-npx", version: "1", displayName: "Filesystem (NPX)",
      runtimeLabel: "npx", packageLabel: "@modelcontextprotocol/server-filesystem",
      requiresProject: true,
    };
    const project = { id: "project-1", name: "Docs", root: "C:/private", createdAt: 1, updatedAt: 1 };
    const baseServer: Omit<McpServerResource, "transport"> = {
      name: "docs", enabled: true, required: false,
      serverName: null, serverVersion: null, authStatus: null,
      toolNames: [], resourceCount: 0, resourceTemplateCount: 0,
    };
    const { unmount } = render(<McpServerDialog
      onCancel={vi.fn()}
      onSubmit={submit}
      projects={[project]}
      recipes={[recipe]}
      server={{
        ...baseServer,
        transport: {
          type: "stdio", commandLabel: "npx", argumentCount: 3, environmentVariables: [],
          management: {
            type: "recipe", recipeId: "filesystem-npx", recipeVersion: "1",
            project: { projectId: "project-1", relativePath: "." },
          },
        },
      }}
    />);
    expect(screen.getByRole("combobox", { name: "受控配方" })).toHaveTextContent("Filesystem (NPX)");
    expect(screen.getByRole("combobox", { name: "授权项目" })).toHaveTextContent("Docs");
    fireEvent.click(screen.getByRole("button", { name: "保存服务器" }));
    expect(submit).toHaveBeenCalledWith("docs", {
      enabled: true, required: false,
      transport: {
        type: "stdioRecipe", recipeId: "filesystem-npx", recipeVersion: "1",
        project: { projectId: "project-1", relativePath: "." },
      },
    });
    unmount();

    render(<McpServerDialog
      onCancel={vi.fn()}
      onSubmit={submit}
      projects={[project]}
      recipes={[recipe]}
      server={{
        ...baseServer,
        transport: {
          type: "stdio", commandLabel: "legacy", argumentCount: 1, environmentVariables: [],
          management: { type: "unmanaged" },
        },
      }}
    />);
    expect(screen.getByRole("combobox", { name: "受控配方" })).toHaveTextContent("选择 Cata 配方");
    expect(screen.getByRole("alert")).toHaveTextContent("显式迁移");
    expect(screen.getByRole("button", { name: "保存服务器" })).toBeDisabled();
  });
});
