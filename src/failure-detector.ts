/**
 * Heartbeat failure detection logic.
 *
 * Classifies heartbeat outcomes into success/failure with specific reasons.
 * Kept pure and stateless — the registry handles state transitions.
 */

import type { CircuitBreakerConfig } from "./circuit-state.js";

export interface HeartbeatOutcome {
  readonly isFailure: boolean;
  readonly reason: string;
}

export interface HeartbeatEventData {
  readonly status?: string;
  readonly reason?: string;
  readonly durationMs?: number;
  readonly preview?: string;
}

export interface AgentEndEventData {
  readonly success: boolean;
  readonly error?: string;
  readonly durationMs?: number;
}

export interface AgentEndContextData {
  readonly agentId?: string;
  readonly trigger?: string;
  readonly sessionKey?: string;
}

export interface UsageData {
  readonly input?: number;
  readonly output?: number;
  readonly total?: number;
}

/**
 * Evaluate a heartbeat event from the onHeartbeatEvent listener.
 */
export function evaluateHeartbeatEvent(
  event: HeartbeatEventData,
  config: CircuitBreakerConfig,
): HeartbeatOutcome {
  const status = event.status ?? "unknown";

  // Explicit failure status
  if (status === "failed") {
    return {
      isFailure: true,
      reason: `Heartbeat failed: ${event.reason ?? "unknown error"}`,
    };
  }

  // Duration exceeded
  if (
    typeof event.durationMs === "number" &&
    event.durationMs > config.maxHeartbeatDurationMs
  ) {
    return {
      isFailure: true,
      reason: `Heartbeat took ${Math.round(event.durationMs / 1000)}s (limit: ${Math.round(config.maxHeartbeatDurationMs / 1000)}s)`,
    };
  }

  // Successful statuses
  if (status === "ok-empty" || status === "ok-token" || status === "sent") {
    return { isFailure: false, reason: status };
  }

  // Skipped is not a failure — it means the gateway chose not to run
  if (status === "skipped") {
    return { isFailure: false, reason: `skipped: ${event.reason ?? "unknown"}` };
  }

  // Unknown status — not enough signal to call it a failure
  return { isFailure: false, reason: `unknown status: ${status}` };
}

/**
 * Evaluate an agent_end event to detect heartbeat-specific failures.
 */
export function evaluateAgentEnd(
  event: AgentEndEventData,
  context: AgentEndContextData,
  config: CircuitBreakerConfig,
): HeartbeatOutcome | null {
  // Only evaluate heartbeat-triggered runs
  if (context.trigger !== "heartbeat") return null;

  if (!event.success) {
    return {
      isFailure: true,
      reason: `Agent run failed: ${event.error ?? "unknown error"}`,
    };
  }

  if (
    typeof event.durationMs === "number" &&
    event.durationMs > config.maxHeartbeatDurationMs
  ) {
    return {
      isFailure: true,
      reason: `Heartbeat run took ${Math.round(event.durationMs / 1000)}s (limit: ${Math.round(config.maxHeartbeatDurationMs / 1000)}s)`,
    };
  }

  return { isFailure: false, reason: "agent_end success" };
}

/**
 * Estimate cost from token usage and check against threshold.
 *
 * Uses a rough heuristic: $1 per 1M input tokens, $3 per 1M output tokens.
 * These are approximate for typical OpenRouter free/cheap models.
 * The exact cost doesn't matter much — the threshold is a safety net, not accounting.
 */
export function evaluateCost(
  usage: UsageData | undefined,
  config: CircuitBreakerConfig,
): HeartbeatOutcome | null {
  if (!usage) return null;

  const inputTokens = usage.input ?? 0;
  const outputTokens = usage.output ?? 0;

  // Rough cost estimate: $1/1M input, $3/1M output (conservative for free models)
  const estimatedCost =
    (inputTokens / 1_000_000) * 1.0 + (outputTokens / 1_000_000) * 3.0;

  if (estimatedCost > config.maxHeartbeatCostUsd) {
    return {
      isFailure: true,
      reason: `Estimated cost $${estimatedCost.toFixed(2)} exceeds limit $${config.maxHeartbeatCostUsd.toFixed(2)} (${inputTokens} in / ${outputTokens} out)`,
    };
  }

  return null;
}
