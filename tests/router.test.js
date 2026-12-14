import assert from "node:assert/strict";
import test from "node:test";
import { CapabilityRouter } from "../src/runtime/router.js";

test("CapabilityRouter ranks matching capability candidate above unrelated candidates", () => {
  const router = new CapabilityRouter();
  const candidates = [
    {
      id: "schema_auditor",
      description: "Validates agent-manifest.json and network schemas",
      capabilities: ["schema", "manifest", "validation"],
      schemaKeys: ["request"],
    },
    {
      id: "triage_analyst",
      description: "Inspects latency spikes and incident severity",
      capabilities: ["triage", "incident", "latency"],
      schemaKeys: ["request"],
    },
  ];

  const ranked = router.rank(
    { text: "Inspect incident latency spike", requiredCaps: ["triage", "latency"] },
    candidates
  );
  assert.equal(ranked[0].id, "triage_analyst");
  assert.ok(ranked[0].score > ranked[1].score);
});

test("CapabilityRouter updates trust EMA on failure and decays back toward baseline over idle time", () => {
  let clockMs = 1_000_000;
  const router = new CapabilityRouter({
    baselineTrust: 0.75,
    trustAlpha: 0.5,
    trustDecayPerSec: 0.1,
    nowFn: () => clockMs,
  });

  router.recordOutcome("peer_a", "failure", 150);
  const depressed = router.effectiveTrust("peer_a");
  assert.ok(depressed < 0.5, `Expected depressed trust < 0.5, got ${depressed}`);

  clockMs += 120_000; // 120s idle
  const recovered = router.effectiveTrust("peer_a");
  assert.ok(recovered > 0.74, `Expected trust recovery toward 0.75, got ${recovered}`);
});

test("CapabilityRouter penalizes high EWMA latency candidates", () => {
  const router = new CapabilityRouter({ latencyAlpha: 1.0, latencyDecay: 0.25 });
  const candidates = [
    {
      id: "fast_agent",
      description: "Audit schema compliance",
      capabilities: ["audit", "schema"],
      schemaKeys: ["request"],
    },
    {
      id: "slow_agent",
      description: "Audit schema compliance",
      capabilities: ["audit", "schema"],
      schemaKeys: ["request"],
    },
  ];

  router.recordOutcome("fast_agent", "success", 40);
  router.recordOutcome("slow_agent", "success", 4500);

  const ranked = router.rank(
    { text: "Audit schema compliance", requiredCaps: ["audit", "schema"] },
    candidates
  );
  assert.equal(ranked[0].id, "fast_agent");
});
