/**
 * Browser-native multi-agent execution engine for Open Agentic Web MVP Profile 0.3.
 * Supports:
 * - Manifest & network loading and fail-closed validation
 * - Capability-weighted DAG routing with trust/latency decay
 * - Active-stack cycle detection and finite hop/time budgets
 * - Peer-network resolution with explicit user consent & router inheritance
 * - sly_data private context filtering across boundaries
 * - Offline deterministic execution and optional BYOK synthesis
 */

import { ExecutionGuard, GuardErrorCodes } from "./guard.js";
import { callByokModel, decomposePromptDeterministic } from "./llm.js";
import {
  allowedDownstreamSly,
  allowedFromDownstreamSly,
  allowedUpstreamSly,
  filterSlyData,
} from "./privacy.js";
import { CapabilityRouter } from "./router.js";
import { TraceCollector } from "./trace.js";
import {
  isAllowedWebOrigin,
  validateLinks,
  validateManifest,
  validateNetwork,
} from "./validator.js";

function extractIncidentId(text) {
  const match = String(text || "").match(/\b(INC-\d+)\b/i);
  return match ? match[1].toUpperCase() : "INC-402";
}

function resolveRelativeUrl(baseUrl, target) {
  try {
    return new URL(target, baseUrl).toString();
  } catch {
    return target;
  }
}

export class AgenticRelayEngine {
  /**
   * @param {{
   *   baseUrl?: string,
   *   manifest: object,
   *   networks: Record<string, object>,
   *   links?: object,
   *   actionRegistry: import("./actions.js").SiteActionRegistry,
   *   router?: CapabilityRouter,
   *   fetchImpl?: typeof fetch,
   *   onConsent?: (req: object) => Promise<boolean>,
   *   onConfirmIrreversible?: (req: object) => Promise<boolean>
   * }} options
   */
  constructor(options) {
    this.baseUrl = options.baseUrl || "http://127.0.0.1:4173/";
    this.origin = new URL(this.baseUrl).origin;
    this.manifest = options.manifest;
    this.networks = options.networks || {};
    this.links = options.links || { version: 1, networks: {} };
    this.actionRegistry = options.actionRegistry;
    this.router = options.router || new CapabilityRouter();
    this.fetchImpl = options.fetchImpl || (typeof fetch === "function" ? fetch : null);
    this.onConsent = options.onConsent || null;
    this.onConfirmIrreversible = options.onConfirmIrreversible || null;
    this.sessionConsents = new Set();
  }

  /**
   * Validate loaded manifest, links, and all declared local networks before execution.
   */
  validateAll() {
    const manifestReport = validateManifest(this.manifest);
    const linksReport = validateLinks(this.links);
    const networkReports = {};
    let allValid = manifestReport.valid && linksReport.valid;

    for (const entry of this.manifest?.networks || []) {
      const rawNet = this.networks[entry.name];
      if (!rawNet) {
        networkReports[entry.name] = {
          valid: false,
          errors: [`Missing network definition for '${entry.name}'.`],
          warnings: [],
        };
        allValid = false;
        continue;
      }
      const netLinks = this.links?.networks?.[entry.name] || {};
      const report = validateNetwork(rawNet, {
        name: entry.name,
        frontMan: entry.front_man,
        links: netLinks,
      });
      networkReports[entry.name] = report;
      if (!report.valid) {
        allValid = false;
      }
    }

    return {
      valid: allValid,
      manifest: manifestReport,
      links: linksReport,
      networks: networkReports,
    };
  }

