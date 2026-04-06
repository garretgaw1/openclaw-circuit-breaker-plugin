/**
 * OpenClaw Circuit Breaker Plugin
 *
 * Monitors agent heartbeats and applies the circuit breaker pattern:
 * - Tracks consecutive heartbeat failures per agent
 * - Opens the circuit (blocks heartbeats) after N failures
 * - Probes recovery after a cooldown period
 * - Alerts the user on state changes
 *
 * Hook points used:
 *   - gateway_start: initialize monitoring
 *   - agent_end (trigger=heartbeat): detect failures from completed runs
 *   - before_agent_start (trigger=heartbeat): block runs when circuit is open
 *
 * Listener used:
 *   - onHeartbeatEvent: detect failures from heartbeat status events
 */

// NOTE: These imports resolve at runtime inside the OpenClaw gateway process.
// During development/testing, they are mocked. The plugin SDK re-exports these
// from the gateway's own module graph, so no separate npm install is needed.
//
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-nocheck — Plugin SDK types are provided by the host gateway at runtime

import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { onHeartbeatEvent } from "openclaw/plugin-sdk/infra-runtime";

import {
  CircuitBreakerRegistry,
  DEFAULT_CONFIG,
  type CircuitBreakerConfig,
  type StateChangeEvent,
} from "./circuit-state.js";
import {
  evaluateHeartbeatEvent,
  evaluateAgentEnd,
} from "./failure-detector.js";

/**
 * Resolve plugin config from the manifest schema, falling back to defaults.
 */
function resolveConfig(raw: Record<string, unknown> = {}): CircuitBreakerConfig {
  return {
    failureThreshold:
      typeof raw["failureThreshold"] === "number"
        ? raw["failureThreshold"]
        : DEFAULT_CONFIG.failureThreshold,
    recoveryTimeoutMs:
      typeof raw["recoveryTimeoutMs"] === "number"
        ? raw["recoveryTimeoutMs"]
        : DEFAULT_CONFIG.recoveryTimeoutMs,
    successThreshold:
      typeof raw["successThreshold"] === "number"
        ? raw["successThreshold"]
        : DEFAULT_CONFIG.successThreshold,
    maxHeartbeatDurationMs:
      typeof raw["maxHeartbeatDurationMs"] === "number"
        ? raw["maxHeartbeatDurationMs"]
        : DEFAULT_CONFIG.maxHeartbeatDurationMs,
    maxHeartbeatCostUsd:
      typeof raw["maxHeartbeatCostUsd"] === "number"
        ? raw["maxHeartbeatCostUsd"]
        : DEFAULT_CONFIG.maxHeartbeatCostUsd,
  };
}

function resolveExcludedAgents(raw: Record<string, unknown> = {}): Set<string> {
  const exclude = raw["excludeAgents"];
  if (Array.isArray(exclude)) {
    return new Set(exclude.filter((id): id is string => typeof id === "string"));
  }
  return new Set();
}

