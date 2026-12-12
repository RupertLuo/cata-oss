import { describe, expect, it } from "vitest";

import {
  wireItemToResource,
  wireTurnStatusToState,
  type WireItem,
} from "./codex-runtime-wire";
import userInputHistoryCases from "../../../../crates/protocol/tests/fixtures/user-input-history.json";

describe("wireItemToResource", () => {
  it.each(userInputHistoryCases)(
    "decodes native question history: $name",
    (fixture) => {
      const item = wireItemToResource(fixture.wire, "completed");
      expect({ kind: item.kind, details: item.details }).toEqual({
        kind: fixture.kind,
        details: fixture.details,
      });
      expect(JSON.stringify(item)).not.toContain("consumer-secret-sentinel");
    },
  );
  it("maps an agentMessage to text", () => {
    const item = wireItemToResource(
      { id: "item-1", type: "agentMessage", text: "hello world" },
      "completed",
    );

    expect(item.kind).toBe("agentMessage");
    expect(item.state).toBe("completed");
    expect(item.text).toBe("hello world");
    expect(item.details).toEqual([]);
    expect(item.terminalInteractionCount).toBe(0);
  });

  it("maps a userMessage by concatenating text content entries", () => {
    const item = wireItemToResource(
      {
        id: "item-user",
        type: "userMessage",
        content: [
          { type: "text", text: "line one" },
          { type: "image", url: "ignored" },
          { type: "text", text: "line two" },
        ],
      },
      "streaming",
    );

    expect(item.kind).toBe("userMessage");
    expect(item.text).toBe("line one\nline two");
  });

  it("maps a failed commandExecution with exit code to an error message and details", () => {
    const item = wireItemToResource(
      {
        id: "cmd-1",
        type: "commandExecution",
        command: "cargo test",
        cwd: "/workspace",
        status: "failed",
        exitCode: 101,
        processId: "pid-7",
        source: "",
        aggregatedOutput: "boom",
        durationMs: 1200,
        commandActions: [
          { type: "read", name: "Cargo.toml", path: "/workspace/Cargo.toml" },
          { type: "search", query: "fn main", path: "/workspace/src" },
          { type: "listFiles" },
        ],
      },
      "completed",
    );

    expect(item.kind).toBe("commandExecution");
    expect(item.command).toBe("cargo test");
    expect(item.inputSummary).toBe("cargo test");
    expect(item.cwd).toBe("/workspace");
    expect(item.output).toBe("boom");
    expect(item.exitCode).toBe(101);
    expect(item.durationMs).toBe(1200);
    expect(item.activityStatus).toBe("failed");
    expect(item.errorMessage).toBe("Command failed with exit code 101");
    expect(item.details).toEqual([
      { label: "Working directory", value: "/workspace" },
      { label: "Source", value: "unknown" },
      { label: "Process", value: "pid-7" },
      { label: "Action", value: "read Cargo.toml at /workspace/Cargo.toml" },
      { label: "Action", value: "search fn main in /workspace/src" },
      { label: "Action", value: "list files" },
    ]);
  });

  it("leaves errorMessage unset for a completed command", () => {
    const item = wireItemToResource(
      {
        id: "cmd-2",
        type: "commandExecution",
        command: "ls",
        cwd: "/tmp",
        status: "completed",
        exitCode: 0,
        source: "shell",
      },
      "completed",
    );

    expect(item.errorMessage).toBeUndefined();
    expect(item.activityStatus).toBe("completed");
    expect(item.details?.[0]).toEqual({
      label: "Working directory",
      value: "/tmp",
    });
    expect(item.details?.[1]).toEqual({ label: "Source", value: "shell" });
  });

  it("maps reasoning summary and content", () => {
    const item = wireItemToResource(
      {
        id: "reason-1",
        type: "reasoning",
        summary: ["short summary"],
        content: ["detailed reasoning", 42, "more reasoning"],
      },
      "streaming",
    );

    expect(item.kind).toBe("reasoning");
    expect(item.reasoningSummary).toEqual(["short summary"]);
    expect(item.reasoningContent).toEqual([
      "detailed reasoning",
      "more reasoning",
    ]);
    expect(item.text).toBeUndefined();
  });

  it("maps a fileChange with add/update kinds and a failed status", () => {
    const item = wireItemToResource(
      {
        id: "fc-1",
        type: "fileChange",
        status: "failed",
        changes: [
          { path: "a.txt", kind: { type: "add" }, diff: "+a" },
          {
            path: "b.txt",
            kind: { type: "update", movePath: "c.txt" },
            diff: "~b",
          },
        ],
      },
      "completed",
    );

    expect(item.kind).toBe("fileChange");
    expect(item.activityStatus).toBe("failed");
    expect(item.inputSummary).toBe("2 files");
    expect(item.errorMessage).toBe("File change failed");
    expect(item.fileChanges).toEqual([
      { path: "a.txt", kind: "add", diff: "+a" },
      { path: "b.txt", kind: "update", diff: "~b", movePath: "c.txt" },
    ]);
  });

  it("maps a webSearch search action with fallback to a single query", () => {
    const item = wireItemToResource(
      {
        id: "ws-1",
        type: "webSearch",
        query: "how to port rust",
        action: { type: "search", query: "how to port rust", queries: null },
      },
      "completed",
    );

    expect(item.kind).toBe("webSearch");
    expect(item.text).toBe("how to port rust");
    expect(item.webSearchAction).toBe("search");
    expect(item.webSearchQueries).toEqual(["how to port rust"]);
  });

  it("maps a webSearch findInPage action with url and pattern", () => {
    const item = wireItemToResource(
      {
        id: "ws-2",
        type: "webSearch",
        query: "term",
        action: {
          type: "findInPage",
          url: "https://example.test",
          pattern: "term",
        },
      },
      "completed",
    );

    expect(item.webSearchAction).toBe("findInPage");
    expect(item.webSearchUrl).toBe("https://example.test");
    expect(item.webSearchPattern).toBe("term");
  });

  it("maps an mcpToolCall with server/tool details and json argument summary", () => {
    const item = wireItemToResource(
      {
        id: "mcp-1",
        type: "mcpToolCall",
        server: "files",
        tool: "read",
        status: "completed",
        arguments: { path: "/etc/hosts", token: "s3cr3t" },
        result: { content: [{ type: "text", text: "file body" }] },
        pluginId: "plugin-a",
        appContext: {
          resourceUri: "res://x",
          appName: "App",
          actionName: "Do",
        },
      },
      "completed",
    );

    expect(item.kind).toBe("mcpToolCall");
    expect(item.toolNamespace).toBe("files");
    expect(item.toolName).toBe("read");
    expect(item.output).toBe("file body");
    expect(item.inputSummary).toContain("[REDACTED]");
    expect(item.details).toEqual([
      { label: "Server", value: "files" },
      { label: "Tool", value: "read" },
      { label: "Plugin", value: "plugin-a" },
      { label: "Resource", value: "res://x" },
      { label: "App", value: "App" },
      { label: "Action", value: "Do" },
    ]);
  });

  it("maps an unknown wire type to the unknown kind with a diagnostic code", () => {
    const item = wireItemToResource(
      { id: "weird-1", type: "somethingBrandNew", payload: 123 },
      "streaming",
    );

    expect(item.kind).toBe("unknown");
    expect(item.diagnosticCode).toBe("unsupported_item_type");
    expect(item.text).toBeUndefined();
  });

  it("bounds huge text payloads", () => {
    const huge = "x".repeat(20_000);
    const item = wireItemToResource(
      { id: "big-1", type: "agentMessage", text: huge } satisfies WireItem,
      "completed",
    );

    expect(item.text?.length).toBeLessThanOrEqual(20_000);
    // agentMessage text is not bounded by the backend, so it passes through.
    expect(item.text).toBe(huge);
  });
});

describe("wireTurnStatusToState", () => {
  it("maps known statuses", () => {
    expect(wireTurnStatusToState("completed")).toBe("completed");
    expect(wireTurnStatusToState("interrupted")).toBe("interrupted");
    expect(wireTurnStatusToState("failed")).toBe("failed");
    expect(wireTurnStatusToState("inProgress")).toBe("inProgress");
  });

  it("falls back to inProgress for anything else", () => {
    expect(wireTurnStatusToState("mystery")).toBe("inProgress");
  });
});