  /**
   * Resolve and validate a peer network from either local site networks or an external HTTP(S) origin.
   */
  async resolvePeerNetwork({ targetRef, fromOrigin, purpose, trace, guard }) {
    const resolvedUrl = resolveRelativeUrl(this.baseUrl, targetRef);
    const parsed = new URL(resolvedUrl);
    const targetOrigin = parsed.origin;
    const segments = parsed.pathname.split("/").filter(Boolean);
    const requestedName = segments[segments.length - 1];

    if (!requestedName) {
      throw new Error(`Peer URL '${resolvedUrl}' has no network name path segment.`);
    }

    if (!isAllowedWebOrigin(resolvedUrl)) {
      throw new Error(`Peer URL '${resolvedUrl}' violates HTTPS/loopback transport policy.`);
    }

    const peerPolicy = this.manifest?.peer_policy || { mode: "consent_required", deny_origins: [] };
    if (Array.isArray(peerPolicy.deny_origins) && peerPolicy.deny_origins.includes(targetOrigin)) {
      throw new Error(`Peer origin '${targetOrigin}' is blocked by site deny_origins.`);
    }

    const isCrossOrigin = targetOrigin !== this.origin;
    const consentKey = `${targetOrigin}|${requestedName}`;
    const needsConsent =
      (isCrossOrigin || peerPolicy.mode === "consent_required") &&
      !this.sessionConsents.has(consentKey);

    if (needsConsent) {
      if (peerPolicy.mode === "closed" && isCrossOrigin) {
        const allowed = this.manifest?.allowed_peers || [];
        if (!allowed.includes(targetOrigin)) {
          throw new Error(`Peer origin '${targetOrigin}' is not in allowed_peers.`);
        }
      }
      if (typeof this.onConsent !== "function") {
        trace.addConsent({
          origin: targetOrigin,
          networkName: requestedName,
          purpose,
          approved: false,
        });
        throw new Error(`Consent required for peer '${targetOrigin}/${requestedName}'.`);
      }
      const pauseStart = Date.now();
      const approved = await this.onConsent({
        origin: targetOrigin,
        networkName: requestedName,
        purpose,
        callerOrigin: fromOrigin,
      });
      guard.recordPause(Date.now() - pauseStart);
      trace.addConsent({
        origin: targetOrigin,
        networkName: requestedName,
        purpose,
        approved,
      });
      if (!approved) {
        throw new Error(`Visitor denied contact with peer '${targetOrigin}/${requestedName}'.`);
      }
      this.sessionConsents.add(consentKey);
    }

    // Same-origin co-published peer network
    if (!isCrossOrigin && this.networks[requestedName]) {
      const entry = (this.manifest?.networks || []).find((n) => n.name === requestedName);
      if (!entry) {
        throw new Error(`Peer network '${requestedName}' not declared in manifest.`);
      }
      const validation = validateNetwork(this.networks[requestedName], {
        name: entry.name,
        frontMan: entry.front_man,
        links: this.links?.networks?.[entry.name] || {},
      });
      if (!validation.valid) {
        throw new Error(`Peer network '${requestedName}' failed validation: ${validation.errors[0]}`);
      }
      return {
        origin: targetOrigin,
        networkName: requestedName,
        frontMan: validation.frontMan,
        network: validation.network,
        // Peer inherits caller router policy and never receives caller raw keys
        inheritedPolicy: true,
      };
    }

    // Cross-origin fetch of static agent-manifest.json + exact network definition
    if (!this.fetchImpl) {
      throw new Error("Fetch API unavailable to load cross-origin peer network.");
    }
    const basePath = parsed.pathname.slice(0, parsed.pathname.lastIndexOf("/") + 1);
    const manifestUrl = `${targetOrigin}${basePath}agent-manifest.json`;
    const manifestRes = await this.fetchImpl(manifestUrl, {
      method: "GET",
      mode: "cors",
      credentials: "omit",
    });
    if (!manifestRes.ok) {
      throw new Error(`Peer manifest fetch failed (${manifestRes.status}) at ${manifestUrl}.`);
    }
    const peerManifest = await manifestRes.json();
    const manifestCheck = validateManifest(peerManifest);
    if (!manifestCheck.valid) {
      throw new Error(`Invalid peer manifest at ${manifestUrl}: ${manifestCheck.errors[0]}`);
    }
    const matchEntry = peerManifest.networks.find((n) => n.name === requestedName);
    if (!matchEntry) {
      throw new Error(`Peer manifest at ${manifestUrl} has no network named '${requestedName}'.`);
    }
    const netUrl = resolveRelativeUrl(manifestUrl, matchEntry.hocon);
    const netRes = await this.fetchImpl(netUrl, {
      method: "GET",
      mode: "cors",
      credentials: "omit",
    });
    if (!netRes.ok) {
      throw new Error(`Peer network fetch failed (${netRes.status}) at ${netUrl}.`);
    }
    const rawPeerNet = await netRes.json();
    const netCheck = validateNetwork(rawPeerNet, {
      name: matchEntry.name,
      frontMan: matchEntry.front_man,
    });
    if (!netCheck.valid) {
      throw new Error(`Peer network '${requestedName}' failed schema check: ${netCheck.errors[0]}`);
    }

    return {
      origin: targetOrigin,
      networkName: requestedName,
      frontMan: netCheck.frontMan,
      network: netCheck.network,
      inheritedPolicy: true,
    };
  }

