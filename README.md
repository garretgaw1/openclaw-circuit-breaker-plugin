# openclaw-circuit-breaker

A circuit breaker plugin for [OpenClaw](https://github.com/openclaw/openclaw) agent heartbeats.

Detects unhealthy agents — failed heartbeats, cost blowouts, timeouts — and automatically disables them. After a cooldown period, the circuit breaker probes recovery and re-enables healthy agents.

## The Problem

When running multiple agents with periodic heartbeats, things go wrong:

- A model gets lazy and stops doing useful work (but doesn't "fail")
- A heartbeat burns $40+ on a single run due to context explosion
- An agent times out repeatedly, wasting API calls
- A broken model fires 1,440 heartbeats/day at 60s intervals with no value

Without intervention, these failures compound silently.

## How It Works

The plugin implements the [circuit breaker pattern](https://martinfowler.com/bliki/CircuitBreaker.html) at the agent heartbeat level:

```
CLOSED (normal)
  │
  │ N consecutive failures
  ▼
OPEN (heartbeats blocked)
  │
  │ recovery timeout elapsed
  ▼
HALF_OPEN (probe: one heartbeat allowed)
  │
  ├─ success → CLOSED
  └─ failure → OPEN
```

### Hook Points

| Hook | Purpose |
|------|---------|
| `onHeartbeatEvent` | Classify each heartbeat outcome (success/failure/skip) |
| `agent_end` | Detect failures from completed heartbeat runs |
| `before_agent_start` | Block heartbeats when circuit is open |

### Failure Detection

A heartbeat is classified as a **failure** when:

- The heartbeat status is `failed`
- Duration exceeds `maxHeartbeatDurationMs` (default: 2 minutes)
- The agent run reports `success: false`
- Estimated cost exceeds `maxHeartbeatCostUsd` (default: $0.50)

## Installation

```bash
openclaw plugins install @garretgaw1/openclaw-circuit-breaker
```

Or install from the repo:

```bash
cd openclaw-circuit-breaker
npm install
npm run build
openclaw plugins install ./
```

## Configuration

Add to your `openclaw.json`:

```json
{
  "plugins": {
    "entries": {
      "circuit-breaker": {
        "enabled": true,
        "config": {
          "failureThreshold": 3,
          "recoveryTimeoutMs": 1800000,
          "successThreshold": 1,
          "maxHeartbeatDurationMs": 120000,
          "maxHeartbeatCostUsd": 0.50,
          "alertOnStateChange": true,
          "excludeAgents": []
        }
      }
    }
  }
}
```

### Config Options

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `failureThreshold` | number | `3` | Consecutive failures before opening the circuit |
| `recoveryTimeoutMs` | number | `1800000` | Cooldown before attempting recovery (30 min) |
| `successThreshold` | number | `1` | Successes needed in half-open to close circuit |
| `maxHeartbeatDurationMs` | number | `120000` | Max acceptable heartbeat duration (2 min) |
| `maxHeartbeatCostUsd` | number | `0.50` | Max acceptable cost per heartbeat |
| `alertOnStateChange` | boolean | `true` | Log state change alerts |
| `excludeAgents` | string[] | `[]` | Agent IDs to exclude from monitoring |

## Gateway Methods

The plugin registers two RPC methods for inspection and manual control:

### `circuit-breaker.status`

Returns current circuit state for all monitored agents.

### `circuit-breaker.reset`

Force-close a circuit for a specific agent:

```json
{ "agentId": "pluto" }
```

## Development

```bash
npm install
npm test           # run tests
npm run test:watch # watch mode
npm run build      # compile TypeScript
```

## License

MIT
