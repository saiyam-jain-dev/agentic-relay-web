# agentic-relay-web

I built `agentic-relay-web` as a browser-native multi-agent runtime and Open Agentic Web site targeting MVP Profile 0.3 (`cognizant-ai-labs/agentic-web`). It publishes static, CORS-enabled JSON agent manifests and Neuro SAN network definitions, validates them before execution, routes subtasks across specialist agents and peer networks in the browser, and runs completely offline without an API key while supporting visitor-supplied OpenAI-compatible credentials.

## What is inside

The site publishes two interoperable agent networks under `public/`:

- `relay_dispatch` (`relay_coordinator` front agent) handles incident triage, manifest schema inspection, reversible patch staging, and user-confirmed failover dispatch.
- `compliance_desk` (`compliance_lead` front agent) acts as an independent peer network for policy boundary checks and deployment blast-radius scoring, bound through `links.json`.

Both networks share a pure ES module runtime in `src/runtime/`:

- Schema and graph validation (`validator.js`) checks `agent-manifest.json`, `links.json`, `commondefs` substitutions, `front_man` reachability, `sly_data` allow rules, and HTTPS or loopback peer origins before any model call or fetch runs.
- Capability-weighted DAG routing (`router.js`) scores candidate agents and peer links from lexical overlap, capability tags, schema compatibility, an exponentially weighted trust score that relaxes back toward baseline over idle time, and an exponential latency penalty.
- Active-stack cycle and budget checks (`guard.js`) track `(origin, network, agent, normalizedIntentHash)` on the active recursion chain so infinite loops fail closed with `CYCLE_DETECTED`, while sibling diamond DAG branches hitting the same specialist with distinct sub-queries still succeed. It also enforces depth, invocation, peer-hop, and active elapsed-time limits while excluding time spent waiting on user consent prompts.
- Private context filtering (`privacy.js`) keeps `sly_data` deny-by-default across boundaries, forwards only keys listed in `allow` rules, strips private fields from model prompts, and redacts values in trace output.
- Dual-mode inference (`llm.js`) runs deterministic specialist routing and site actions offline by default, and switches to any visitor-configured OpenAI-compatible endpoint stored in browser `localStorage`.

## Quick start

Requires Node.js 20 or newer (tested on Node 26). No third-party npm packages are needed.

```sh
git clone https://github.com/saiyam-jain-dev/agentic-relay-web.git
cd agentic-relay-web
npm run validate
npm test
npm start
```

Open `http://127.0.0.1:4173/` in a browser.

From the console you can run the built-in triage, cross-network compliance peer handoff, diamond DAG reuse, and irreversible dispatch scenarios in offline deterministic mode, toggle the active-stack cycle check to watch the guard stop a repeating call chain, or open AI Model Settings to enter an OpenRouter or OpenAI-compatible key stored only in your browser.

To produce a standalone static bundle in `dist/`:

```sh
npm run build
```

## Project layout

```text
public/
  agent-manifest.json          Site index for published networks and peer policy
  links.json                   Default peer-network bindings
  networks/
    relay_dispatch.network.json
    compliance_desk.network.json
  .well-known/
    nsdeploy.json
    nsdeploy-agent.json
    agent-card.json
  index.html, styles.css, app.js
src/runtime/
  actions.js                   Local site action catalog (read/write/irreversible)
  engine.js                    Multi-agent execution loop and peer loader
  guard.js                     Cycle detector and finite execution budgets
  llm.js                       BYOK router client and deterministic fallback
  privacy.js                   sly_data filtering and trace redaction
  router.js                    Capability-weighted DAG scoring and decay
  trace.js                     Structured trace collector
  validator.js                 Manifest, links, and Neuro SAN schema checks
scripts/
  validate.mjs                 CLI conformance validator
  build.mjs                    Static dist/ builder
docs/
  SDLC_DESIGN.md               Architecture, hard problems, and routing math
tests/
  validator.test.js
  router.test.js
  guard.test.js
  engine.test.js
  server.test.js
```

## License

MIT. See [LICENSE](./LICENSE).