  /**
   * Execute a user request starting from a network's front_man.
   */
  async run({
    networkName = "relay_dispatch",
    prompt,
    slyData = {},
    byok = null,
    budgets = {},
    simulateCycle = false,
  }) {
    const validation = this.validateAll();
    if (!validation.valid) {
      const firstError =
        validation.manifest.errors[0] ||
        validation.links.errors[0] ||
        Object.values(validation.networks).find((n) => !n.valid)?.errors?.[0] ||
        "Validation failed.";
      return {
        ok: false,
        error: firstError,
        validation,
        trace: new TraceCollector().toJSON(),
      };
    }

    const netReport = validation.networks[networkName];
    if (!netReport) {
      return {
        ok: false,
        error: `Unknown network '${networkName}'.`,
        validation,
        trace: new TraceCollector().toJSON(),
      };
    }

    const trace = new TraceCollector();
    const maxExecSeconds = netReport.network.config.max_execution_seconds || 90;
    const guard = new ExecutionGuard({
      maxDepth: budgets.maxDepth ?? 6,
      maxInvocations: budgets.maxInvocations ?? netReport.network.config.max_steps ?? 16,
      maxPeerHops: budgets.maxPeerHops ?? 4,
      maxExecutionMs: budgets.maxExecutionMs ?? maxExecSeconds * 1000,
      maxSameAgentReentry: budgets.maxSameAgentReentry ?? 3,
    });

    trace.addEvent("run_started", {
      networkName,
      frontMan: netReport.frontMan,
      mode: byok?.apiKey ? "byok" : "deterministic_offline",
      slyData,
    });

    const context = {
      origin: this.origin,
      networkName,
      network: netReport.network,
      depth: 0,
      activeStack: new Set(),
      slyData: { ...slyData },
      byok,
      guard,
      trace,
      simulateCycle,
    };

    try {
      const result = await this.executeAgent(netReport.frontMan, prompt, context);
      trace.addEvent("run_completed", {
        budget: guard.snapshot(),
        slyData: result.slyData,
      });
      return {
        ok: true,
        networkName,
        mode: byok?.apiKey ? "byok" : "deterministic_offline",
        answer: result.text,
        steps: result.steps,
        slyData: result.slyData,
        budget: guard.snapshot(),
        trace: trace.toJSON(),
      };
    } catch (error) {
      trace.addEvent("run_failed", {
        error: error.message,
        code: error.code || "RUNTIME_ERROR",
        budget: guard.snapshot(),
      });
      return {
        ok: false,
        networkName,
        mode: byok?.apiKey ? "byok" : "deterministic_offline",
        error: error.message,
        code: error.code || "RUNTIME_ERROR",
        budget: guard.snapshot(),
        trace: trace.toJSON(),
      };
    }
  }

