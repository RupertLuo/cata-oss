// Boundary: MCP OAuth attempt controller; rejects URLs outside current account and server authority.

import {
  useEffect,
  useRef,
  useState,
} from "react";
import { recordFailure } from "../../platform/error-diagnostics";

import type {
  IntegrationMcpResource,
  McpOauthStartResource,
} from "../../local-backend/contracts";
import { mcpServerAuthority } from "./integration-policy";

export interface OAuthAttemptAuthority {
  attemptId: number;
  accountServiceAuthority: string;
  serverAuthority: string;
}

export interface OAuthResolvedAuthorization {
  authorizationUrl: string;
  attempt: OAuthAttemptAuthority;
}

export interface McpOauthController {
  authorizationUrls: Record<string, string>;
  invalidate(name?: string): void;
  start(name: string): Promise<void>;
}

export function useMcpOauthController({
  authorityKey = "",
  mcp,
  onStartMcpOauth,
}: {
  authorityKey?: string;
  mcp: IntegrationMcpResource | null;
  onStartMcpOauth(name: string): Promise<McpOauthStartResource>;
}): McpOauthController {
  const [resolved, setResolved] =
    useState<Record<string, OAuthResolvedAuthorization>>({});
  const sequenceRef = useRef(0);
  const attemptsRef = useRef(new Map<string, OAuthAttemptAuthority>());
  const previousAuthorityRef = useRef(authorityKey);
  const authorityRef = useRef(authorityKey);
  const mcpRef = useRef(mcp);
  authorityRef.current = authorityKey;
  mcpRef.current = mcp;

  useEffect(() => {
    if (previousAuthorityRef.current !== authorityKey) {
      previousAuthorityRef.current = authorityKey;
      attemptsRef.current.clear();
      setResolved({});
      return;
    }
    const invalidated: string[] = [];
    for (const [name, attempt] of attemptsRef.current) {
      const server = mcp?.servers.find((candidate) => candidate.name === name);
      if (!server
        || server.authStatus !== "notLoggedIn"
        || mcpServerAuthority(server) !== attempt.serverAuthority) {
        attemptsRef.current.delete(name);
        invalidated.push(name);
      }
    }
    if (invalidated.length > 0) {
      setResolved((values) => omitKeys(values, invalidated));
    }
  }, [authorityKey, mcp]);

  const invalidate = (name?: string) => {
    if (name) {
      attemptsRef.current.delete(name);
      setResolved((values) => omitKeys(values, [name]));
      return;
    }
    attemptsRef.current.clear();
    setResolved({});
  };
  const start = async (name: string) => {
    const server = mcpRef.current?.servers.find(
      (candidate) => candidate.name === name,
    );
    if (!server || server.authStatus !== "notLoggedIn") return;
    const attempt: OAuthAttemptAuthority = {
      attemptId: ++sequenceRef.current,
      accountServiceAuthority: authorityRef.current,
      serverAuthority: mcpServerAuthority(server),
    };
    attemptsRef.current.set(name, attempt);
    setResolved((values) => omitKeys(values, [name]));
    try {
      const resource = await onStartMcpOauth(name);
      const currentAttempt = attemptsRef.current.get(name);
      const currentServer = mcpRef.current?.servers.find(
        (candidate) => candidate.name === name,
      );
      if (currentAttempt?.attemptId !== attempt.attemptId
        || currentAttempt.accountServiceAuthority !== authorityRef.current
        || currentAttempt.serverAuthority !== attempt.serverAuthority
        || !currentServer
        || currentServer.authStatus !== "notLoggedIn"
        || mcpServerAuthority(currentServer) !== attempt.serverAuthority) return;
      setResolved((values) => ({
        ...values,
        [name]: { authorizationUrl: resource.authorizationUrl, attempt },
      }));
    } catch (error) {
      recordFailure("integrations.mcp.oauth.start", error);
    }
  };
  const authorizationUrls = Object.fromEntries((mcp?.servers ?? []).flatMap((server) => {
    const authorizationUrl = currentOauthAuthorizationUrl(
      resolved[server.name],
      attemptsRef.current.get(server.name),
      authorityKey,
      server,
    );
    return authorizationUrl ? [[server.name, authorizationUrl]] : [];
  }));

  return { authorizationUrls, invalidate, start };
}

export function currentOauthAuthorizationUrl(
  authorization: OAuthResolvedAuthorization | undefined,
  attempt: OAuthAttemptAuthority | undefined,
  authorityKey: string,
  server: IntegrationMcpResource["servers"][number] | undefined,
): string | null {
  if (!authorization || !attempt || !server || server.authStatus !== "notLoggedIn") {
    return null;
  }
  const resolvedAttempt = authorization.attempt;
  if (resolvedAttempt.attemptId !== attempt.attemptId
    || resolvedAttempt.accountServiceAuthority !== attempt.accountServiceAuthority
    || resolvedAttempt.serverAuthority !== attempt.serverAuthority
    || resolvedAttempt.accountServiceAuthority !== authorityKey
    || resolvedAttempt.serverAuthority !== mcpServerAuthority(server)) return null;
  return authorization.authorizationUrl;
}

function omitKeys<T>(values: Record<string, T>, keys: string[]): Record<string, T> {
  const next = { ...values };
  for (const key of keys) delete next[key];
  return next;
}
