import {
  decodeAccountUsageResource,
  decodeAccountSnapshot,
  type AccountLoginRequest,
  type AccountLoginV2Request,
  type AccountPasswordResetCompleteRequest,
  type AccountPasswordResetStartRequest,
  type AccountRedeemRequest,
  type AccountRegisterRequest,
  type AccountRegisterStartRequest,
  type AccountRegisterVerifyRequest,
  type AccountSnapshot,
  type AccountUsageResource,
  type CapabilityListResource,
  type CredentialDeleteResource,
  type CredentialListResource,
  type CredentialMutationResource,
  type ProviderCatalogResource,
} from "../contracts/account";
import type { LocalApiTransport } from "./local-api-transport";

export interface AccountClient {
  accountStatus(): Promise<AccountSnapshot>;
  refreshAccount(requestId: string): Promise<AccountSnapshot>;
  readAccountUsage(): Promise<AccountUsageResource>;
  login(
    request: AccountLoginRequest,
    requestId: string,
  ): Promise<AccountSnapshot>;
  loginV2(
    request: AccountLoginV2Request,
    requestId: string,
  ): Promise<AccountSnapshot>;
  registerStart(
    request: AccountRegisterStartRequest,
    requestId: string,
  ): Promise<void>;
  registerVerify(
    request: AccountRegisterVerifyRequest,
    requestId: string,
  ): Promise<void>;
  passwordResetStart(
    request: AccountPasswordResetStartRequest,
    requestId: string,
  ): Promise<void>;
  passwordResetComplete(
    request: AccountPasswordResetCompleteRequest,
    requestId: string,
  ): Promise<void>;
  register(
    request: AccountRegisterRequest,
    requestId: string,
  ): Promise<AccountSnapshot>;
  redeem(
    request: AccountRedeemRequest,
    requestId: string,
  ): Promise<AccountSnapshot>;
  logout(requestId: string): Promise<AccountSnapshot>;
  listProviders(): Promise<ProviderCatalogResource>;
  listCredentials(): Promise<CredentialListResource>;
  storeCredential(
    providerId: string,
    value: string,
    requestId: string,
    baseUrl?: string | null,
  ): Promise<CredentialMutationResource>;
  revalidateCredential(
    providerId: string,
    requestId: string,
  ): Promise<CredentialMutationResource>;
  deleteCredential(
    providerId: string,
    requestId: string,
  ): Promise<CredentialDeleteResource>;
  listCapabilities(): Promise<CapabilityListResource>;
}

export function createAccountClient(
  transport: LocalApiTransport,
): AccountClient {
  const { mutation, request } = transport;
  return {
    accountStatus: () => request("/v1/account/status", {}, decodeAccountSnapshot),
    refreshAccount: (requestId) =>
      mutation(
        "/v1/account/refresh",
        "POST",
        requestId,
        undefined,
        decodeAccountSnapshot,
      ),
    readAccountUsage: () => request("/v1/account/usage", {}, decodeAccountUsageResource),
    login: (body, requestId) =>
      mutation(
        "/v1/account/login",
        "POST",
        requestId,
        body,
        decodeAccountSnapshot,
      ),
    loginV2: (body, requestId) =>
      mutation(
        "/v1/account/login-v2",
        "POST",
        requestId,
        body,
        decodeAccountSnapshot,
      ),
    registerStart: (body, requestId) =>
      mutation(
        "/v1/account/register-start",
        "POST",
        requestId,
        body,
        decodeNoContent,
      ),
    registerVerify: (body, requestId) =>
      mutation(
        "/v1/account/register-verify",
        "POST",
        requestId,
        body,
        decodeNoContent,
      ),
    passwordResetStart: (body, requestId) =>
      mutation(
        "/v1/account/password-reset-start",
        "POST",
        requestId,
        body,
        decodeNoContent,
      ),
    passwordResetComplete: (body, requestId) =>
      mutation(
        "/v1/account/password-reset-complete",
        "POST",
        requestId,
        body,
        decodeNoContent,
      ),
    register: (body, requestId) =>
      mutation(
        "/v1/account/register",
        "POST",
        requestId,
        body,
        decodeAccountSnapshot,
      ),
    redeem: (body, requestId) =>
      mutation(
        "/v1/account/redeem",
        "POST",
        requestId,
        body,
        decodeAccountSnapshot,
      ),
    logout: (requestId) =>
      mutation(
        "/v1/account/logout",
        "POST",
        requestId,
        undefined,
        decodeAccountSnapshot,
      ),
    listProviders: () => request("/v1/providers"),
    listCredentials: () => request("/v1/credentials"),
    storeCredential: (providerId, value, requestId, baseUrl) =>
      mutation(
        `/v1/credentials/${segment(providerId)}/store`,
        "POST",
        requestId,
        baseUrl?.trim() ? { value, baseUrl: baseUrl.trim() } : { value },
      ),
    revalidateCredential: (providerId, requestId) =>
      mutation(
        `/v1/credentials/${segment(providerId)}/revalidate`,
        "POST",
        requestId,
      ),
    deleteCredential: (providerId, requestId) =>
      mutation(
        `/v1/credentials/${segment(providerId)}`,
        "DELETE",
        requestId,
      ),
    listCapabilities: () => request("/v1/capabilities"),
  };
}

function decodeNoContent(_value: unknown, response: Response): void {
  if (response.status !== 204) throw new TypeError("expected no-content response");
}

function segment(value: string): string {
  return encodeURIComponent(value);
}
