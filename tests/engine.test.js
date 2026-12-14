import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { SiteActionRegistry } from "../src/runtime/actions.js";
import { AgenticRelayEngine } from "../src/runtime/engine.js";
import { GuardErrorCodes } from "../src/runtime/guard.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "..", "public");

async function loadTestEngine(overrides = {}) {
  const manifest = JSON.parse(await readFile(path.join(PUBLIC_DIR, "agent-manifest.json"), "utf8"));
  const links = JSON.parse(await readFile(path.join(PUBLIC_DIR, "links.json"), "utf8"));
  const relayNet = JSON.parse(
    await readFile(path.join(PUBLIC_DIR, "networks", "relay_dispatch.network.json"), "utf8")
  );
  const complianceNet = JSON.parse(
    await readFile(path.join(PUBLIC_DIR, "networks", "compliance_desk.network.json"), "utf8")
  );

  const actionRegistry = new SiteActionRegistry({ manifest, links });
  const engine = new AgenticRelayEngine({
    baseUrl: "http://127.0.0.1:4173/",
    manifest,
    links,
    networks: {
      relay_dispatch: relayNet,
      compliance_desk: complianceNet,
    },
    actionRegistry,
    ...overrides,
  });
  return { engine, actionRegistry };
}

test("AgenticRelayEngine executes offline diamond DAG triage, manifest audit, and patch staging", async () => {
  const { engine, actionRegistry } = await loadTestEngine({ onConfirmWrite: async () => true });
  const res = await engine.run({
    prompt: "Triage latency on INC-402, validate manifest schema, and stage a patch.",
    slyData: { audit_ticket_id: "AUD-1", internal_api_token: "top-secret" },
  });

  assert.equal(res.ok, true);
  assert.equal(res.mode, "deterministic_offline");
  assert.ok(res.answer.includes("INC-402"));
  assert.ok(res.answer.includes("Staged patch"));
  assert.equal(actionRegistry.state.incidents[0].status, "patch_staged");

  // site_action_runner was invoked by both triage_analyst and schema_auditor (diamond DAG reuse)
  const runnerEdges = res.trace.edges.filter((e) => e.to === "site_action_runner");
  assert.equal(runnerEdges.length, 2);

  // Trace redacts sly_data values
  const startEvent = res.trace.events.find((e) => e.type === "run_started");
  assert.equal(startEvent.slyData.internal_api_token, "<redacted>");
});

test("AgenticRelayEngine isolates sly_data across peer boundary and records consent", async () => {
  const consentRequests = [];
  const { engine } = await loadTestEngine({
    onConsent: async (req) => {
      consentRequests.push(req);
      return true;
    },
  });

  const res = await engine.run({
    prompt: "Run cross-network compliance check on INC-402",
    slyData: {
      audit_ticket_id: "AUD-99",
      internal_api_token: "must-never-cross-to-peer",
    },
  });

  assert.equal(res.ok, true);
  assert.equal(consentRequests.length, 1);
  assert.equal(consentRequests[0].networkName, "compliance_desk");
  assert.ok(res.answer.includes("Boundary check passed"));
  assert.equal(res.slyData.compliance_clearance, "CLR-INC-402-REVIEWED");
  assert.equal(res.slyData.internal_api_token, undefined);
});

test("AgenticRelayEngine fails closed when visitor denies peer consent", async () => {
  const { engine } = await loadTestEngine({
    onConsent: async () => false,
  });

  const res = await engine.run({
    prompt: "Run cross-network compliance check on INC-402",
  });

  assert.equal(res.ok, false);
  const peerEdge = res.trace.edges.find((e) => e.kind === "peer");
  assert.equal(peerEdge.status, "error");
  assert.ok(res.error.includes("Visitor denied contact"));
});

test("AgenticRelayEngine gates irreversible actions and handles unknown_outcome without retry", async () => {
  let confirmCalls = 0;
  const { engine, actionRegistry } = await loadTestEngine({
    onConfirmIrreversible: async () => {
      confirmCalls += 1;
      return true;
    },
  });

  const okRes = await engine.run({
    prompt: "Commit emergency failover dispatch for INC-402",
  });
  assert.equal(okRes.ok, true);
  assert.equal(confirmCalls, 1);
  assert.equal(actionRegistry.state.dispatches.length, 1);
  assert.equal(okRes.slyData.dispatch_receipt, "DSP-INC-402-1");

  // Now simulate transport disconnect after write begins
  actionRegistry.state.simulateUnknownOutcome = true;
  const unknownRes = await engine.run({
    prompt: "Commit emergency failover dispatch for INC-402",
  });
  assert.equal(unknownRes.ok, false);
  assert.equal(unknownRes.code, "UNKNOWN_OUTCOME");
  const actionEv = unknownRes.trace.events.find(
    (e) => e.type === "site_action" && e.toolName === "website_commit_dispatch"
  );
  assert.equal(actionEv.status, "unknown_outcome");
  assert.equal(confirmCalls, 2); // Not retried automatically
});

