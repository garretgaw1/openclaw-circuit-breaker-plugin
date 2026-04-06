/**
 * Per-agent circuit breaker state machine.
 *
 * States:
 *   CLOSED    → Normal operation. Heartbeats fire as configured.
 *   OPEN      → Agent is unhealthy. Heartbeats are blocked.
 *   HALF_OPEN → Recovery probe. One heartbeat allowed through to test health.
 *
 * Transitions:
 *   CLOSED    → OPEN      : failureThreshold consecutive failures
 *   OPEN      → HALF_OPEN : recoveryTimeoutMs elapsed
 *   HALF_OPEN → CLOSED    : successThreshold consecutive successes
 *   HALF_OPEN → OPEN      : any failure
 */

export type CircuitState = "closed" | "open" | "half_open";

export interface CircuitBreakerConfig {
  readonly failureThreshold: number;
  readonly recoveryTimeoutMs: number;
  readonly successThreshold: number;
  readonly maxHeartbeatDurationMs: number;
  readonly maxHeartbeatCostUsd: number;
}

export const DEFAULT_CONFIG: CircuitBreakerConfig = {
  failureThreshold: 3,
  recoveryTimeoutMs: 30 * 60 * 1000, // 30 minutes
  successThreshold: 1,
  maxHeartbeatDurationMs: 120_000, // 2 minutes
  maxHeartbeatCostUsd: 0.5,
};

export interface AgentCircuitSnapshot {
  readonly state: CircuitState;
  readonly consecutiveFailures: number;
  readonly consecutiveSuccesses: number;
  readonly lastFailureAt: number | null;
  readonly openedAt: number | null;
  readonly lastHealthyAt: number | null;
  readonly lastCheckAt: number | null;
  readonly originalInterval: string | null;
  readonly failureReasons: readonly string[];
}

interface MutableAgentState {
  state: CircuitState;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  lastFailureAt: number | null;
  openedAt: number | null;
  lastHealthyAt: number | null;
  lastCheckAt: number | null;
  originalInterval: string | null;
  failureReasons: string[];
}

export type StateChangeEvent = {
  readonly agentId: string;
  readonly previousState: CircuitState;
  readonly newState: CircuitState;
  readonly reason: string;
  readonly timestamp: number;
};

export type StateChangeListener = (event: StateChangeEvent) => void;

/**
 * Manages circuit breaker state for all monitored agents.
 *
 * Thread-safe within a single Node process (single-threaded event loop).
 * State is kept in memory; persistence is handled externally via snapshots.
 */
export class CircuitBreakerRegistry {
  private readonly agents = new Map<string, MutableAgentState>();
  private readonly config: CircuitBreakerConfig;
  private readonly listeners: StateChangeListener[] = [];

