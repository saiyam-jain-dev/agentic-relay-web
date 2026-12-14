import { SiteActionRegistry } from "/src/runtime/actions.js";
import { AgenticRelayEngine } from "/src/runtime/engine.js";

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
    elements.modePill.textContent = "Offline Deterministic Mode";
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

function renderTrace(result) {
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
        return `<div class="trace-item"><strong>${edge.from} -> ${edge.to}</strong> [${edge.kind}, ${edge.status}${scorePart}${errPart}]${bdPart}</div>`;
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
          `<div class="trace-item"><code>#${ev.seq} ${ev.type}</code> ${JSON.stringify({
            agent: ev.agentName || ev.toolName || ev.networkName || undefined,
            status: ev.status || undefined,
            approved: ev.approved,
            slyData: ev.slyData,
            error: ev.error,
          })}</div>`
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
    const netRes = await fetch(entry.hocon);
    networks[entry.name] = await netRes.json();
  }

  actionRegistry = new SiteActionRegistry({ manifest, links });
  engine = new AgenticRelayEngine({
    baseUrl: window.location.href,
    manifest,
    networks,
    links,
    actionRegistry,
    onConsent: (req) =>
      askUserConsent({
        title: "Third-Party / Peer Network Consent",
        body: `Allow ${req.callerOrigin} to load '${req.networkName}' from ${req.origin}? Your BYOK key will not be sent to the peer.`,
        payload: req,
      }),
    onConfirmIrreversible: (req) =>
      askUserConsent({
        title: "Confirm Irreversible Site Action",
        body: `The agent proposed irreversible action '${req.toolName}'. Review arguments before executing:`,
        payload: req,
      }),
  });

  const report = engine.validateAll();
  if (report.valid) {
    const names = Object.keys(report.networks).join(", ");
    elements.conformanceView.className = "conformance-box";
    elements.conformanceView.textContent = `Valid MVP Profile 0.3 bundle: networks [${names}] passed schema and graph checks.`;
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
  elements.runBtn.disabled = true;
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
  elements.runBtn.disabled = false;
});

elements.openSettingsBtn.addEventListener("click", () => {
  const profile = loadByokProfile();
  elements.byokUrl.value = profile.baseUrl || "https://openrouter.ai/api/v1";
  elements.byokModel.value = profile.model || "openai/gpt-4o-mini";
  elements.byokKey.value = profile.apiKey || "";
  elements.settingsDialog.showModal();
});

elements.cancelSettingsBtn.addEventListener("click", () => {
  elements.settingsDialog.close();
});

elements.deleteKeyBtn.addEventListener("click", () => {
  clearByokProfile();
  elements.byokKey.value = "";
  elements.settingsDialog.close();
});

elements.settingsForm.addEventListener("submit", () => {
  saveByokProfile({
    baseUrl: elements.byokUrl.value.trim(),
    model: elements.byokModel.value.trim(),
    apiKey: elements.byokKey.value.trim(),
  });
});

elements.resetStateBtn.addEventListener("click", async () => {
  await bootRuntime();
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
