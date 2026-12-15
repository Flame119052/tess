/**
 * Credit balance alerts are separate from workflow failures and rate limiting.
 * Only a fresh, authoritative, scoped balance reading may say credits ran out.
 */
export type CreditAlertOutcome =
  | "workflow_failed"
  | "rate_limited"
  | "timeout"
  | "absent_data"
  | "quota_exhausted"
  | "quota_reset"
  | "balance_ok";

export type CreditAlertClaim =
  | "credits_exhausted"
  | "rate_limited"
  | "could_not_verify"
  | "workflow_failed"
  | "no_alert";

export type CreditAlertFreshness = "fresh" | "stale" | "unknown";

export interface CreditAlertSource {
  readonly kind: "provider-balance" | "turn-report" | "http-response" | "workflow" | "probe";
  readonly label: string;
  /** True only for a scoped balance/quota reading from the service that owns the balance. */
  readonly authoritative: boolean;
}

export interface CreditAlertObservation {
  /** Service that owns the balance, such as a provider driver or hub. */
  readonly service: string;
  /** Exact account (or pooled account) this observation belongs to. */
  readonly accountScope: string;
  readonly source: CreditAlertSource;
  readonly observedAt: string;
  readonly outcome: CreditAlertOutcome;
  readonly reason?: string;
  /** Last known balance, if any. Stale values stay dated; they never authorize a new action. */
  readonly balance?: {
    readonly usedPercent?: number;
    readonly remainingPercent?: number;
    readonly resetsAt?: string;
  };
}

export interface CreditAlertWarning {
  readonly id: string;
  readonly claim: "credits_exhausted";
  readonly service: string;
  readonly accountScope: string;
  readonly source: CreditAlertSource;
  readonly observedAt: string;
  readonly reason?: string;
  readonly message: string;
}

export interface CreditAlertEntry {
  readonly service: string;
  readonly accountScope: string;
  readonly source: CreditAlertSource;
  readonly observedAt: string;
  readonly freshness: CreditAlertFreshness;
  readonly outcome: CreditAlertOutcome;
  readonly claim: CreditAlertClaim;
  readonly reason?: string;
  readonly warning: CreditAlertWarning | null;
  readonly alertedIncidentId: string | null;
}

export interface CreditAlertDecision {
  readonly claim: CreditAlertClaim;
  /** True only when a new notification should be sent for this incident. */
  readonly alert: boolean;
  readonly message: string;
  readonly retryable: boolean;
  readonly freshness: CreditAlertFreshness;
  readonly warning: CreditAlertWarning | null;
  readonly entry: CreditAlertEntry;
}

export interface CreditAlertLedgerState {
  readonly version: 1;
  readonly entries: ReadonlyArray<CreditAlertEntry>;
}

const CREDIT_ALERT_MAX_AGE_MS = 15 * 60_000;

const scopeKey = (service: string, accountScope: string) => `${service}\u0000${accountScope}`;

function creditAlertFreshness(observedAt: string, now: number): CreditAlertFreshness {
  const at = Date.parse(observedAt);
  if (!Number.isFinite(at)) return "unknown";
  return now - at <= CREDIT_ALERT_MAX_AGE_MS ? "fresh" : "stale";
}

function warningMessage(service: string, accountScope: string) {
  return `Credits ran out for ${service} (${accountScope}).`;
}

export class UsageLimitsCreditAlertLedger {
  readonly #entries = new Map<string, CreditAlertEntry>();

  constructor(state?: CreditAlertLedgerState) {
    if (state !== undefined) this.restore(state);
  }

  restore(state: CreditAlertLedgerState) {
    this.#entries.clear();
    for (const entry of state.entries) {
      this.#entries.set(scopeKey(entry.service, entry.accountScope), entry);
    }
  }

  snapshot(): CreditAlertLedgerState {
    return {
      version: 1,
      entries: Array.from(this.#entries.values()).sort((left, right) =>
        scopeKey(left.service, left.accountScope).localeCompare(
          scopeKey(right.service, right.accountScope),
        ),
      ),
    };
  }

