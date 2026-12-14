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
  const { engine, actionRegistry } = await loadTestEngine();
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
  assert.equal(res.slyData.compliance_clearance, "CLR-INC-402-LOW-RISK");
  assert.equal(res.slyData.internal_api_token, undefined);
});

test("AgenticRelayEngine fails closed when visitor denies peer consent", async () => {
  const { engine } = await loadTestEngine({
    onConsent: async () => false,
  });

  const res = await engine.run({
    prompt: "Run cross-network compliance check on INC-402",
  });

  assert.equal(res.ok, true);
  const peerEdge = res.trace.edges.find((e) => e.kind === "peer");
  assert.equal(peerEdge.status, "error");
  assert.ok(res.answer.includes("Visitor denied contact"));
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
  assert.equal(unknownRes.ok, true);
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