  /**
   * Build routable candidates from an agent's declared tools list.
   */
  buildCandidates(agentSpec, network) {
    const candidates = [];
    for (const ref of agentSpec.tools || []) {
      const classified = network.classifyTool(ref);
      if (classified.kind === "local") {
        const spec = classified.spec;
        candidates.push({
          id: spec.name,
          kind: "local",
          description: spec.function?.description || "",
          capabilities: spec.function?.capabilities || [],
          schemaKeys: Object.keys(spec.function?.parameters?.properties || {}),
          spec,
        });
      } else if (classified.kind === "link") {
        const label = network.config.link_labels?.[ref] || ref;
        candidates.push({
          id: ref,
          kind: "link",
          targetUrl: classified.target,
          description: `Peer agent network ${label} for compliance, policy, and risk scoring.`,
          capabilities: ["compliance", "policy", "audit", "risk", "peer"],
          schemaKeys: ["request"],
        });
      } else if (classified.kind === "remote") {
        candidates.push({
          id: ref,
          kind: "remote",
          targetUrl: ref,
          description: `External agent network ${ref}`,
          capabilities: ["peer", "external"],
          schemaKeys: ["request"],
        });
      }
    }
    return candidates;
  }

  async executeAgent(agentName, requestText, ctx) {
    const entry = ctx.guard.tryEnter({
      origin: ctx.origin,
      networkName: ctx.networkName,
      agentName,
      intentText: requestText,
      depth: ctx.depth,
      isPeerHop: ctx.isPeerHop || false,
      activeStack: ctx.activeStack,
    });

    if (!entry.ok) {
      const err = new Error(entry.message);
      err.code = entry.code;
      throw err;
    }

    const agentSpec = ctx.network.getAgentSpec(agentName);
    if (!agentSpec) {
      throw new Error(`Agent '${agentName}' not found in '${ctx.networkName}'.`);
    }

    const startedAt = Date.now();
    ctx.trace.addEvent("agent_enter", {
      origin: ctx.origin,
      networkName: ctx.networkName,
      agentName,
      depth: ctx.depth,
      slyData: ctx.slyData,
    });

    // Optional explicit cycle probe for demonstrating active-stack loop prevention
    if (ctx.simulateCycle && ctx.depth === 0 && agentName === "relay_coordinator") {
      try {
        await this.executeAgent(agentName, requestText, {
          ...ctx,
          depth: ctx.depth + 1,
          activeStack: entry.nextStack,
          isPeerHop: false,
        });
      } catch (cycleErr) {
        ctx.trace.addEdge({
          from: agentName,
          to: agentName,
          network: ctx.networkName,
          kind: "cycle_guard",
          status: "blocked",
          errorCode: cycleErr.code || GuardErrorCodes.CYCLE_DETECTED,
          durationMs: 0,
        });
        if (!ctx.allowCycleRecovery) {
          throw cycleErr;
        }
      }
    }

    const candidates = this.buildCandidates(agentSpec, ctx.network);
    const steps = [];
    let collectedUpstreamSly = {};

    const SPECIALIST_AGENTS = new Set([
      "triage_analyst",
      "schema_auditor",
      "remediation_planner",
      "site_action_runner",
      "compliance_lead",
    ]);

    if (candidates.length > 0 && ctx.depth === 0) {
      const subtasks = decomposePromptDeterministic(requestText, ctx.networkName);
      for (const subtask of subtasks) {
        const ranked = this.router.rank(
          { text: subtask.intent, requiredCaps: subtask.requiredCaps },
          candidates
        );
        const chosen =
          (subtask.preferPeer && ranked.find((r) => r.id === subtask.preferPeer)) || ranked[0];
        if (!chosen) {
          continue;
        }

        const childStart = Date.now();
        const downstreamAllow = allowedDownstreamSly(agentSpec);
        const childSly = filterSlyData(ctx.slyData, downstreamAllow);

        if (chosen.candidate.kind === "link" || chosen.candidate.kind === "remote") {
          const targetRef = chosen.candidate.targetUrl || chosen.candidate.id;
          if (!targetRef) {
            ctx.trace.addEdge({
              from: agentName,
              to: chosen.id,
              network: ctx.networkName,
              kind: "peer",
              score: chosen.score,
              breakdown: chosen.breakdown,
              status: "unbound",
              errorCode: "UNBOUND_LINK_SLOT",
            });
            steps.push({
              agent: chosen.id,
              status: "skipped",
              summary: `Peer link slot '${chosen.id}' has no bound target URL.`,
            });
            continue;
          }

          try {
            const peer = await this.resolvePeerNetwork({
              targetRef,
              fromOrigin: ctx.origin,
              purpose: subtask.intent,
              trace: ctx.trace,
              guard: ctx.guard,
            });
            const peerOut = await this.executeAgent(peer.frontMan, subtask.intent, {
              ...ctx,
              origin: peer.origin,
              networkName: peer.networkName,
              network: peer.network,
              depth: ctx.depth + 1,
              activeStack: entry.nextStack,
              slyData: childSly,
              isPeerHop: true,
            });
            const dur = Date.now() - childStart;
            this.router.recordOutcome(chosen.id, "success", dur);
            ctx.trace.addEdge({
              from: agentName,
              to: `${peer.networkName}/${peer.frontMan}`,
              network: peer.networkName,
              kind: "peer",
              score: chosen.score,
              breakdown: chosen.breakdown,
              status: "ok",
              durationMs: dur,
            });
            const acceptedReturnSly = filterSlyData(
              peerOut.slyData,
              allowedFromDownstreamSly(agentSpec)
            );
            collectedUpstreamSly = { ...collectedUpstreamSly, ...acceptedReturnSly };
            steps.push({
              agent: `${peer.networkName}/${peer.frontMan}`,
              score: chosen.score,
              breakdown: chosen.breakdown,
              status: "ok",
              summary: peerOut.text,
            });
          } catch (peerErr) {
            const dur = Date.now() - childStart;
            this.router.recordOutcome(chosen.id, "failure", dur);
            ctx.trace.addEdge({
              from: agentName,
              to: chosen.id,
              network: ctx.networkName,
              kind: "peer",
              score: chosen.score,
              breakdown: chosen.breakdown,
              status: "error",
              durationMs: dur,
              errorCode: peerErr.code || "PEER_ERROR",
            });
            steps.push({
              agent: chosen.id,
              score: chosen.score,
              status: "error",
              summary: peerErr.message,
            });
          }
        } else {
          const childOut = await this.executeAgent(chosen.id, subtask.intent, {
            ...ctx,
            depth: ctx.depth + 1,
            activeStack: entry.nextStack,
            slyData: childSly,
            isPeerHop: false,
          });
          const dur = Date.now() - childStart;
          const status = childOut.unknownOutcome ? "unknown_outcome" : childOut.ok === false ? "error" : "ok";
          this.router.recordOutcome(chosen.id, status === "ok" ? "success" : status, dur);
          ctx.trace.addEdge({
            from: agentName,
            to: chosen.id,
            network: ctx.networkName,
            kind: "local",
            score: chosen.score,
            breakdown: chosen.breakdown,
            status,
            durationMs: dur,
          });
          collectedUpstreamSly = { ...collectedUpstreamSly, ...childOut.slyData };
          steps.push({
            agent: chosen.id,
            score: chosen.score,
            breakdown: chosen.breakdown,
            status,
            summary: childOut.text,
          });
        }
      }
    } else if (ctx.depth > 0 && (candidates.length > 0 || SPECIALIST_AGENTS.has(agentName))) {
      // Specialist sub-delegation (including toolbox-only agents like site_action_runner)
      const subResult = await this.runSpecialistNode(agentName, requestText, ctx, entry.nextStack);
      steps.push(...subResult.steps);
      collectedUpstreamSly = { ...collectedUpstreamSly, ...subResult.slyData };
    } else {
      const leaf = await this.runLeafNode(agentName, requestText, ctx);
      collectedUpstreamSly = { ...collectedUpstreamSly, ...leaf.slyData };
      steps.push({
        agent: agentName,
        status: leaf.status,
        summary: leaf.text,
      });
    }

    const mergedSly = { ...ctx.slyData, ...collectedUpstreamSly };
    const outgoingSly = filterSlyData(mergedSly, allowedUpstreamSly(agentSpec));

    let finalText = steps.map((s) => `[${s.agent}] ${s.summary}`).join("\n");
    if (ctx.depth === 0 && ctx.byok?.apiKey && this.fetchImpl) {
      try {
        // Note: sly_data is never included in LLM prompts or headers.
        finalText = await callByokModel({
          byok: ctx.byok,
          systemPrompt: agentSpec.instructions,
          userPrompt: `User request: ${requestText}\n\nVerified specialist findings:\n${finalText}`,
          fetchImpl: this.fetchImpl,
        });
      } catch (llmErr) {
        finalText = `${finalText}\n\n[BYOK fallback notice] ${llmErr.message}`;
      }
    }

    ctx.trace.addEvent("agent_exit", {
      origin: ctx.origin,
      networkName: ctx.networkName,
      agentName,
      durationMs: Date.now() - startedAt,
      slyData: outgoingSly,
    });

    return {
      ok: true,
      text: finalText,
      steps,
      slyData: outgoingSly,
    };
  }