  constructor(config: Partial<CircuitBreakerConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  onStateChange(listener: StateChangeListener): () => void {
    this.listeners.push(listener);
    return () => {
      const index = this.listeners.indexOf(listener);
      if (index !== -1) this.listeners.splice(index, 1);
    };
  }

  /**
   * Record a successful heartbeat for an agent.
   */
  recordSuccess(agentId: string, now: number = Date.now()): void {
    const agent = this.getOrCreateAgent(agentId);
    agent.lastCheckAt = now;

    const previous = agent.state;

    switch (agent.state) {
      case "closed":
        agent.consecutiveFailures = 0;
        agent.consecutiveSuccesses += 1;
        agent.failureReasons = [];
        agent.lastHealthyAt = now;
        break;

      case "half_open":
        agent.consecutiveSuccesses += 1;
        if (agent.consecutiveSuccesses >= this.config.successThreshold) {
          agent.state = "closed";
          agent.consecutiveFailures = 0;
          agent.failureReasons = [];
          agent.openedAt = null;
          agent.lastHealthyAt = now;
          this.notifyListeners({
            agentId,
            previousState: previous,
            newState: "closed",
            reason: `Recovery confirmed after ${this.config.successThreshold} successful heartbeat(s)`,
            timestamp: now,
          });
        }
        break;

      case "open":
        // Shouldn't happen — heartbeats are blocked in open state.
        // Treat as half_open success if it somehow fires.
        agent.consecutiveSuccesses = 1;
        if (agent.consecutiveSuccesses >= this.config.successThreshold) {
          agent.state = "closed";
          agent.consecutiveFailures = 0;
          agent.failureReasons = [];
          agent.openedAt = null;
          agent.lastHealthyAt = now;
          this.notifyListeners({
            agentId,
            previousState: previous,
            newState: "closed",
            reason: "Unexpected success in open state — closing circuit",
            timestamp: now,
          });
        }
        break;
    }
  }

  /**
   * Record a heartbeat failure for an agent.
   */
  recordFailure(agentId: string, reason: string, now: number = Date.now()): void {
    const agent = this.getOrCreateAgent(agentId);
    agent.lastCheckAt = now;
    agent.lastFailureAt = now;
    agent.consecutiveSuccesses = 0;

    // Keep a rolling window of recent failure reasons (max 10)
    agent.failureReasons.push(reason);
    if (agent.failureReasons.length > 10) {
      agent.failureReasons.shift();
    }

    const previous = agent.state;

    switch (agent.state) {
      case "closed":
        agent.consecutiveFailures += 1;
        if (agent.consecutiveFailures >= this.config.failureThreshold) {
          agent.state = "open";
          agent.openedAt = now;
          this.notifyListeners({
            agentId,
            previousState: previous,
            newState: "open",
            reason: `${this.config.failureThreshold} consecutive failures: ${reason}`,
            timestamp: now,
          });
        }
        break;

      case "half_open":
        agent.state = "open";
        agent.openedAt = now;
        agent.consecutiveFailures += 1;
        this.notifyListeners({
          agentId,
          previousState: previous,
          newState: "open",
          reason: `Recovery probe failed: ${reason}`,
          timestamp: now,
        });
        break;

      case "open":
        agent.consecutiveFailures += 1;
        break;
    }
  }

  /**
   * Check whether a heartbeat should be blocked for the given agent.
   *
   * Also handles the OPEN → HALF_OPEN transition when the recovery timeout
   * has elapsed.
   */
  shouldBlock(agentId: string, now: number = Date.now()): boolean {
    const agent = this.agents.get(agentId);
    if (!agent) return false;

    if (agent.state === "closed") return false;

    if (agent.state === "open") {
      if (this.isRecoveryTimeoutElapsed(agent, now)) {
        const previous = agent.state;
        agent.state = "half_open";
        agent.consecutiveSuccesses = 0;
        this.notifyListeners({
          agentId,
          previousState: previous,
          newState: "half_open",
          reason: `Recovery timeout elapsed (${Math.round(this.config.recoveryTimeoutMs / 60_000)}min) — allowing probe`,
          timestamp: now,
        });
        return false; // Allow the probe heartbeat through
      }
      return true; // Still in cooldown — block
    }

    // half_open: allow heartbeat through (it's the probe)
    return false;
  }

  /**
   * Store the original heartbeat interval before disabling.
   * Used to restore the interval when the circuit closes.
   */
  setOriginalInterval(agentId: string, interval: string): void {
    const agent = this.getOrCreateAgent(agentId);
    if (!agent.originalInterval) {
      agent.originalInterval = interval;
    }
  }

  getOriginalInterval(agentId: string): string | null {
    return this.agents.get(agentId)?.originalInterval ?? null;
  }

  getState(agentId: string): CircuitState {
    return this.agents.get(agentId)?.state ?? "closed";
  }

  getSnapshot(agentId: string): AgentCircuitSnapshot | null {
    const agent = this.agents.get(agentId);
    if (!agent) return null;
    return {
      state: agent.state,
      consecutiveFailures: agent.consecutiveFailures,
      consecutiveSuccesses: agent.consecutiveSuccesses,
      lastFailureAt: agent.lastFailureAt,
      openedAt: agent.openedAt,
      lastHealthyAt: agent.lastHealthyAt,
      lastCheckAt: agent.lastCheckAt,
      originalInterval: agent.originalInterval,
      failureReasons: [...agent.failureReasons],
    };
  }

  getAllSnapshots(): ReadonlyMap<string, AgentCircuitSnapshot> {
    const result = new Map<string, AgentCircuitSnapshot>();
    for (const [agentId] of this.agents) {
      const snapshot = this.getSnapshot(agentId);
      if (snapshot) result.set(agentId, snapshot);
    }
    return result;
  }

  /**
   * Force-close a circuit (manual override).
   */
  forceClose(agentId: string, now: number = Date.now()): void {
    const agent = this.agents.get(agentId);
    if (!agent) return;

    const previous = agent.state;
    agent.state = "closed";
    agent.consecutiveFailures = 0;
    agent.consecutiveSuccesses = 0;
    agent.failureReasons = [];
    agent.openedAt = null;

    if (previous !== "closed") {
      this.notifyListeners({
        agentId,
        previousState: previous,
        newState: "closed",
        reason: "Manual force-close",
        timestamp: now,
      });
    }
  }

  /**
   * Force-open a circuit (manual override).
   */
  forceOpen(agentId: string, reason: string, now: number = Date.now()): void {
    const agent = this.getOrCreateAgent(agentId);
    const previous = agent.state;
    agent.state = "open";
    agent.openedAt = now;

    if (previous !== "open") {
      this.notifyListeners({
        agentId,
        previousState: previous,
        newState: "open",
        reason: `Manual force-open: ${reason}`,
        timestamp: now,
      });
    }
  }

  private getOrCreateAgent(agentId: string): MutableAgentState {
    let agent = this.agents.get(agentId);
    if (!agent) {
      agent = {
        state: "closed",
        consecutiveFailures: 0,
        consecutiveSuccesses: 0,
        lastFailureAt: null,
        openedAt: null,
        lastHealthyAt: null,
        lastCheckAt: null,
        originalInterval: null,
        failureReasons: [],
      };
      this.agents.set(agentId, agent);
    }
    return agent;
  }

  private isRecoveryTimeoutElapsed(agent: MutableAgentState, now: number): boolean {
    if (!agent.openedAt) return false;
    return now - agent.openedAt >= this.config.recoveryTimeoutMs;
  }

  private notifyListeners(event: StateChangeEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Never let a listener crash the state machine
      }
    }
  }
}
