import { recordBestEffortFailure } from "../../platform/error-diagnostics";

export const RECENT_LOGIN_STORAGE_KEY = "catalyst.account.recent-logins.v1";

const MAX_EMAIL_LENGTH = 254;
const MAX_RECENT_LOGINS = 5;
const MAX_STORED_LENGTH = 2_048;

export function readRecentLoginEmails(
  storage: Pick<Storage, "getItem"> = localStorage,
): string[] {
  let raw: string | null;
  try {
    raw = storage.getItem(RECENT_LOGIN_STORAGE_KEY);
  } catch (error) {
    // error-policy: best-effort recent-login restoration cannot change account authority
    recordBestEffortFailure("account.recent-logins.read", error);
    return [];
  }
  if (!raw || raw.length > MAX_STORED_LENGTH) return [];
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    // error-policy: best-effort invalid recent-login preference cannot change account authority
    recordBestEffortFailure("account.recent-logins.parse", error);
    return [];
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const record = value as Record<string, unknown>;
  if (record.version !== 1 || !Array.isArray(record.emails)) return [];
  return normalizeEmails(record.emails);
}

export function rememberRecentLoginEmail(
  email: string,
  storage: Pick<Storage, "getItem" | "setItem"> = localStorage,
): void {
  const normalized = normalizeEmail(email);
  if (!normalized) return;
  const current = readRecentLoginEmails(storage);
  writeRecentLoginEmails([
    normalized,
    ...current.filter((candidate) => candidate.toLocaleLowerCase() !== normalized.toLocaleLowerCase()),
  ], storage);
}

export function forgetRecentLoginEmail(
  email: string,
  storage: Pick<Storage, "getItem" | "setItem"> = localStorage,
): string[] {
  const next = readRecentLoginEmails(storage)
    .filter((candidate) => candidate.toLocaleLowerCase() !== email.trim().toLocaleLowerCase());
  writeRecentLoginEmails(next, storage);
  return next;
}

function writeRecentLoginEmails(
  emails: unknown[],
  storage: Pick<Storage, "setItem">,
): void {
  const normalized = normalizeEmails(emails);
  try {
    storage.setItem(RECENT_LOGIN_STORAGE_KEY, JSON.stringify({ version: 1, emails: normalized }));
  } catch (error) {
    // error-policy: best-effort recent-login persistence cannot change authentication result
    recordBestEffortFailure("account.recent-logins.write", error);
  }
}

function normalizeEmails(values: unknown[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string") continue;
    const email = normalizeEmail(value);
    if (!email) continue;
    const identity = email.toLocaleLowerCase();
    if (seen.has(identity)) continue;
    seen.add(identity);
    result.push(email);
    if (result.length === MAX_RECENT_LOGINS) break;
  }
  return result;
}

function normalizeEmail(value: string): string | null {
  const email = value.trim();
  if (!email || email.length > MAX_EMAIL_LENGTH || /[\u0000-\u001f\u007f]/u.test(email)) return null;
  const at = email.indexOf("@");
  if (at <= 0 || at !== email.lastIndexOf("@") || at === email.length - 1) return null;
  return email;
}
