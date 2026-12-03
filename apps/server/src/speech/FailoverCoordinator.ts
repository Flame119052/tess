export type TessHostRole = "imac_home" | "vps_standby";

export interface HostHeartbeat {
  readonly hostId: string;
  readonly role: TessHostRole;
  readonly timestampMs: number;
  readonly stateVersion: number;
  readonly capabilities: {
    readonly foregroundComputerControl: boolean;
    readonly backgroundWorkspace: boolean;
    readonly visibleBrowser: boolean;
    readonly headlessBrowser: boolean;
    readonly workers: boolean;
  };
}

export interface LeaseState {
  readonly activeHostId: string;
  readonly activeRole: TessHostRole;
  readonly leaseAcquiredAtMs: number;
  readonly leaseExpiresAtMs: number;
  readonly generation: number;
  readonly replicatedStateVersion: number;
}

export interface FailoverEvaluation {
  readonly lease: LeaseState;
  readonly transitioned: boolean;
  readonly reason: string;
  readonly computerUseStatus: "available" | "mac_away";
}

export interface FailoverConfig {
  readonly leaseTtlMs: number;
  readonly homeReturnQuorumMs: number;
}

const DEFAULT_CONFIG: FailoverConfig = {
  leaseTtlMs: 30_000,
  homeReturnQuorumMs: 10_000,
};

/** Single-active-host lease coordinator: fresh home heartbeats win; VPS takes over only after expiry. */
export function evaluateFailoverLease(input: {
  readonly currentLease: LeaseState | null;
  readonly homeHeartbeat: HostHeartbeat | null;
  readonly standbyHeartbeat: HostHeartbeat | null;
  readonly homeOnlineSinceMs: number | null;
  readonly nowMs: number;
  readonly config?: Partial<FailoverConfig>;
}): FailoverEvaluation {
  const cfg: FailoverConfig = { ...DEFAULT_CONFIG, ...input.config };
  const { currentLease, homeHeartbeat, standbyHeartbeat, nowMs } = input;

  const homeFresh = homeHeartbeat !== null && nowMs - homeHeartbeat.timestampMs <= cfg.leaseTtlMs;
  const standbyFresh =
    standbyHeartbeat !== null && nowMs - standbyHeartbeat.timestampMs <= cfg.leaseTtlMs;

  if (!currentLease) {
    if (homeFresh) {
      return {
        lease: {
          activeHostId: homeHeartbeat.hostId,
          activeRole: "imac_home",
          leaseAcquiredAtMs: nowMs,
          leaseExpiresAtMs: nowMs + cfg.leaseTtlMs,
          generation: 1,
          replicatedStateVersion: homeHeartbeat.stateVersion,
        },
        transitioned: true,
        reason: "initial_home_lease",
        computerUseStatus: "available",
      };
    }
    if (standbyFresh) {
      return {
        lease: {
          activeHostId: standbyHeartbeat.hostId,
          activeRole: "vps_standby",
          leaseAcquiredAtMs: nowMs,
          leaseExpiresAtMs: nowMs + cfg.leaseTtlMs,
          generation: 1,
          replicatedStateVersion: standbyHeartbeat.stateVersion,
        },
        transitioned: true,
        reason: "initial_vps_failover",
        computerUseStatus: "mac_away",
      };
    }
    throw new Error("No live Tess host heartbeat available.");
  }

  // Case 1: iMac currently holds the lease.
  if (currentLease.activeRole === "imac_home") {
    if (homeFresh) {
      return {
        lease: {
          ...currentLease,
          leaseExpiresAtMs: nowMs + cfg.leaseTtlMs,
          replicatedStateVersion: Math.max(
            currentLease.replicatedStateVersion,
            homeHeartbeat.stateVersion,
          ),
        },
        transitioned: false,
        reason: "home_lease_renewed",
        computerUseStatus: "available",
      };
    }
    if (nowMs >= currentLease.leaseExpiresAtMs && standbyFresh) {
      return {
        lease: {
          activeHostId: standbyHeartbeat.hostId,
          activeRole: "vps_standby",
          leaseAcquiredAtMs: nowMs,
          leaseExpiresAtMs: nowMs + cfg.leaseTtlMs,
          generation: currentLease.generation + 1,
          replicatedStateVersion: Math.max(
            currentLease.replicatedStateVersion,
            standbyHeartbeat.stateVersion,
          ),
        },
        transitioned: true,
        reason: "home_expired_failed_over_to_vps",
        computerUseStatus: "mac_away",
      };
    }
    return {
      lease: currentLease,
      transitioned: false,
      reason: "home_grace_period",
      computerUseStatus: "available",
    };
  }

  // Case 2: paperclip-vps currently holds the lease.
  const homeStableDuration =
    homeFresh && input.homeOnlineSinceMs !== null ? nowMs - input.homeOnlineSinceMs : 0;
  const homeCaughtUp =
    homeFresh && homeHeartbeat.stateVersion >= currentLease.replicatedStateVersion;

  if (homeFresh && homeStableDuration >= cfg.homeReturnQuorumMs && homeCaughtUp) {
    return {
      lease: {
        activeHostId: homeHeartbeat.hostId,
        activeRole: "imac_home",
        leaseAcquiredAtMs: nowMs,
        leaseExpiresAtMs: nowMs + cfg.leaseTtlMs,
        generation: currentLease.generation + 1,
        replicatedStateVersion: homeHeartbeat.stateVersion,
      },
      transitioned: true,
      reason: "home_returned_and_caught_up",
      computerUseStatus: "available",
    };
  }

  if (standbyFresh) {
    return {
      lease: {
        ...currentLease,
        leaseExpiresAtMs: nowMs + cfg.leaseTtlMs,
        replicatedStateVersion: Math.max(
          currentLease.replicatedStateVersion,
          standbyHeartbeat.stateVersion,
        ),
      },
      transitioned: false,
      reason: homeFresh ? "waiting_for_home_sync_and_quorum" : "vps_lease_renewed",
      computerUseStatus: "mac_away",
    };
  }

  return {
    lease: currentLease,
    transitioned: false,
    reason: "standby_unreachable_holding_last_lease",
    computerUseStatus: "mac_away",
  };
}