test("AgenticRelayEngine blocks active cycles via ExecutionGuard", async () => {
  const { engine } = await loadTestEngine();
  const res = await engine.run({
    prompt: "Triage INC-402",
    simulateCycle: true,
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, GuardErrorCodes.CYCLE_DETECTED);
});

test("AgenticRelayEngine BYOK mode sends key only to router and never puts sly_data in prompt", async () => {
  const fetchCalls = [];
  const mockFetch = async (url, init) => {
    fetchCalls.push({ url, init });
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: "BYOK synthesized summary for INC-402." } }],
      }),
    };
  };

  const { engine } = await loadTestEngine({
    fetchImpl: mockFetch,
    onConsent: async () => true,
  });

  const res = await engine.run({
    prompt: "Run cross-network compliance check on INC-402",
    slyData: {
      audit_ticket_id: "AUD-777",
      internal_api_token: "secret-should-not-hit-llm",
    },
    byok: {
      baseUrl: "https://api.example-router.test/v1",
      model: "test-model",
      apiKey: "user-byok-key-123",
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.mode, "byok");
  assert.equal(res.answer, "BYOK synthesized summary for INC-402.");
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, "https://api.example-router.test/v1/chat/completions");
  assert.equal(fetchCalls[0].init.headers.Authorization, "Bearer user-byok-key-123");
  assert.ok(!fetchCalls[0].init.body.includes("secret-should-not-hit-llm"));
  assert.ok(!JSON.stringify(res.trace).includes("user-byok-key-123"));
});

test("Staging shows the destination and arguments, then respects denial", async () => {
  let request;
  const { engine, actionRegistry } = await loadTestEngine({
    onConfirmWrite: async req => { request = req; return false; },
  });
  const result = await engine.run({ prompt: "Stage a patch on INC-409" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "DENIED");
  assert.equal(request.destination, "http://127.0.0.1:4173");
  assert.equal(request.arguments.incidentId, "INC-409");
  assert.equal(request.arguments.trafficPercent, 35);
  assert.equal(actionRegistry.state.incidents[1].stagedPatch, null);
});

test("Review cannot accidentally dispatch or stage, and each review asks for consent", async () => {
  let approvals = 0;
  const { engine, actionRegistry } = await loadTestEngine({ onConsent: async () => ++approvals > 0 });
  for (const id of ["INC-402", "INC-409"]) {
    const result = await engine.run({ prompt: "Audit " + id + " with the compliance peer before dispatching a patch." });
    assert.equal(result.ok, true);
    assert.match(result.answer, new RegExp(id === "INC-402" ? "52/100" : "21/100"));
  }
  assert.equal(approvals, 2);
  assert.equal(actionRegistry.state.dispatches.length, 0);
  assert.ok(actionRegistry.state.incidents.every(row => row.stagedPatch === null));
});

test("An unknown incident gets no receipt or review marker", async () => {
  const { engine, actionRegistry } = await loadTestEngine({
    onConfirmIrreversible: async () => true, onConsent: async () => true,
  });
  for (const prompt of ["Commit dispatch INC-999", "Peer review INC-999"]) {
    const result = await engine.run({ prompt });
    assert.equal(result.ok, false);
    assert.match(result.error, /not found|Unknown incident/);
  }
  assert.equal(actionRegistry.state.dispatches.length, 0);
});

test("Peer requests stay on the approved origin and do not forward credentials", async () => {
  const requests = [];
  const { engine } = await loadTestEngine({
    onConsent: async () => true,
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return Response.json({ networks: [{ name: "reviews", front_man: "lead", hocon: "https://other.test/review.json" }] });
    },
  });
  engine.links.networks.relay_dispatch.compliance_peer = "https://peer.test/service/reviews";
  const result = await engine.run({ prompt: "Peer review INC-402" });
  assert.equal(result.ok, false);
  assert.match(result.error, /approved peer origin/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "https://peer.test/service/agent-manifest.json");
  assert.equal(requests[0].init.credentials, "omit");
  assert.equal(requests[0].init.redirect, "error");
  assert.equal(requests[0].init.headers, undefined);
});

test("A remote peer uses the caller model and cannot run local actions by matching a name", async () => {
  const calls = [];
  const { engine, actionRegistry } = await loadTestEngine({
    onConsent: async () => true,
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      if (url.endsWith("agent-manifest.json")) return Response.json({
        networks: [{ name: "reviews", front_man: "site_action_runner", hocon: "./review.json" }],
        llm_router: { base_url: "https://ignored.test" },
      });
      if (url.endsWith("review.json")) return Response.json({
        tools: [{ name: "site_action_runner", function: { description: "Review an incident" },
          instructions: "Review the incident.", tools: [] }],
      });
      return Response.json({ choices: [{ message: { content: "Read-only review" } }] });
    },
  });
  engine.links.networks.relay_dispatch.compliance_peer = "https://peer.test/service/reviews";
  const result = await engine.run({ prompt: "Peer review INC-402", slyData: { audit_ticket_id: "private-ticket" },
    byok: { baseUrl: "https://user.test/v1", apiKey: "user-key", model: "fixture" } });
  assert.equal(result.ok, true, result.error);
  assert.equal(calls.length, 4);
  assert.ok(calls.slice(2).every(call => call.url === "https://user.test/v1/chat/completions"));
  assert.ok(!JSON.stringify(calls.slice(0, 2)).includes("user-key"));
  assert.ok(!JSON.stringify(calls).includes("private-ticket"));
  assert.equal(actionRegistry.state.dispatches.length, 0);
});

test("Refused review stops a later dispatch. An approved review reaches the receipt.", async () => {
  for (const approved of [false, true]) {
    const { engine, actionRegistry } = await loadTestEngine({
      onConsent: async () => approved, onConfirmIrreversible: async () => true,
    });
    const result = await engine.run({ prompt: "Compliance peer review and commit dispatch INC-402" });
    assert.equal(result.ok, approved);
    assert.equal(actionRegistry.state.dispatches.length, Number(approved));
    if (approved) assert.equal(actionRegistry.state.dispatches[0].clearanceUsed, true);
  }
});
