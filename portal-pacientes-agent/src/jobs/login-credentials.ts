export interface LoginCredentials {
  username: string;
  password: string;
  providerTermsAccepted?: boolean;
}

/** Owned by one runner, outside the job, its event history and storage checkpoints. */
export class OneUseLogin {
  #value: LoginCredentials | undefined;

  #taken = false;
  #onConfirmed: (() => void) | undefined;

  constructor(value: LoginCredentials, onConfirmed?: () => void) {
    this.#value = { ...value };
    this.#onConfirmed = onConfirmed;
  }

  confirmAuthentication(): void {
    const persist = this.#onConfirmed;
    this.#onConfirmed = undefined;
    const taken = this.#taken;
    this.#taken = false;
    try { if (taken) persist?.(); } catch { /* Do not expose storage failures or interrupt the search. */ }
  }

  cancel(): void {
    this.#taken = false;
    this.#onConfirmed = undefined;
    this.revoke();
  }

  take(): LoginCredentials | undefined {
    const value = this.#value;
    this.#taken ||= !!value;
    this.revoke();
    return value;
  }

  revoke(): void {
    this.#value = undefined;
  }
}