  async runSpecialistNode(agentName, requestText, ctx, activeStack) {
    const incidentId = extractIncidentId(requestText);
    const steps = [];
    let slyOut = {};

    if (agentName === "triage_analyst") {
      const lookup = await this.invokeSiteAction("website_list_incidents", { incidentId }, ctx);
      const inc = lookup.data?.incidents?.[0];
      const summary = inc
        ? `Incident ${inc.id} (${inc.service}): severity=${inc.severity}, p95=${inc.latencyP95Ms}ms, status=${inc.status}.`
        : `No active record found for ${incidentId}.`;
      steps.push({ agent: "website_list_incidents", status: lookup.status, summary });

      if (ctx.network.getAgentSpec("site_action_runner")) {
        const verifyChild = await this.executeAgent(
          "site_action_runner",
          `Verify readiness state for ${incidentId}`,
          {
            ...ctx,
            depth: ctx.depth + 1,
            activeStack,
            isPeerHop: false,
          }
        );
        ctx.trace.addEdge({
          from: agentName,
          to: "site_action_runner",
          network: ctx.networkName,
          kind: "local",
          status: "ok",
        });
        steps.push({ agent: "site_action_runner", status: "ok", summary: verifyChild.text });
      }
    } else if (agentName === "schema_auditor") {
      const inspect = await this.invokeSiteAction("website_inspect_manifest", {}, ctx);
      const summary =
        inspect.status === "ok"
          ? `Manifest '${inspect.data.brand}' exposes ${inspect.data.networkCount} networks under policy '${inspect.data.peerPolicyMode}'.`
          : inspect.error;
      steps.push({ agent: "website_inspect_manifest", status: inspect.status, summary });

      if (ctx.network.getAgentSpec("site_action_runner")) {
        // Second branch hitting site_action_runner with a distinct intent (valid diamond DAG reuse)
        const verifyChild = await this.executeAgent(
          "site_action_runner",
          `Audit manifest action catalog for ${incidentId}`,
          {
            ...ctx,
            depth: ctx.depth + 1,
            activeStack,
            isPeerHop: false,
          }
        );
        ctx.trace.addEdge({
          from: agentName,
          to: "site_action_runner",
          network: ctx.networkName,
          kind: "local",
          status: "ok",
        });
        steps.push({ agent: "site_action_runner", status: "ok", summary: verifyChild.text });
      }
    } else if (agentName === "remediation_planner") {
      const staged = await this.invokeSiteAction(
        "website_stage_patch",
        { incidentId, strategy: "edge-west-canary-drain", trafficPercent: 35 },
        ctx
      );
      const summary =
        staged.status === "ok"
          ? `Staged patch '${staged.data.stagedPatch.strategy}' (${staged.data.stagedPatch.trafficPercent}% shift) on ${incidentId}.`
          : staged.error;
      steps.push({ agent: "website_stage_patch", status: staged.status, summary });
    } else if (agentName === "site_action_runner") {
      if (requestText.toLowerCase().includes("commit") || requestText.toLowerCase().includes("failover")) {
        const committed = await this.invokeSiteAction(
          "website_commit_dispatch",
          { incidentId, targetRegion: "us-east-standby" },
          ctx
        );
        if (committed.status === "ok") {
          ctx.trace.addReceipt(committed.data.receipt);
          slyOut = committed.slyData || {};
          steps.push({
            agent: "website_commit_dispatch",
            status: "ok",
            summary: `Committed dispatch ${committed.data.receipt.receiptId} to ${committed.data.receipt.targetRegion}.`,
          });
        } else {
          steps.push({
            agent: "website_commit_dispatch",
            status: committed.status,
            summary: committed.error,
          });
        }
      } else {
        const stateCheck = await this.invokeSiteAction("website_list_incidents", { incidentId }, ctx);
        const count = stateCheck.data?.incidents?.length || 0;
        steps.push({
          agent: "website_list_incidents",
          status: stateCheck.status,
          summary: `Verified ${count} matching incident state record(s) for ${incidentId}.`,
        });
      }
    } else if (agentName === "compliance_lead") {
      const spec = ctx.network.getAgentSpec(agentName);
      for (const childName of spec?.tools || []) {
        const childOut = await this.executeAgent(childName, requestText, {
          ...ctx,
          depth: ctx.depth + 1,
          activeStack,
          slyData: filterSlyData(ctx.slyData, allowedDownstreamSly(spec)),
          isPeerHop: false,
        });
        ctx.trace.addEdge({
          from: agentName,
          to: childName,
          network: ctx.networkName,
          kind: "local",
          status: "ok",
        });
        slyOut = { ...slyOut, ...childOut.slyData };
        steps.push({ agent: childName, status: "ok", summary: childOut.text });
      }
    }

    return { steps, slyData: slyOut };
  }

