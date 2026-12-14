# Agentic Relay Studio

[Open the incident desk](https://saiyam-jain-dev.github.io/agentic-relay-web/) · [Network manifest](./public/agent-manifest.json) · [Design notes](./docs/SDLC_DESIGN.md)

Checkout requests are taking 840 ms at the 95th percentile. Should the team shift traffic? Relay lets you investigate that question in a browser. The incidents are samples. Every change stays in the tab.

## Try it without a key

1. Select **Peer review** and run the request. Check the destination and approve the review. The desk scores INC-402 at 52 out of 100 using its severity, latency and staged traffic.
2. Choose **Stage a patch**. Review the 35% shift before accepting it. Repeat the review and compare the new score. These are illustrative scores for the drill.
3. Try **Dispatch**. Deny it once and check that there is no receipt. Approve it on a second run to see a local receipt.
4. Simulate a routing loop. The trace shows where the run stopped. Save the trace to see the agent calls, approvals and redacted private fields.

## Run it locally

Use Node.js 20 or later. The runtime has no package dependencies.

```sh
npm run validate
npm test
npm start
```

Open http://127.0.0.1:4173/. The local server serves the JSON files with CORS headers. `npm run build` copies the site and runtime to `dist/` for static hosting.

## Connect a peer

The browser loads [two network definitions](./public/networks/) and [one default link](./public/links.json). The dispatcher sends a review to the bundled desk only after you approve it. The [runtime](./src/runtime/engine.js) checks the active call chain, so two independent branches can reuse a specialist while a recursive call stops.

Model settings let you select an OpenAI-compatible service and a peer URL whose last path segment names the network. External reviews support read-only graphs of language agents. Each request loads the exact network from the approved origin. The caller's model processes the review. A peer that needs unsupported tools, code or redirects stops with an error.

The built-in examples use local rules. With a key, the selected service receives the request and findings and may charge for inference. Settings are saved in this browser's local storage. Use **Delete Stored Key** to remove the profile. Avoid sensitive incident data.

The [challenge-start specification](https://github.com/cognizant-ai-labs/agentic-web/blob/e4a8727d5c6807233b8976f28494bbdac7bc1c6e/docs/worldwide_agentic_web_mvp_spec.md) was version 0.2. This project also targets the [0.3 draft](https://github.com/cognizant-ai-labs/agentic-web/blob/main/docs/worldwide_agentic_web_mvp_spec.md). Local checks cover the bundled graphs and routes. They do not certify arbitrary third-party networks.

[MIT license](./LICENSE)
