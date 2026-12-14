import assert from "node:assert/strict";
import test from "node:test";
import { ExecutionGuard, GuardErrorCodes } from "../src/runtime/guard.js";

test("ExecutionGuard detects active-stack cycle with same agent and repeating intent", () => {
  const guard = new ExecutionGuard();
  const first = guard.tryEnter({
    origin: "https://site.example",
    networkName: "relay_dispatch",
    agentName: "relay_coordinator",
    intentText: "Audit INC-402",
    depth: 0,
    activeStack: new Set(),
  });
  assert.equal(first.ok, true);

  const second = guard.tryEnter({
    origin: "https://site.example",
    networkName: "relay_dispatch",
    agentName: "relay_coordinator",
    intentText: "audit   inc-402 ",
    depth: 1,
    activeStack: first.nextStack,
  });
  assert.equal(second.ok, false);
  assert.equal(second.code, GuardErrorCodes.CYCLE_DETECTED);
});

test("ExecutionGuard allows repeated agent invocation across sibling diamond DAG branches", () => {
  const guard = new ExecutionGuard({ maxSameAgentReentry: 3 });
  const root = guard.tryEnter({
    origin: "local",
    networkName: "relay_dispatch",
    agentName: "relay_coordinator",
    intentText: "Root task",
    depth: 0,
    activeStack: new Set(),
  });
  assert.equal(root.ok, true);

  const branchA = guard.tryEnter({
    origin: "local",
    networkName: "relay_dispatch",
    agentName: "site_action_runner",
    intentText: "Verify readiness state for INC-402",
    depth: 2,
    activeStack: root.nextStack,
  });
  assert.equal(branchA.ok, true);

  // Sibling branch does not inherit branchA's stack frame, simulating completed sibling fan-out
  const branchB = guard.tryEnter({
    origin: "local",
    networkName: "relay_dispatch",
    agentName: "site_action_runner",
    intentText: "Audit manifest action catalog for INC-402",
    depth: 2,
    activeStack: root.nextStack,
  });
  assert.equal(branchB.ok, true);
});

test("ExecutionGuard enforces depth, peer hop, and timeout budgets while excluding paused consent time", () => {
  let now = 1000;
  const guard = new ExecutionGuard({
    maxDepth: 2,
    maxPeerHops: 1,
    maxExecutionMs: 500,
    nowFn: () => now,
  });

  // Wait 2000ms in user consent modal, recorded as pause
  now += 2000;
  guard.recordPause(2000);
  assert.equal(guard.elapsedActiveMs(), 0);

  const peer1 = guard.tryEnter({
    origin: "https://peer.example",
    networkName: "compliance_desk",
    agentName: "compliance_lead",
    intentText: "Check 1",
    depth: 1,
    isPeerHop: true,
    activeStack: new Set(),
  });
  assert.equal(peer1.ok, true);

  const peer2 = guard.tryEnter({
    origin: "https://peer2.example",
    networkName: "other",
    agentName: "entry",
    intentText: "Check 2",
    depth: 2,
    isPeerHop: true,
    activeStack: new Set(),
  });
  assert.equal(peer2.ok, false);
  assert.equal(peer2.code, GuardErrorCodes.PEER_HOP_BUDGET_EXCEEDED);

  const tooDeep = guard.tryEnter({
    origin: "local",
    networkName: "relay_dispatch",
    agentName: "leaf",
    intentText: "Deep",
    depth: 3,
    activeStack: new Set(),
  });
  assert.equal(tooDeep.ok, false);
  assert.equal(tooDeep.code, GuardErrorCodes.DEPTH_LIMIT_EXCEEDED);

  now += 600;
  const timedOut = guard.tryEnter({
    origin: "local",
    networkName: "relay_dispatch",
    agentName: "leaf",
    intentText: "Late",
    depth: 1,
    activeStack: new Set(),
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.code, GuardErrorCodes.TIMEOUT_EXCEEDED);
});
