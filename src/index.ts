/**
 * OpenClaw Circuit Breaker Plugin
 *
 * Monitors agent heartbeats and applies the circuit breaker pattern:
 * - Tracks consecutive heartbeat failures per agent
 * - Opens the circuit (blocks heartbeats) after N failures
 * - Probes recovery after a cooldown period
 *
 * Hook points used:
 *   - agent_end (trigger=heartbeat): detect failures from completed runs
 *   - before_agent_reply (trigger=heartbeat): short-circuit with HEARTBEAT_OK when open
 *
 * Listener used:
 *   - onHeartbeatEvent: detect failures from heartbeat status events
 */

import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { onHeartbeatEvent, enqueueSystemEvent } from "openclaw/plugin-sdk/infra-runtime";
// Hook event/context types inlined from the plugin SDK.
// The SDK exposes these via api.on() generics but doesn't re-export
// them from a public module path.

interface AgentEndEvent {
  readonly messages: unknown[];
  readonly success: boolean;
  readonly error?: string;
  readonly durationMs?: number;
}

interface AgentContext {
  readonly runId?: string;
  readonly agentId?: string;
  readonly sessionKey?: string;
  readonly trigger?: string;
  readonly channelId?: string;
}

import {
  CircuitBreakerRegistry,
  DEFAULT_CONFIG,
  type CircuitBreakerConfig,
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
    const alertSessionKey =
      typeof (api.config as Record<string, unknown> | undefined)?.["alertSessionKey"] === "string"
        ? (api.config as Record<string, unknown>)["alertSessionKey"] as string
        : "agent:main:main";

    // ------------------------------------------------------------------
    // State change alerts → enqueue system event on main agent session
    // ------------------------------------------------------------------
    registry.onStateChange((event) => {
      // Only alert on transitions TO open or closed (not half_open probes)
      if (event.newState !== "open" && event.newState !== "closed") return;

      const emoji = event.newState === "open" ? "🔴" : "🟢";
      const action = event.newState === "open"
        ? "opened — heartbeats will be blocked until recovery"
        : "closed — agent recovered, heartbeats resumed";

      const text = `${emoji} Circuit breaker alert: [${event.agentId}] circuit ${action}. Reason: ${event.reason}`;

      enqueueSystemEvent(text, {
        sessionKey: alertSessionKey,
        contextKey: `circuit-breaker:${event.agentId}`,
      });
    });

    // ------------------------------------------------------------------
    // onHeartbeatEvent listener — fires for every heartbeat status
    // ------------------------------------------------------------------
    onHeartbeatEvent((evt: Record<string, unknown>) => {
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
    api.on("agent_end", (event: AgentEndEvent, ctx: AgentContext) => {
      const agentId = ctx.agentId;
      const trigger = ctx.trigger;

      if (!agentId || trigger !== "heartbeat" || excludedAgents.has(agentId)) return;

      const outcome = evaluateAgentEnd(
        {
          success: event.success,
          error: event.error,
          durationMs: event.durationMs,
        },
        { agentId, trigger, sessionKey: ctx.sessionKey },
        pluginConfig,
      );

      if (outcome?.isFailure) {
        registry.recordFailure(agentId, outcome.reason);
      } else if (outcome && !outcome.isFailure) {
        registry.recordSuccess(agentId);
      }
    });

    // ------------------------------------------------------------------
    // before_agent_reply hook — short-circuit heartbeats when circuit is open
    //
    // When the circuit is open for an agent, we intercept the heartbeat
    // before it reaches the LLM and return a synthetic HEARTBEAT_OK.
    // This prevents token spend on a known-broken agent.
    // ------------------------------------------------------------------
    api.on("before_agent_reply", (_event, ctx: AgentContext) => {
      const agentId = ctx.agentId;
      const trigger = ctx.trigger;

      if (!agentId || trigger !== "heartbeat") return;
      if (excludedAgents.has(agentId)) return;

      if (registry.shouldBlock(agentId)) {
        return {
          handled: true,
          reply: { text: "HEARTBEAT_OK" },
          reason: `Circuit breaker: circuit is open for ${agentId}`,
        };
      }
    });

    // ------------------------------------------------------------------
    // Gateway RPC: status inspection
    // ------------------------------------------------------------------
    api.registerGatewayMethod(
      "circuit-breaker.status",
      ({ respond }) => {
        const snapshots = registry.getAllSnapshots();
        const result: Record<string, unknown> = {};
        for (const [agentId, snapshot] of snapshots) {
          result[agentId] = snapshot;
        }
        respond(true, { agents: result });
      },
    );

    // ------------------------------------------------------------------
    // Gateway RPC: manual force-close
    // ------------------------------------------------------------------
    api.registerGatewayMethod(
      "circuit-breaker.reset",
      ({ params, respond }) => {
        const agentId = params["agentId"];
        if (typeof agentId !== "string") {
          respond(false, undefined, { code: "INVALID_PARAMS", message: "agentId is required" });
          return;
        }
        registry.forceClose(agentId);
        respond(true, { agentId, state: "closed" });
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
 * from the `accountId` field (which maps to the agent's telegram account).
 */
function resolveAgentIdFromEvent(evt: Record<string, unknown>): string | undefined {
  if (typeof evt["agentId"] === "string" && evt["agentId"]) {
    return evt["agentId"];
  }

  if (typeof evt["accountId"] === "string" && evt["accountId"]) {
    return evt["accountId"];
  }

  return undefined;
}
