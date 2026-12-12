import { describe, expect, it, vi } from "vitest";

import type { TcpLocalBackendBootstrap } from "./bootstrap";
import { createLocalApiTransport, type FetchLike } from "./local-api-transport";
import { createWorkspaceClient } from "./workspace-client";

const bootstrap = {
  apiVersion: "v1",
  address: "127.0.0.1:43123",
  serviceInstanceId: "service-1",
  capabilityToken: "private-capability-token",
} satisfies TcpLocalBackendBootstrap;

describe("WorkspaceClient", () => {
  it("uses encoded routes and stable mutation request IDs", async () => {
    const fetch = vi.fn<FetchLike>(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/v1/projects") return jsonResponse({ data: [] });
      if (path.endsWith("/placement")) {
        return jsonResponse({
          threadId: "thread/1",
          target: {
            type: "task",
            projectId: "project/1",
            taskId: "task/1",
          },
          revision: 4,
          updatedAt: 12,
        });
      }
      if (path.endsWith("/tasks")) {
        return jsonResponse({
          id: "task/1",
          projectId: "project/1",
          parentTaskId: null,
          title: "Research",
          archivedAt: null,
          createdAt: 10,
          updatedAt: 11,
        });
      }
      return jsonResponse({
        id: "project/1",
        name: "Alpha",
        root: "D:/work/alpha",
        createdAt: 10,
        updatedAt: 11,
      });
    });
    const client = createWorkspaceClient(createLocalApiTransport(bootstrap, {
      fetch,
      origin: "http://127.0.0.1:1420",
    }));

    await client.listProjects();
    await client.openProject(
      { id: "project/1", name: "Alpha", root: "D:/work/alpha" },
      "project-open-1",
    );
    await client.createTask(
      "project/1",
      { id: "task/1", parentTaskId: null, title: "Research" },
      "task-create-1",
    );
    await client.movePlacement(
      "thread/1",
      {
        target: {
          type: "task",
          projectId: "project/1",
          taskId: "task/1",
        },
        expectedRevision: 3,
      },
      "placement-move-1",
    );

    expect(fetch.mock.calls.map(([url, init]) => ({
      path: new URL(String(url)).pathname,
      method: init?.method ?? "GET",
      requestId: new Headers(init?.headers).get("x-catalyst-request-id"),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    }))).toEqual([
      {
        path: "/v1/projects",
        method: "GET",
        requestId: null,
        body: undefined,
      },
      {
        path: "/v1/projects",
        method: "POST",
        requestId: "project-open-1",
        body: { id: "project/1", name: "Alpha", root: "D:/work/alpha" },
      },
      {
        path: "/v1/projects/project%2F1/tasks",
        method: "POST",
        requestId: "task-create-1",
        body: { id: "task/1", parentTaskId: null, title: "Research" },
      },
      {
        path: "/v1/threads/thread%2F1/placement",
        method: "POST",
        requestId: "placement-move-1",
        body: {
          target: {
            type: "task",
            projectId: "project/1",
            taskId: "task/1",
          },
          expectedRevision: 3,
        },
      },
    ]);
  });

  it("uses bounded file queries and strictly decodes page resources", async () => {
    const page = {
      rootKey: "thread:thread/1",
      directory: "src",
      entries: [{
        rootKey: "thread:thread/1",
        relativePath: "src/index.ts",
        name: "index.ts",
        kind: "file",
        size: 42,
        modifiedAt: 12,
      }],
      newEntries: ["src/index.ts"],
      nextOffset: 30,
      revision: "revision-1",
    };
    const fetch = vi.fn<FetchLike>(async () => jsonResponse(page));
    const client = createWorkspaceClient(createLocalApiTransport(bootstrap, {
      fetch,
      origin: "http://127.0.0.1:1420",
    }));

    await expect(client.listFiles({ type: "threadWorkspace", threadId: "thread/1" }, {
      directory: "src",
      offset: 10,
      limit: 20,
    })).resolves.toEqual(page);
    expect(String(fetch.mock.calls[0]?.[0])).toBe(
      "http://127.0.0.1:43123/v1/file-roots/thread/thread%2F1/files"
      + "?directory=src&offset=10&limit=20",
    );

    const expanded = createWorkspaceClient(createLocalApiTransport(bootstrap, {
      fetch: vi.fn(async () => jsonResponse({ ...page, secret: "DO_NOT_RENDER" })),
      origin: "http://127.0.0.1:1420",
    }));
    await expect(expanded.listFiles({ type: "threadWorkspace", threadId: "thread/1" }, {
      directory: "src",
    })).rejects.toMatchObject({ code: "invalid_response" });
  });

  it.each([
    "/src",
    "../src",
    "src/../private",
    "src//private",
    "src/./private",
    "src\\private",
    "src\0private",
    "C:/private",
  ])("rejects non-normalized file page directory requests before fetch: %s", async (
    directory,
  ) => {
    const fetch = vi.fn<FetchLike>();
    const client = createWorkspaceClient(createLocalApiTransport(bootstrap, {
      fetch,
      origin: "http://127.0.0.1:1420",
    }));

    await expect(client.listFiles({ type: "project", projectId: "project-1" }, { directory }))
      .rejects.toMatchObject({ code: "invalid_response" });
    expect(fetch).not.toHaveBeenCalled();
  });
});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  });
}
