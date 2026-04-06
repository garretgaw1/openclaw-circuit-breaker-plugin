import { describe, test, expect, beforeEach, vi } from "vitest";
import {
  CircuitBreakerRegistry,
  DEFAULT_CONFIG,
  type StateChangeEvent,
} from "../circuit-state.js";

describe("CircuitBreakerRegistry", () => {
  let registry: CircuitBreakerRegistry;
  const NOW = 1_700_000_000_000;

  beforeEach(() => {
    registry = new CircuitBreakerRegistry();
  });

  describe("initial state", () => {
    test("unknown agent returns closed state", () => {
      expect(registry.getState("unknown-agent")).toBe("closed");
    });

    test("unknown agent snapshot is null", () => {
      expect(registry.getSnapshot("unknown-agent")).toBeNull();
    });

    test("shouldBlock returns false for unknown agent", () => {
      expect(registry.shouldBlock("unknown-agent", NOW)).toBe(false);
    });
  });

  describe("CLOSED → OPEN transition", () => {
    test("opens circuit after failureThreshold consecutive failures", () => {
      for (let i = 0; i < DEFAULT_CONFIG.failureThreshold; i++) {
        registry.recordFailure("agent-a", "test failure", NOW + i);
      }

      expect(registry.getState("agent-a")).toBe("open");
    });

    test("does not open circuit before reaching threshold", () => {
      for (let i = 0; i < DEFAULT_CONFIG.failureThreshold - 1; i++) {
        registry.recordFailure("agent-a", "test failure", NOW + i);
      }

      expect(registry.getState("agent-a")).toBe("closed");
    });

    test("success resets failure count", () => {
      registry.recordFailure("agent-a", "fail 1", NOW);
      registry.recordFailure("agent-a", "fail 2", NOW + 1);
      registry.recordSuccess("agent-a", NOW + 2);
      registry.recordFailure("agent-a", "fail 3", NOW + 3);

      expect(registry.getState("agent-a")).toBe("closed");

      const snapshot = registry.getSnapshot("agent-a");
      expect(snapshot?.consecutiveFailures).toBe(1);
    });
  });

  describe("OPEN state", () => {
    test("shouldBlock returns true when circuit is open", () => {
      for (let i = 0; i < DEFAULT_CONFIG.failureThreshold; i++) {
        registry.recordFailure("agent-a", "fail", NOW + i);
      }

      expect(registry.shouldBlock("agent-a", NOW + 100)).toBe(true);
    });

    test("records openedAt timestamp", () => {
      const failTime = NOW + 999;
      for (let i = 0; i < DEFAULT_CONFIG.failureThreshold; i++) {
        registry.recordFailure("agent-a", "fail", i < DEFAULT_CONFIG.failureThreshold - 1 ? NOW + i : failTime);
      }

      expect(registry.getSnapshot("agent-a")?.openedAt).toBe(failTime);
    });
  });

  describe("OPEN → HALF_OPEN transition", () => {
    test("transitions to half_open after recovery timeout", () => {
      for (let i = 0; i < DEFAULT_CONFIG.failureThreshold; i++) {
        registry.recordFailure("agent-a", "fail", NOW + i);
      }

      const afterTimeout = NOW + DEFAULT_CONFIG.failureThreshold + DEFAULT_CONFIG.recoveryTimeoutMs + 1;

      // shouldBlock triggers the transition check
      const blocked = registry.shouldBlock("agent-a", afterTimeout);

      expect(blocked).toBe(false); // Probe is allowed through
      expect(registry.getState("agent-a")).toBe("half_open");
    });

    test("remains open before recovery timeout", () => {
      for (let i = 0; i < DEFAULT_CONFIG.failureThreshold; i++) {
        registry.recordFailure("agent-a", "fail", NOW + i);
      }

      const beforeTimeout = NOW + DEFAULT_CONFIG.failureThreshold + DEFAULT_CONFIG.recoveryTimeoutMs - 1000;
      const blocked = registry.shouldBlock("agent-a", beforeTimeout);

      expect(blocked).toBe(true);
      expect(registry.getState("agent-a")).toBe("open");
    });
  });

  describe("HALF_OPEN → CLOSED transition", () => {
    test("closes circuit after successThreshold successes", () => {
      // Open the circuit
      for (let i = 0; i < DEFAULT_CONFIG.failureThreshold; i++) {
        registry.recordFailure("agent-a", "fail", NOW + i);
      }

      // Trigger half_open
      const probeTime = NOW + DEFAULT_CONFIG.failureThreshold + DEFAULT_CONFIG.recoveryTimeoutMs + 1;
      registry.shouldBlock("agent-a", probeTime);
      expect(registry.getState("agent-a")).toBe("half_open");

      // Record success(es)
      for (let i = 0; i < DEFAULT_CONFIG.successThreshold; i++) {
        registry.recordSuccess("agent-a", probeTime + i + 1);
      }

      expect(registry.getState("agent-a")).toBe("closed");
      expect(registry.getSnapshot("agent-a")?.consecutiveFailures).toBe(0);
      expect(registry.getSnapshot("agent-a")?.openedAt).toBeNull();
    });
  });

  describe("HALF_OPEN → OPEN transition", () => {
    test("reopens circuit on failure during half_open", () => {
      // Open the circuit
      for (let i = 0; i < DEFAULT_CONFIG.failureThreshold; i++) {
        registry.recordFailure("agent-a", "fail", NOW + i);
      }

      // Trigger half_open
      const probeTime = NOW + DEFAULT_CONFIG.failureThreshold + DEFAULT_CONFIG.recoveryTimeoutMs + 1;
      registry.shouldBlock("agent-a", probeTime);
      expect(registry.getState("agent-a")).toBe("half_open");

      // Fail the probe
      registry.recordFailure("agent-a", "probe failed", probeTime + 1);

      expect(registry.getState("agent-a")).toBe("open");
    });
  });

  describe("state change listeners", () => {
    test("fires listener on CLOSED → OPEN", () => {
      const events: StateChangeEvent[] = [];
      registry.onStateChange((e) => events.push(e));

      for (let i = 0; i < DEFAULT_CONFIG.failureThreshold; i++) {
        registry.recordFailure("agent-a", "fail", NOW + i);
      }

      expect(events).toHaveLength(1);
      expect(events[0]?.previousState).toBe("closed");
      expect(events[0]?.newState).toBe("open");
      expect(events[0]?.agentId).toBe("agent-a");
    });

    test("fires listener on HALF_OPEN → CLOSED", () => {
      const events: StateChangeEvent[] = [];

      // Open
      for (let i = 0; i < DEFAULT_CONFIG.failureThreshold; i++) {
        registry.recordFailure("agent-a", "fail", NOW + i);
      }

      registry.onStateChange((e) => events.push(e));

      // Half-open
      const probeTime = NOW + DEFAULT_CONFIG.failureThreshold + DEFAULT_CONFIG.recoveryTimeoutMs + 1;
      registry.shouldBlock("agent-a", probeTime);

      // Succeed
      registry.recordSuccess("agent-a", probeTime + 1);

      // Should have: half_open event + closed event
      expect(events.length).toBeGreaterThanOrEqual(2);
      const closeEvent = events.find((e) => e.newState === "closed");
      expect(closeEvent).toBeDefined();
      expect(closeEvent?.previousState).toBe("half_open");
    });

    test("unsubscribe stops notifications", () => {
      const events: StateChangeEvent[] = [];
      const unsub = registry.onStateChange((e) => events.push(e));
      unsub();

      for (let i = 0; i < DEFAULT_CONFIG.failureThreshold; i++) {
        registry.recordFailure("agent-a", "fail", NOW + i);
      }

      expect(events).toHaveLength(0);
    });

    test("listener errors do not crash the state machine", () => {
      registry.onStateChange(() => {
        throw new Error("listener boom");
      });

      // Should not throw
      for (let i = 0; i < DEFAULT_CONFIG.failureThreshold; i++) {
        registry.recordFailure("agent-a", "fail", NOW + i);
      }

      expect(registry.getState("agent-a")).toBe("open");
    });
  });

  describe("manual overrides", () => {
    test("forceClose resets an open circuit", () => {
      for (let i = 0; i < DEFAULT_CONFIG.failureThreshold; i++) {
        registry.recordFailure("agent-a", "fail", NOW + i);
      }
      expect(registry.getState("agent-a")).toBe("open");

      registry.forceClose("agent-a", NOW + 100);
      expect(registry.getState("agent-a")).toBe("closed");
      expect(registry.getSnapshot("agent-a")?.consecutiveFailures).toBe(0);
    });

    test("forceOpen opens a closed circuit", () => {
      registry.recordSuccess("agent-a", NOW);
      registry.forceOpen("agent-a", "testing", NOW + 1);
      expect(registry.getState("agent-a")).toBe("open");
    });

    test("forceClose on unknown agent is a no-op", () => {
      registry.forceClose("ghost", NOW);
      expect(registry.getSnapshot("ghost")).toBeNull();
    });
  });

  describe("original interval tracking", () => {
    test("stores and retrieves original interval", () => {
      registry.setOriginalInterval("agent-a", "1870s");
      expect(registry.getOriginalInterval("agent-a")).toBe("1870s");
    });

    test("does not overwrite existing original interval", () => {
      registry.setOriginalInterval("agent-a", "1870s");
      registry.setOriginalInterval("agent-a", "60s");
      expect(registry.getOriginalInterval("agent-a")).toBe("1870s");
    });

    test("returns null for unknown agent", () => {
      expect(registry.getOriginalInterval("ghost")).toBeNull();
    });
  });

  describe("custom config", () => {
    test("respects custom failure threshold", () => {
      const custom = new CircuitBreakerRegistry({ failureThreshold: 5 });

      for (let i = 0; i < 4; i++) {
        custom.recordFailure("agent-a", "fail", NOW + i);
      }
      expect(custom.getState("agent-a")).toBe("closed");

      custom.recordFailure("agent-a", "fail 5", NOW + 4);
      expect(custom.getState("agent-a")).toBe("open");
    });

    test("respects custom recovery timeout", () => {
      const custom = new CircuitBreakerRegistry({
        recoveryTimeoutMs: 5000,
      });

      for (let i = 0; i < DEFAULT_CONFIG.failureThreshold; i++) {
        custom.recordFailure("agent-a", "fail", NOW + i);
      }

      // Before custom timeout
      expect(custom.shouldBlock("agent-a", NOW + 4000)).toBe(true);

      // After custom timeout
      expect(custom.shouldBlock("agent-a", NOW + 6000)).toBe(false);
      expect(custom.getState("agent-a")).toBe("half_open");
    });
  });

  describe("failure reasons", () => {
    test("tracks recent failure reasons", () => {
      registry.recordFailure("agent-a", "timeout", NOW);
      registry.recordFailure("agent-a", "cost blowout", NOW + 1);

      const snapshot = registry.getSnapshot("agent-a");
      expect(snapshot?.failureReasons).toEqual(["timeout", "cost blowout"]);
    });

    test("caps failure reasons at 10", () => {
      for (let i = 0; i < 15; i++) {
        registry.recordFailure("agent-a", `reason ${i}`, NOW + i);
      }

      const snapshot = registry.getSnapshot("agent-a");
      expect(snapshot?.failureReasons).toHaveLength(10);
      expect(snapshot?.failureReasons[0]).toBe("reason 5");
    });

    test("clears failure reasons on success in closed state", () => {
      registry.recordFailure("agent-a", "bad", NOW);
      registry.recordSuccess("agent-a", NOW + 1);

      expect(registry.getSnapshot("agent-a")?.failureReasons).toEqual([]);
    });
  });

  describe("getAllSnapshots", () => {
    test("returns snapshots for all tracked agents", () => {
      registry.recordSuccess("agent-a", NOW);
      registry.recordFailure("agent-b", "fail", NOW);

      const all = registry.getAllSnapshots();
      expect(all.size).toBe(2);
      expect(all.has("agent-a")).toBe(true);
      expect(all.has("agent-b")).toBe(true);
    });
  });
});