export default definePluginEntry({
  id: "circuit-breaker",
  name: "Circuit Breaker",
  description:
    "Monitors agent heartbeats and applies circuit breaker pattern — auto-disables unhealthy agents and recovers them after a cooldown.",

  register(api) {
    const pluginConfig = resolveConfig(api.config ?? {});
    const excludedAgents = resolveExcludedAgents(api.config ?? {});
    const registry = new CircuitBreakerRegistry(pluginConfig);
    const shouldAlert = (api.config as Record<string, unknown>)?.["alertOnStateChange"] !== false;

    // ------------------------------------------------------------------
    // State change alerts
    // ------------------------------------------------------------------
    if (shouldAlert) {
      registry.onStateChange((event: StateChangeEvent) => {
        const emoji =
          event.newState === "open"
            ? "🔴"
            : event.newState === "half_open"
              ? "🟡"
              : "🟢";

        const message = `${emoji} Circuit breaker [${event.agentId}]: ${event.previousState} → ${event.newState} — ${event.reason}`;

        // Use system event to notify the main session
        try {
          api.log?.("info", message);
        } catch {
          // Logging should never crash the plugin
        }
      });
    }

    // ------------------------------------------------------------------
    // onHeartbeatEvent listener — fires for every heartbeat status
    // ------------------------------------------------------------------
    onHeartbeatEvent((evt: Record<string, unknown>) => {
      // Heartbeat events include accountId which maps to the agent's
      // telegram account. We need agentId, which we can derive from
      // the event metadata or the session key.
      const agentId = resolveAgentIdFromEvent(evt);
      if (!agentId || excludedAgents.has(agentId)) return;

      const outcome = evaluateHeartbeatEvent(
        {
          status: evt["status"] as string | undefined,
          reason: evt["reason"] as string | undefined,
          durationMs: evt["durationMs"] as number | undefined,
          preview: evt["preview"] as string | undefined,
        },
        pluginConfig,
      );

      if (outcome.isFailure) {
        registry.recordFailure(agentId, outcome.reason);
      } else {
        registry.recordSuccess(agentId);
      }
    });

    // ------------------------------------------------------------------
    // agent_end hook — fires after every agent run completes
    // ------------------------------------------------------------------
    api.registerHook(["agent_end"], async (event, ctx) => {
      const agentId = ctx?.agentId as string | undefined;
      const trigger = ctx?.trigger as string | undefined;

      if (!agentId || trigger !== "heartbeat" || excludedAgents.has(agentId)) return;

      const outcome = evaluateAgentEnd(
        {
          success: (event as Record<string, unknown>)["success"] as boolean,
          error: (event as Record<string, unknown>)["error"] as string | undefined,
          durationMs: (event as Record<string, unknown>)["durationMs"] as number | undefined,
        },
        { agentId, trigger, sessionKey: ctx?.sessionKey as string | undefined },
        pluginConfig,
      );

      if (outcome?.isFailure) {
        registry.recordFailure(agentId, outcome.reason);
      } else if (outcome && !outcome.isFailure) {
        registry.recordSuccess(agentId);
      }
    });

    // ------------------------------------------------------------------
    // before_agent_start hook — block heartbeats when circuit is open
    // ------------------------------------------------------------------
    api.registerHook(["before_agent_start"], async (_event, ctx) => {
      const agentId = ctx?.agentId as string | undefined;
      const trigger = ctx?.trigger as string | undefined;

      if (!agentId || trigger !== "heartbeat") return {};

      if (excludedAgents.has(agentId)) return {};

      const shouldBlock = registry.shouldBlock(agentId);

      if (shouldBlock) {
        api.log?.("warn", `Circuit breaker blocking heartbeat for ${agentId} (circuit is open)`);
        return { block: true };
      }

      return {};
    });

    // ------------------------------------------------------------------
    // Gateway method for status inspection
    // ------------------------------------------------------------------
    api.registerGatewayMethod?.(
      "circuit-breaker.status",
      async () => {
        const snapshots = registry.getAllSnapshots();
        const result: Record<string, unknown> = {};
        for (const [agentId, snapshot] of snapshots) {
          result[agentId] = snapshot;
        }
        return { ok: true, agents: result };
      },
    );

    // ------------------------------------------------------------------
    // Gateway method for manual force-close
    // ------------------------------------------------------------------
    api.registerGatewayMethod?.(
      "circuit-breaker.reset",
      async (params: Record<string, unknown>) => {
        const agentId = params["agentId"];
        if (typeof agentId !== "string") {
          return { ok: false, error: "agentId is required" };
        }
        registry.forceClose(agentId);
        return { ok: true, agentId, state: "closed" };
      },
    );
  },
});

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

/**
 * Attempt to extract an agentId from a heartbeat event.
 *
 * Heartbeat events may include `agentId` directly, or we can derive it
 * from the `accountId` field (which matches the agent's telegram account
 * name in our configuration).
 */
function resolveAgentIdFromEvent(evt: Record<string, unknown>): string | undefined {
  // Direct agentId field (preferred)
  if (typeof evt["agentId"] === "string" && evt["agentId"]) {
    return evt["agentId"];
  }

  // Fallback: accountId often maps 1:1 with agentId in our setup
  if (typeof evt["accountId"] === "string" && evt["accountId"]) {
    return evt["accountId"];
  }

  return undefined;
}
