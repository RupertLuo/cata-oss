import type { EventEnvelope } from "../../local-backend/contracts";
import { accountAuthorityIdentity } from "../../local-backend/contracts";
import { decodeEventEnvelope } from "../event-contract";
import type { WorkbenchState, WorkbenchStore } from "../workbench-store";

interface RecoveryAuthority {
  account: string;
  serviceInstanceId: string;
}

interface RecoveryClaim {
  authority: RecoveryAuthority;
  token: string;
}

export class LegacyHistoryRecovery {
  #pending: RecoveryClaim | null = null;
  #publishedToken: string | null = null;

  constructor(private readonly store: WorkbenchStore) {}

  acceptClaim(
    event: EventEnvelope,
    state = this.store.getState(),
    lastSequence = state.lastSequence,
  ): boolean {
    if (
      this.#pending
      || this.#publishedToken
      || !isValidClaim(event, state, lastSequence)
    ) {
      return false;
    }
    this.#pending = {
      authority: authorityOf(state),
      token: `${event.serviceInstanceId}:${event.sequence}`,
    };
    return true;
  }

  async hydrate(
    operation: () => Promise<void>,
  ): Promise<void> {
    const authority = currentAuthority(this.store.getState());
    try {
      await operation();
    } finally {
      const current = currentAuthority(this.store.getState());
      if (!sameAuthority(authority, current)) {
        this.clear();
      }
    }
  }

  complete(succeeded: boolean): void {
    if (!succeeded) return;
    const pending = this.#pending;
    const current = currentAuthority(this.store.getState());
    if (!pending || !sameAuthority(pending.authority, current)) return;
    this.#pending = null;
    this.#publishedToken = pending.token;
    this.store.setState({ legacyHistoryNotice: true });
  }

  clear(): void {
    this.#pending = null;
    this.#publishedToken = null;
    if (this.store.getState().legacyHistoryNotice) {
      this.store.setState({ legacyHistoryNotice: false });
    }
  }

  abandonConnection(): void {
    this.#pending = null;
  }

  dismiss(): void {
    this.#publishedToken = null;
    if (this.store.getState().legacyHistoryNotice) {
      this.store.setState({ legacyHistoryNotice: false });
    }
  }
}

function isValidClaim(
  event: EventEnvelope,
  state: WorkbenchState,
  lastSequence: number,
): boolean {
  if (
    event.kind !== "legacyHistory.claimed"
    || event.sequence <= lastSequence
    || state.serviceInstanceId !== event.serviceInstanceId
    || state.account.access !== "active"
  ) return false;
  try {
    decodeEventEnvelope(event);
    return true;
  } catch {
    return false;
  }
}

function currentAuthority(state: WorkbenchState): RecoveryAuthority | null {
  return state.serviceInstanceId && state.account.access === "active"
    ? authorityOf(state)
    : null;
}

function authorityOf(state: WorkbenchState): RecoveryAuthority {
  return {
    account: accountAuthorityIdentity(state.account),
    serviceInstanceId: state.serviceInstanceId ?? "",
  };
}

function sameAuthority(
  left: RecoveryAuthority | null,
  right: RecoveryAuthority | null,
): boolean {
  return left !== null
    && right !== null
    && left.account === right.account
    && left.serviceInstanceId === right.serviceInstanceId;
}
