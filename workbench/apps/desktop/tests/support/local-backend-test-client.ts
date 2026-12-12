import type { Page } from "@playwright/test";

export type LocalBackendTestMethod = "DELETE" | "GET" | "POST" | "PUT";

export class LocalBackendTestRequestError extends Error {
  constructor(
    readonly method: LocalBackendTestMethod,
    readonly path: string,
    readonly status: number,
    readonly code: string | null,
  ) {
    super(`Local Backend ${method} ${path} failed: ${status}${code ? ` ${code}` : ""}`);
    this.name = "LocalBackendTestRequestError";
  }
}

export class LocalBackendTestClient {
  constructor(private readonly page: Page) {}

  get<T>(path: string): Promise<T> {
    return this.request("GET", path);
  }

  post<T>(path: string, body?: unknown): Promise<T> {
    return this.request("POST", path, body);
  }

  put<T>(path: string, body?: unknown): Promise<T> {
    return this.request("PUT", path, body);
  }

  delete<T>(path: string, body?: unknown): Promise<T> {
    return this.request("DELETE", path, body);
  }

  async request<T>(
    method: LocalBackendTestMethod,
    path: string,
    body?: unknown,
  ): Promise<T> {
    if (!path.startsWith("/v1/")) {
      throw new Error(`Local Backend test path must begin with /v1/: ${path}`);
    }

    const result = await this.page.evaluate(async ({ method, path, body }) => {
      const bodyText = body === undefined ? null : JSON.stringify(body);
      let bodyBase64: string | null = null;
      if (bodyText !== null) {
        const bytes = new TextEncoder().encode(bodyText);
        let binary = "";
        for (let offset = 0; offset < bytes.length; offset += 0x8000) {
          binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
        }
        bodyBase64 = btoa(binary);
      }
      const headers: [string, string][] = [["accept", "application/json"]];
      if (bodyText !== null) headers.push(["content-type", "application/json"]);
      if (method !== "GET") {
        headers.push(["x-catalyst-request-id", crypto.randomUUID()]);
      }
      const response = await window.catalystDesktop.localBackend.request({
        method,
        path,
        headers,
        body: bodyBase64,
      });
      return {
        status: response.status,
        headers: response.headers,
        text: new TextDecoder().decode(response.body),
      };
    }, { method, path, body });

    const contentType = result.headers.find(([name]) =>
      name.toLowerCase() === "content-type")?.[1].toLowerCase() ?? "";
    if (result.status < 200 || result.status >= 300) {
      let code: string | null = null;
      if (contentType.includes("application/json") && result.text) {
        try {
          const payload: unknown = JSON.parse(result.text);
          if (payload && typeof payload === "object" && "code" in payload) {
            const value = (payload as { code?: unknown }).code;
            if (typeof value === "string") code = value;
          }
        } catch {
          code = null;
        }
      }
      throw new LocalBackendTestRequestError(method, path, result.status, code);
    }
    if (!result.text) return undefined as T;
    if (contentType.includes("application/json")) return JSON.parse(result.text) as T;
    return result.text as T;
  }
}
