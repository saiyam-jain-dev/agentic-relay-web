# SDLC design for agentic-relay-web

## Problem scope and specification target

This project implements an open agentic website and browser runtime conforming to the Worldwide Agentic Web MVP Profile 0.3 (`cognizant-ai-labs/agentic-web`). Under that specification, an agent site publishes static, data-only JSON artifacts over CORS-enabled HTTP(S): an `agent-manifest.json` index, one or more resolved Neuro SAN network definitions (`.network.json`), and an optional `links.json` peer-binding map. A visitor's browser loads and executes the multi-agent graph locally without a server-side agent runtime or site-funded LLM credentials.

I chose to build a browser-native task relay and incident triage network (`relay_dispatch`) paired with a second callable peer network (`compliance_desk`). Together they exercise local specialist delegation, cross-network peer loading, `sly_data` private-context isolation, site action confirmations, and optional Bring Your Own Key (BYOK) inference.

## Hard engineering problems

### 1. Browser-side coordination without central bottlenecks

In a server-hosted multi-agent system, a central orchestrator holds global state and mediates every worker call. Moving execution into a single browser tab removes server state, which creates two tensions:
- Multiple branches of a delegated plan need to run and pass intermediate results without mutating shared agent state inconsistently.
- When a caller network loads a peer network from another site or path, the peer must run inside the caller's runtime under the caller's router and budget, never with direct access to the caller's credentials or private memory.

The runtime handles this by treating each network invocation as an isolated execution frame. Every frame holds its own step counter, active call stack, and filtered `sly_data` map, while sharing only the tab's immutable execution limits and an append-only trace log.

### 2. Cycle detection versus legitimate agent reuse

MVP Profile 0.3 Section 3.1 states that repeated invocation of the same agent must not, by itself, be treated as a cycle. A naive `visitedAgents.has(agentName)` check breaks valid multi-branch workflows, such as two independent subtasks both asking `schema_auditor` to check different payloads, or a diamond DAG where `triage_analyst` and `remediation_planner` both query `site_action_runner`.

At the same time, unbounded recursion or mutually delegating peer networks (`networkA -> networkB -> networkA` with the same prompt) can exhaust browser memory or user API credits. The runtime separates active-path cycles from valid fan-out reuse by hashing the normalized task payload alongside the target node identity on the active recursion stack.

### 3. Capability discovery and schema conformance

A published `.network.json` uses the Neuro SAN data model, including `commondefs` string/value substitutions, a `tools` array mixing LLM agents, toolbox actions, MCP descriptors, link slots, and external URLs, and a `front_man` root inferred or checked against the graph. Invalid references, cyclic default configurations, missing `front_man` nodes, or unsafe `peer_policy` entries must fail closed before any LLM call or network fetch happens.

### 4. Deterministic fallback without an external LLM key

Judges and offline visitors often open a demo page without entering an OpenAI or OpenRouter API key. If the runtime refuses to run without a key, the project is untestable offline. Hardcoding a key violates the spec and leaks secrets.

To solve both problems, the runtime implements a dual-path inference adapter:
- When no BYOK key is present, a deterministic specialist planner routes tasks through the same DAG router, capability scorer, `sly_data` filter, consent gate, and site-action dispatcher as the live LLM path.
- When the visitor supplies an OpenAI-compatible router URL, model name, and API key in browser `localStorage`, the engine switches to live model calls while keeping the key out of manifests, URLs, traces, and peer network requests.

## Concrete algorithms

### 1. Capability-weighted DAG task router with trust and latency decay

When an agent delegates a subtask `q` across `k` candidate targets (internal agents, peer networks, or site actions), the router scores each candidate `c` with:

```text
match(q, c) = 0.60 * tokenJaccard(q, c.description + c.tags)
            + 0.25 * capabilityOverlap(q.requiredCaps, c.capabilities)
            + 0.15 * schemaCompatibility(q.inputKeys, c.inputSchema)

trustEffective(c) = baselineTrust + (c.trustScore - baselineTrust) * exp(-decayRate * idleSeconds)
latencyFactor(c)  = exp(-latencyDecay * (c.ewmaLatencyMs / 1000))

score(q, c) = (0.70 * match(q, c) + 0.30 * trustEffective(c)) * latencyFactor(c) - cyclePenalty(c)
```

Score properties:
- `tokenJaccard` and `capabilityOverlap` keep routing grounded in declared descriptions and schemas from the `.network.json` definition.
- `trustScore` updates with an exponential moving average (`alpha = 0.35`): `+1.0` on verified completion, `0.2` on partial/fallback, and `0.0` on validation or transport failure. Over idle periods, `trustEffective` relaxes toward `baselineTrust = 0.75` so temporary failures do not permanently blacklist a peer.
- `latencyFactor` penalizes slow peers smoothly using `ewmaLatencyMs` (`alpha = 0.30`).
- Ties break deterministically by candidate declaration order in `tools`.