  async runLeafNode(agentName, requestText, ctx) {
    if (agentName === "policy_checker") {
      const hasSecretLeak = Object.prototype.hasOwnProperty.call(ctx.slyData, "internal_api_token");
      return {
        status: hasSecretLeak ? "error" : "ok",
        text: hasSecretLeak
          ? "Boundary violation: caller secret leaked across peer boundary."
          : "Boundary check passed: caller secrets isolated; irreversible write gating active.",
        slyData: {},
      };
    }
    if (agentName === "risk_scorer") {
      const incidentId = extractIncidentId(requestText);
      const clearance = `CLR-${incidentId}-LOW-RISK`;
      return {
        status: "ok",
        text: `Blast radius score 18/100 for ${incidentId}; rollback path verified.`,
        slyData: { compliance_clearance: clearance },
      };
    }
    return {
      status: "ok",
      text: `${agentName} completed task: ${requestText}`,
      slyData: {},
    };
  }

  async invokeSiteAction(toolName, args, ctx) {
    const result = await this.actionRegistry.invoke(toolName, args, {
      slyData: ctx.slyData,
      onConfirmIrreversible: this.onConfirmIrreversible,
      onPauseDuration: (ms) => ctx.guard.recordPause(ms),
    });
    ctx.trace.addEvent("site_action", {
      toolName,
      status: result.status,
      effect: result.effect || null,
      error: result.error || null,
    });
    return result;
  }
}
