import { SiteActionRegistry } from "./src/runtime/actions.js";
import { AgenticRelayEngine } from "./src/runtime/engine.js";

import { isAllowedWebOrigin } from "./src/runtime/validator.js";
const peerInput = document.getElementById("peer-url");
const downloadTrace = document.getElementById("download-trace");
let traceFile;
downloadTrace.addEventListener("click", () => {
  const url = URL.createObjectURL(new Blob([JSON.stringify(traceFile, null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.download = "relay-trace.json";
  link.href = url;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

const BYOK_STORAGE_KEY = "agentic_relay_byok_profile_v1";

const elements = {
  modePill: document.getElementById("mode-pill"),
  openSettingsBtn: document.getElementById("open-settings-btn"),
  resetStateBtn: document.getElementById("reset-state-btn"),
  presetRow: document.getElementById("preset-row"),
  dispatchForm: document.getElementById("dispatch-form"),
  networkSelect: document.getElementById("network-select"),
  promptInput: document.getElementById("prompt-input"),
  simulateCycleCheckbox: document.getElementById("simulate-cycle-checkbox"),
  runBtn: document.getElementById("run-btn"),
  responseStatus: document.getElementById("response-status"),
  responseOutput: document.getElementById("response-output"),
  incidentsView: document.getElementById("incidents-view"),
  budgetBar: document.getElementById("budget-bar"),
  traceEdges: document.getElementById("trace-edges"),
  traceEvents: document.getElementById("trace-events"),
  conformanceView: document.getElementById("conformance-view"),
  settingsDialog: document.getElementById("settings-dialog"),
  settingsForm: document.getElementById("settings-form"),
  byokUrl: document.getElementById("byok-url"),
  byokModel: document.getElementById("byok-model"),
  byokKey: document.getElementById("byok-key"),
  deleteKeyBtn: document.getElementById("delete-key-btn"),
  cancelSettingsBtn: document.getElementById("cancel-settings-btn"),
  consentDialog: document.getElementById("consent-dialog"),
  consentTitle: document.getElementById("consent-title"),
  consentBody: document.getElementById("consent-body"),
  consentPayload: document.getElementById("consent-payload"),
  consentApproveBtn: document.getElementById("consent-approve-btn"),
  consentDenyBtn: document.getElementById("consent-deny-btn"),
};

let engine = null;
let actionRegistry = null;

function loadByokProfile() {
  try {
    const raw = localStorage.getItem(BYOK_STORAGE_KEY);
    return raw ? JSON.parse(raw) : { baseUrl: "https://openrouter.ai/api/v1", model: "openai/gpt-4o-mini", apiKey: "" };
  } catch {
    return { baseUrl: "https://openrouter.ai/api/v1", model: "openai/gpt-4o-mini", apiKey: "" };
  }
}

function saveByokProfile(profile) {
  localStorage.setItem(BYOK_STORAGE_KEY, JSON.stringify(profile));
  syncByokPill();
}

function clearByokProfile() {
  localStorage.removeItem(BYOK_STORAGE_KEY);
  syncByokPill();
}

function syncByokPill() {
  const profile = loadByokProfile();
  if (profile.apiKey && profile.apiKey.trim().length > 0) {
    elements.modePill.textContent = `BYOK Active (${profile.model || "custom"})`;
    elements.modePill.className = "pill pill-byok";
  } else {
    elements.modePill.textContent = "Local rules";
    elements.modePill.className = "pill pill-offline";
  }
}

function askUserConsent({ title, body, payload }) {
  return new Promise((resolve) => {
    elements.consentTitle.textContent = title;
    elements.consentBody.textContent = body;
    elements.consentPayload.textContent = JSON.stringify(payload, null, 2);

    const cleanup = () => {
      elements.consentApproveBtn.removeEventListener("click", onApprove);
      elements.consentDenyBtn.removeEventListener("click", onDeny);
      elements.consentDialog.removeEventListener("cancel", onDeny);
      if (elements.consentDialog.open) {
        elements.consentDialog.close();
      }
    };

    const onApprove = () => {
      cleanup();
      resolve(true);
    };
    const onDeny = () => {
      cleanup();
      resolve(false);
    };

    elements.consentApproveBtn.addEventListener("click", onApprove);
    elements.consentDenyBtn.addEventListener("click", onDeny);
    elements.consentDialog.addEventListener("cancel", onDeny);
    elements.consentDialog.showModal();
  });
}

function renderSiteState() {
  if (!actionRegistry) {
    return;
  }
  const cards = actionRegistry.state.incidents.map((inc) => {
    const patchNote = inc.stagedPatch
      ? ` | patch=${inc.stagedPatch.strategy} (${inc.stagedPatch.trafficPercent}%)`
      : "";
    return `<div class="state-card"><strong>${inc.id}</strong> (${inc.service})<br/>severity=${inc.severity}, p95=${inc.latencyP95Ms}ms, status=${inc.status}${patchNote}</div>`;
  });
  for (const r of actionRegistry.state.dispatches) {
    cards.push(
      `<div class="state-card"><strong>Receipt ${r.receiptId}</strong>: incident=${r.incidentId}, region=${r.targetRegion}, clearance=${r.clearanceUsed}</div>`
    );
  }
  elements.incidentsView.innerHTML = cards.join("");
}

function escapeText(value) {
  const node = document.createElement("span");
  node.textContent = String(value);
  return node.innerHTML;
}

function renderTrace(result) {
  traceFile = { budget: result.budget, ...result.trace };
  downloadTrace.disabled = !result.trace?.events?.length;
  const budget = result.budget || { invocations: 0, peerHops: 0, elapsedActiveMs: 0 };
  elements.budgetBar.innerHTML = [
    `<span>Invocations: ${budget.invocations}/${budget.maxInvocations || "-"}</span>`,
    `<span>Peer Hops: ${budget.peerHops}/${budget.maxPeerHops || "-"}</span>`,
    `<span>Active Time: ${budget.elapsedActiveMs}ms</span>`,
  ].join("");

  const edges = result.trace?.edges || [];
  if (edges.length === 0) {
    elements.traceEdges.innerHTML = `<p class="muted">No routed edges recorded.</p>`;
  } else {
    elements.traceEdges.innerHTML = edges
      .map((edge) => {
        const scorePart = edge.score !== null ? ` | score=${edge.score}` : "";
        const errPart = edge.errorCode ? ` | code=${edge.errorCode}` : "";
        const bdPart = edge.breakdown
          ? `<br/><code>match=${edge.breakdown.match}, trust=${edge.breakdown.effectiveTrust}, latFactor=${edge.breakdown.latencyFactor}</code>`
          : "";
        return `<div class="trace-item"><strong>${escapeText(edge.from)} &rarr; ${escapeText(edge.to)}</strong> [${edge.kind}, ${edge.status}${scorePart}${errPart}]${bdPart}</div>`;
      })
      .join("");
  }

  const events = result.trace?.events || [];
  if (events.length === 0) {
    elements.traceEvents.innerHTML = `<p class="muted">No trace events recorded.</p>`;
  } else {
    elements.traceEvents.innerHTML = events
      .map(
        (ev) =>
          `<div class="trace-item"><code>#${ev.seq} ${escapeText(ev.type)}</code> ${escapeText(JSON.stringify({
            agent: ev.agentName || ev.toolName || ev.networkName || undefined,
            status: ev.status || undefined,
            approved: ev.approved,
            slyData: ev.slyData,
            error: ev.error,
          }))}</div>`
      )
      .join("");
  }
}

async function bootRuntime() {
  const [manifestRes, linksRes] = await Promise.all([
    fetch("./agent-manifest.json"),
    fetch("./links.json"),
  ]);
  const manifest = await manifestRes.json();
  const links = await linksRes.json();

  const networks = {};
  for (const entry of manifest.networks || []) {
    if (new URL(entry.hocon, location.href).origin !== location.origin) throw new Error("Expected a bundled definition.");
    const netRes = await fetch(entry.hocon, { redirect: "error" });
    networks[entry.name] = await netRes.json();
  }

  links.networks.relay_dispatch.compliance_peer = loadByokProfile().peerUrl || "./compliance_desk";
  actionRegistry = new SiteActionRegistry({ manifest, links });
  engine = new AgenticRelayEngine({
    baseUrl: window.location.href,
    manifest,
    networks,
    links,
    actionRegistry,
    onConsent: (req) =>
      askUserConsent({
        title: "Allow this peer review?",
        body: `Allow ${req.callerOrigin} to load '${req.networkName}' from ${req.origin}? Your BYOK key will not be sent to the peer.`,
        payload: req,
      }),
    onConfirmWrite: (req) =>
      askUserConsent({
        title: "Stage this traffic shift?",
        body: "Only the sample incident in this tab will change. Reset State clears the patch.",
        payload: req,
      }),
    onConfirmIrreversible: (req) =>
      askUserConsent({
        title: "Confirm a local dispatch",
        body: `This creates a dispatch receipt in the simulation. Check the incident ID and region.`,
        payload: req,
      }),
  });

  const report = engine.validateAll();
  if (report.valid) {
    elements.conformanceView.className = "conformance-box";
    elements.conformanceView.textContent = `Both bundled networks passed local schema and graph checks.`;
  } else {
    elements.conformanceView.className = "conformance-box invalid";
    elements.conformanceView.textContent = `Validation failed: ${report.manifest.errors.concat(report.links.errors).join("; ")}`;
  }

  renderSiteState();
  syncByokPill();
}

elements.presetRow.addEventListener("click", (event) => {
  const btn = event.target.closest(".preset-btn");
  if (!btn) {
    return;
  }
  elements.promptInput.value = btn.dataset.prompt || "";
});

elements.dispatchForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!engine) {
    return;
  }
  const prompt = elements.promptInput.value.trim();
  if (!prompt) {
    return;
  }
  elements.runBtn.disabled = elements.resetStateBtn.disabled = elements.openSettingsBtn.disabled = true;
  try {
    elements.responseStatus.textContent = "Running agent network...";
    elements.responseStatus.className = "status-line";

    const byok = loadByokProfile();
    const result = await engine.run({
      networkName: elements.networkSelect.value,
      prompt,
      slyData: {
        audit_ticket_id: "AUD-2026-402",
        session_trace_id: "sess-local-01",
        internal_api_token: "secret-caller-token-do-not-leak",
      },
      byok: byok.apiKey ? byok : null,
      simulateCycle: elements.simulateCycleCheckbox.checked,
    });

    if (result.ok) {
      elements.responseStatus.textContent = `Completed (${result.mode})`;
      elements.responseStatus.className = "status-line status-ok";
      elements.responseOutput.textContent = result.answer;
    } else {
      elements.responseStatus.textContent = `Stopped (${result.code || "ERROR"})`;
      elements.responseStatus.className = "status-line status-err";
      elements.responseOutput.textContent = result.error;
    }

    renderTrace(result);
    renderSiteState();
  } catch (err) {
    elements.responseStatus.textContent = "Request stopped.";
    elements.responseOutput.textContent = err.message;
  } finally {
    elements.runBtn.disabled = elements.resetStateBtn.disabled = elements.openSettingsBtn.disabled = false;
  }
});

elements.openSettingsBtn.addEventListener("click", () => {
  const profile = loadByokProfile();
  elements.byokUrl.value = profile.baseUrl || "https://openrouter.ai/api/v1";
  elements.byokModel.value = profile.model || "openai/gpt-4o-mini";
  elements.byokKey.value = profile.apiKey || "";
  peerInput.value = profile.peerUrl || "";
  elements.settingsDialog.showModal();
});

elements.cancelSettingsBtn.addEventListener("click", () => {
  elements.settingsDialog.close();
});

elements.deleteKeyBtn.addEventListener("click", () => {
  clearByokProfile();
  engine.links.networks.relay_dispatch.compliance_peer = "./compliance_desk";
  elements.byokKey.value = "";
  elements.settingsDialog.close();
});

for (const input of [elements.byokUrl, peerInput, elements.byokModel]) {
  input.addEventListener("input", () => input.setCustomValidity(""));
}
elements.settingsForm.addEventListener("submit", (event) => {
  const peerUrl = peerInput.value.trim();
  for (const input of [elements.byokUrl, peerInput]) {
    if ((input.value || (input === elements.byokUrl && elements.byokKey.value))
        && (!isAllowedWebOrigin(input.value) || /[?#]/.test(input.value))) {
      event.preventDefault();
      input.setCustomValidity("Use HTTPS or a local development URL without query parameters.");
      input.reportValidity();
      return;
    }
  }
  if (elements.byokKey.value.trim() && !elements.byokModel.value.trim()) {
    event.preventDefault();
    elements.byokModel.setCustomValidity("Enter the model name.");
    elements.byokModel.reportValidity();
    return;
  }
  engine.links.networks.relay_dispatch.compliance_peer = peerUrl || "./compliance_desk";
  saveByokProfile({
    peerUrl,
    baseUrl: elements.byokUrl.value.trim(),
    model: elements.byokModel.value.trim(),
    apiKey: elements.byokKey.value.trim(),
  });
});

elements.resetStateBtn.addEventListener("click", async () => {
  await bootRuntime();
  renderTrace({});
  elements.responseStatus.textContent = "State reset.";
  elements.responseStatus.className = "status-line";
  elements.responseOutput.textContent = "Run a scenario above to see multi-agent routing and execution output.";
  elements.traceEdges.innerHTML = `<p class="muted">No edges recorded yet.</p>`;
  elements.traceEvents.innerHTML = `<p class="muted">No events recorded yet.</p>`;
});

bootRuntime().catch((err) => {
  elements.conformanceView.className = "conformance-box invalid";
  elements.conformanceView.textContent = `Boot error: ${err.message}`;
});