### 2. Active-stack cycle and hop-budget guard

Each invocation frame carries:
- `stackKeys`: a `Set` of active frames on the current call chain, formatted as `${origin}|${networkName}|${agentName}|${intentDigest}` where `intentDigest` is a normalized FNV-1a 32-bit hash of lowercase whitespace-collapsed request text.
- `depth`: current composition depth (`0` at `front_man`).
- `budget`: shared mutable counter `{ invocations, peerHops, startedAtMs, pausedMs }` constrained by `maxDepth`, `maxInvocations`, `maxPeerHops`, and `maxExecutionMs`.

Guard rules before every dispatch:
1. If `depth > budget.maxDepth`, abort the branch with `DEPTH_LIMIT_EXCEEDED`.
2. If `budget.invocations >= budget.maxInvocations`, abort with `INVOCATION_BUDGET_EXCEEDED`.
3. If the target is a cross-network peer and `budget.peerHops >= budget.maxPeerHops`, abort with `PEER_HOP_BUDGET_EXCEEDED`.
4. If `elapsedMs - budget.pausedMs > budget.maxExecutionMs`, abort with `TIMEOUT_EXCEEDED`. Note that `pausedMs` subtracts time spent waiting on user consent or irreversible action prompts.
5. If `stackKeys.has(frameKey)`, abort with `CYCLE_DETECTED`. If the same agent appears in a *completed* sibling branch or on the stack with a *different* `intentDigest` (within a per-agent re-entry cap of `MAX_SAME_AGENT_REENTRY = 3` per trace), allow execution.

### 3. Private context (`sly_data`) boundary filter

Before crossing any agent or peer-network boundary, `sly_data` passes through `filterSlyData(data, allowRule)`:
- Downstream calls only receive keys explicitly named in `agentSpec.allow.to_downstream.sly_data` (or `agentSpec.allow.sly_data` if `to_downstream` omits it).
- Upstream returns from a peer only merge keys explicitly named in the caller's `agentSpec.allow.from_downstream.sly_data`.
- Trace entries record `redactSlyData(data)` so keys are observable for debugging while values show `<redacted>`.
- Model prompts and BYOK headers never include `sly_data`.

## System architecture

```text
public/
  agent-manifest.json          Site manifest (MVP Profile 0.3)
  links.json                   Default peer-network bindings
  networks/
    relay_dispatch.network.json
    compliance_desk.network.json
  .well-known/
    nsdeploy.json
    nsdeploy-agent.json
    agent-card.json
  index.html, styles.css, app.js

src/
  runtime/
    validator.js               Manifest, network, and links schema validator
    router.js                  Capability-weighted DAG router + decay scoring
    guard.js                   Active-stack cycle detector + hop/time budgets
    privacy.js                 sly_data filtering and redaction
    actions.js                 Local site action registry (read/write/irreversible)
    trace.js                   Structured execution trace recorder
    llm.js                     BYOK OpenAI-compatible client + deterministic fallback
    engine.js                  Browser-compatible multi-agent execution engine
```

## Verification plan

I will verify every layer with automated Node tests (`node --test`) and a live HTTP server check before pushing:
1. Schema and manifest conformance tests (`tests/validator.test.js`): validate `agent-manifest.json`, `links.json`, `relay_dispatch.network.json`, and `compliance_desk.network.json`; verify rejection of missing `front_man`, dangling tool references, malformed `allow` rules, non-HTTPS external peer URLs, and invalid `peer_policy`.
2. Router and decay scoring tests (`tests/router.test.js`): verify capability matching, trust score EMA updates, time decay toward baseline, and latency penalty ordering.
3. Cycle guard and budget tests (`tests/guard.test.js`): verify true active cycles fail closed with `CYCLE_DETECTED`, diamond DAG reuse across sibling branches succeeds, distinct-intent re-entry works up to the cap, and depth/invocation/peer-hop/timeout budgets fail closed while excluding user consent pause time.
4. Privacy and runtime integration tests (`tests/engine.test.js`): verify end-to-end offline execution of multi-agent routing, cross-network delegation to `compliance_desk`, consent approval and denial handling, `irreversible` site action gating, `unknown_outcome` write handling without auto-retry, and `sly_data` boundary stripping.
5. HTTP server and CORS verification (`tests/server.test.js`): boot `server.mjs` on an ephemeral port and verify `GET /agent-manifest.json`, `GET /links.json`, `GET /networks/relay_dispatch.network.json`, `GET /`, and `Access-Control-Allow-Origin` headers.
