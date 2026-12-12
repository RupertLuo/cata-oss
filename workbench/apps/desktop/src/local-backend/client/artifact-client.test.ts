import { describe, expect, it, vi } from "vitest";

import type { TcpLocalBackendBootstrap } from "./bootstrap";
import { createArtifactClient } from "./artifact-client";
import { createLocalApiTransport, type FetchLike } from "./local-api-transport";

const bootstrap = {
  apiVersion: "v1",
  address: "127.0.0.1:43123",
  serviceInstanceId: "service-1",
  capabilityToken: "private-capability-token",
} satisfies TcpLocalBackendBootstrap;

describe("ArtifactClient", () => {
  it("keeps launcher, artifact, and encoded content reads on v1", async () => {
    const fetch = vi.fn<FetchLike>(async () => jsonResponse({ data: [] }));
    const client = createArtifactClient(createLocalApiTransport(bootstrap, {
      fetch,
      origin: "http://127.0.0.1:1420",
    }));

    await client.listLaunchers();
    await client.listArtifacts();
    await client.readArtifactContent("artifact/1");

    expect(fetch.mock.calls.map(([url, init]) => [
      init?.method ?? "GET",
      new URL(String(url)).pathname,
    ])).toEqual([
      ["GET", "/v1/launchers"],
      ["GET", "/v1/artifacts"],
      ["GET", "/v1/artifacts/artifact%2F1/content"],
    ]);
  });
});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
  });
}
