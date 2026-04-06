import { describe, test, expect } from "vitest";
import {
  evaluateHeartbeatEvent,
  evaluateAgentEnd,
  evaluateCost,
} from "../failure-detector.js";
import { DEFAULT_CONFIG } from "../circuit-state.js";

describe("evaluateHeartbeatEvent", () => {
  test("failed status is a failure", () => {
    const result = evaluateHeartbeatEvent(
      { status: "failed", reason: "model error" },
      DEFAULT_CONFIG,
    );

    expect(result.isFailure).toBe(true);
    expect(result.reason).toContain("model error");
  });

  test("failed status with no reason still reports failure", () => {
    const result = evaluateHeartbeatEvent(
      { status: "failed" },
      DEFAULT_CONFIG,
    );

    expect(result.isFailure).toBe(true);
    expect(result.reason).toContain("unknown error");
  });

  test("ok-empty is a success", () => {
    const result = evaluateHeartbeatEvent(
      { status: "ok-empty" },
      DEFAULT_CONFIG,
    );

    expect(result.isFailure).toBe(false);
  });

  test("ok-token is a success", () => {
    const result = evaluateHeartbeatEvent(
      { status: "ok-token" },
      DEFAULT_CONFIG,
    );

    expect(result.isFailure).toBe(false);
  });

  test("sent is a success", () => {
    const result = evaluateHeartbeatEvent(
      { status: "sent" },
      DEFAULT_CONFIG,
    );

    expect(result.isFailure).toBe(false);
  });

  test("skipped is not a failure", () => {
    const result = evaluateHeartbeatEvent(
      { status: "skipped", reason: "requests-in-flight" },
      DEFAULT_CONFIG,
    );

    expect(result.isFailure).toBe(false);
    expect(result.reason).toContain("requests-in-flight");
  });

  test("duration exceeding limit is a failure", () => {
    const result = evaluateHeartbeatEvent(
      { status: "ok-token", durationMs: 150_000 },
      DEFAULT_CONFIG,
    );

    expect(result.isFailure).toBe(true);
    expect(result.reason).toContain("150s");
    expect(result.reason).toContain("limit");
  });

  test("duration within limit is a success", () => {
    const result = evaluateHeartbeatEvent(
      { status: "ok-token", durationMs: 5000 },
      DEFAULT_CONFIG,
    );

    expect(result.isFailure).toBe(false);
  });

  test("unknown status is treated as non-failure", () => {
    const result = evaluateHeartbeatEvent(
      { status: "some-new-status" },
      DEFAULT_CONFIG,
    );

    expect(result.isFailure).toBe(false);
  });

  test("missing status is treated as non-failure", () => {
    const result = evaluateHeartbeatEvent({}, DEFAULT_CONFIG);

    expect(result.isFailure).toBe(false);
  });
});

describe("evaluateAgentEnd", () => {
  test("returns null for non-heartbeat triggers", () => {
    const result = evaluateAgentEnd(
      { success: false, error: "boom" },
      { agentId: "a", trigger: "user" },
      DEFAULT_CONFIG,
    );

    expect(result).toBeNull();
  });

  test("failed heartbeat run is a failure", () => {
    const result = evaluateAgentEnd(
      { success: false, error: "model timeout" },
      { agentId: "a", trigger: "heartbeat" },
      DEFAULT_CONFIG,
    );

    expect(result?.isFailure).toBe(true);
    expect(result?.reason).toContain("model timeout");
  });

  test("successful heartbeat run is not a failure", () => {
    const result = evaluateAgentEnd(
      { success: true, durationMs: 5000 },
      { agentId: "a", trigger: "heartbeat" },
      DEFAULT_CONFIG,
    );

    expect(result?.isFailure).toBe(false);
  });

  test("slow heartbeat run is a failure", () => {
    const result = evaluateAgentEnd(
      { success: true, durationMs: 200_000 },
      { agentId: "a", trigger: "heartbeat" },
      DEFAULT_CONFIG,
    );

    expect(result?.isFailure).toBe(true);
    expect(result?.reason).toContain("200s");
  });

  test("failed run with no error message still reports failure", () => {
    const result = evaluateAgentEnd(
      { success: false },
      { agentId: "a", trigger: "heartbeat" },
      DEFAULT_CONFIG,
    );

    expect(result?.isFailure).toBe(true);
    expect(result?.reason).toContain("unknown error");
  });
});

describe("evaluateCost", () => {
  test("returns null when no usage data", () => {
    expect(evaluateCost(undefined, DEFAULT_CONFIG)).toBeNull();
  });

  test("normal usage is not a failure", () => {
    const result = evaluateCost(
      { input: 5000, output: 500 },
      DEFAULT_CONFIG,
    );

    expect(result).toBeNull();
  });

  test("high token usage triggers cost failure", () => {
    const result = evaluateCost(
      { input: 500_000, output: 100_000 },
      DEFAULT_CONFIG,
    );

    expect(result?.isFailure).toBe(true);
    expect(result?.reason).toContain("Estimated cost");
    expect(result?.reason).toContain("exceeds limit");
  });

  test("respects custom cost threshold", () => {
    const config = { ...DEFAULT_CONFIG, maxHeartbeatCostUsd: 0.01 };
    const result = evaluateCost(
      { input: 50_000, output: 5_000 },
      config,
    );

    expect(result?.isFailure).toBe(true);
  });

  test("zero tokens is not a failure", () => {
    const result = evaluateCost(
      { input: 0, output: 0 },
      DEFAULT_CONFIG,
    );

    expect(result).toBeNull();
  });
});
