import { isAllowedWebOrigin } from "./validator.js";

/**
 * Inference adapter supporting:
 * 1. Offline deterministic specialist planning (zero external API keys required)
 * 2. Visitor-supplied OpenAI-compatible BYOK endpoints (browser-only credential storage)
 */

/**
 * Call an OpenAI-compatible chat completions endpoint using visitor-supplied BYOK settings.
 * Credentials are sent only to `byok.baseUrl` and never logged or forwarded to peers.
 */
export async function callByokModel({ byok, systemPrompt, userPrompt, fetchImpl = fetch, signal = AbortSignal.timeout(30000) }) {
  if (!byok?.baseUrl || !byok?.apiKey || !byok?.model) {
    throw new Error("Incomplete BYOK configuration: baseUrl, model, and apiKey are required.");
  }
  if (!isAllowedWebOrigin(byok.baseUrl) || /[?#]/.test(byok.baseUrl)) {
    throw new Error("Select an HTTPS router or a loopback development URL without query parameters.");
  }
  const endpoint = `${byok.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const response = await fetchImpl(endpoint, {
    method: "POST",
    signal,
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${byok.apiKey}`,
    },
    body: JSON.stringify({
      model: byok.model,
      temperature: 0.2,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    }),
  });

  if (!response.ok) {
    throw new Error(`BYOK router returned HTTP ${response.status}`);
  }

  const data = await response.json();
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== "string" || content.trim().length === 0) {
    throw new Error("BYOK router returned an empty completion.");
  }
  return content.trim();
}

/**
 * Deterministic task decomposer for offline mode (and fallback when BYOK is absent).
 * Produces bounded subtasks mapped to network capabilities without requiring an external LLM.
 */
export function decomposePromptDeterministic(prompt, networkName) {
  const lower = String(prompt || "").toLowerCase();
  const tasks = [];

  if (networkName === "compliance_desk") {
    tasks.push({
      intent: `Check privacy boundary and action confirmation policy for: ${prompt}`,
      requiredCaps: ["policy", "privacy", "boundary"],
    });
    tasks.push({
      intent: `Score deployment blast radius and rollback readiness for: ${prompt}`,
      requiredCaps: ["risk", "scoring", "clearance"],
    });
    return tasks;
  }

  if (
    lower.includes("triage") ||
    lower.includes("latency") ||
    lower.includes("incident") ||
    lower.includes("backlog") ||
    lower.includes("inc-")
  ) {
    tasks.push({
      intent: `Inspect active incidents and classify severity for: ${prompt}`,
      requiredCaps: ["triage", "incident", "latency"],
    });
  }

  if (
    lower.includes("manifest") ||
    lower.includes("schema") ||
    lower.includes("validate") ||
    lower.includes("audit") ||
    lower.includes("diamond")
  ) {
    tasks.push({
      intent: `Validate agent-manifest.json and network schema conformance for: ${prompt}`,
      requiredCaps: ["schema", "manifest", "validation"],
    });
  }

  if (
    /\b(stage|prepare|draft)\b/.test(lower) &&
    !/\b(no|never|avoid|without|not|don't)\b/.test(lower) &&
    /\b(patch|traffic|shift|remediation)\b/.test(lower)
  ) {
    tasks.push({
      intent: `Stage reversible traffic-shift patch for: ${prompt}`,
      requiredCaps: ["remediation", "patch", "traffic"],
    });
  }

  if (
    lower.includes("compliance") ||
    lower.includes("peer") ||
    lower.includes("cross-network") ||
    lower.includes("handoff")
  ) {
    tasks.push({
      intent: `Consult compliance_peer for change-control clearance on: ${prompt}`,
      requiredCaps: ["compliance", "policy", "audit", "risk"],
      preferPeer: "compliance_peer",
    });
  }

  if (/\b(commit|dispatch)\b/.test(lower) && !/\b(no|never|avoid|without|not|don't)\b/.test(lower)) {
    tasks.push({
      intent: `Commit emergency failover dispatch for: ${prompt}`,
      requiredCaps: ["action", "commit", "dispatch"],
    });
  }

  if (tasks.length === 0) {
    tasks.push({
      intent: `Inspect active incidents and manifest status for: ${prompt}`,
      requiredCaps: ["triage", "incident"],
    });
  }

  return tasks;
}