  activeWarnings(): ReadonlyArray<CreditAlertWarning> {
    return Array.from(this.#entries.values())
      .flatMap((entry) => (entry.warning === null ? [] : [entry.warning]))
      .sort((left, right) =>
        scopeKey(left.service, left.accountScope).localeCompare(
          scopeKey(right.service, right.accountScope),
        ),
      );
  }

  find(service: string, accountScope: string): CreditAlertEntry | undefined {
    return this.#entries.get(scopeKey(service, accountScope));
  }

  observe(observation: CreditAlertObservation, now: number): CreditAlertDecision {
    const key = scopeKey(observation.service, observation.accountScope);
    const previous = this.#entries.get(key);
    const freshness = creditAlertFreshness(observation.observedAt, now);
    const authoritativeBalance =
      observation.source.authoritative &&
      (observation.outcome === "quota_exhausted" ||
        observation.outcome === "quota_reset" ||
        observation.outcome === "balance_ok");

    const settle = (
      claim: CreditAlertClaim,
      message: string,
      options: {
        readonly alert?: boolean;
        readonly retryable?: boolean;
        readonly warning?: CreditAlertWarning | null;
        readonly alertedIncidentId?: string | null;
      } = {},
    ): CreditAlertDecision => {
      const entry: CreditAlertEntry = {
        service: observation.service,
        accountScope: observation.accountScope,
        source: observation.source,
        observedAt: observation.observedAt,
        freshness,
        outcome: observation.outcome,
        claim,
        ...(observation.reason === undefined ? {} : { reason: observation.reason }),
        warning: options.warning ?? null,
        alertedIncidentId: options.alertedIncidentId ?? null,
      };
      this.#entries.set(key, entry);
      return {
        claim,
        alert: options.alert === true,
        message,
        retryable: options.retryable === true,
        freshness,
        warning: entry.warning,
        entry,
      };
    };

    if (observation.outcome === "workflow_failed") {
      return settle(
        "workflow_failed",
        "The workflow failed. That alone does not show credits ran out.",
        {
          warning: previous?.warning ?? null,
          alertedIncidentId: previous?.alertedIncidentId ?? null,
        },
      );
    }

    if (observation.outcome === "rate_limited") {
      return settle(
        "rate_limited",
        `${observation.service} is limiting requests right now. That is not a balance reading.`,
        {
          warning: previous?.warning ?? null,
          alertedIncidentId: previous?.alertedIncidentId ?? null,
        },
      );
    }

    if (observation.outcome === "timeout" || observation.outcome === "absent_data") {
      const what =
        observation.outcome === "timeout"
          ? "timed out while checking"
          : "has no balance reading for";
      return settle(
        "could_not_verify",
        `Tess couldn't verify the balance: ${observation.service} ${what} ${observation.accountScope}. Try again.`,
        {
          retryable: true,
          warning: previous?.warning ?? null,
          alertedIncidentId: previous?.alertedIncidentId ?? null,
        },
      );
    }

    if (!authoritativeBalance) {
      return settle(
        "could_not_verify",
        `Tess couldn't verify the balance for ${observation.service} (${observation.accountScope}). Try again.`,
        {
          retryable: true,
          warning: previous?.warning ?? null,
          alertedIncidentId: previous?.alertedIncidentId ?? null,
        },
      );
    }

    if (freshness !== "fresh") {
      return settle(
        "could_not_verify",
        `The last balance for ${observation.service} (${observation.accountScope}) is from ${observation.observedAt}. Tess couldn't verify it now. Try again.`,
        {
          retryable: true,
          warning: previous?.warning ?? null,
          alertedIncidentId: previous?.alertedIncidentId ?? null,
        },
      );
    }

    if (observation.outcome === "quota_reset" || observation.outcome === "balance_ok") {
      return settle("no_alert", "");
    }

    const prior = previous?.warning;
    if (prior?.claim === "credits_exhausted") {
      return settle("credits_exhausted", prior.message, {
        alert: false,
        warning: prior,
        alertedIncidentId: previous?.alertedIncidentId ?? prior.id,
      });
    }
    const incidentId = `${key}:${observation.observedAt}`;
    const warning: CreditAlertWarning = {
      id: incidentId,
      claim: "credits_exhausted",
      service: observation.service,
      accountScope: observation.accountScope,
      source: observation.source,
      observedAt: observation.observedAt,
      ...(observation.reason === undefined ? {} : { reason: observation.reason }),
      message: warningMessage(observation.service, observation.accountScope),
    };
    return settle("credits_exhausted", warning.message, {
      alert: true,
      warning,
      alertedIncidentId: incidentId,
    });
  }
}
