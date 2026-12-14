/**
 * Structured execution trace recorder for observable browser execution.
 * Strips secrets and redacts sly_data values automatically.
 */

import { redactSlyData } from "./privacy.js";

export class TraceCollector {
  constructor() {
    this.events = [];
    this.edges = [];
    this.consentDecisions = [];
    this.receipts = [];
  }

  addEvent(type, detail = {}) {
    const safeDetail = { ...detail };
    if ("slyData" in safeDetail) {
      safeDetail.slyData = redactSlyData(safeDetail.slyData);
    }
    if ("apiKey" in safeDetail) {
      delete safeDetail.apiKey;
    }
    if ("authorization" in safeDetail) {
      delete safeDetail.authorization;
    }
    const entry = {
      seq: this.events.length + 1,
      timestamp: new Date().toISOString(),
      type,
      ...safeDetail,
    };
    this.events.push(entry);
    return entry;
  }

  addEdge({ from, to, network, kind, score, breakdown, status, durationMs, errorCode }) {
    const edge = {
      seq: this.edges.length + 1,
      from,
      to,
      network,
      kind,
      score: score ?? null,
      breakdown: breakdown ?? null,
      status,
      durationMs: durationMs ?? 0,
      errorCode: errorCode ?? null,
    };
    this.edges.push(edge);
    return edge;
  }

  addConsent({ origin, networkName, purpose, approved }) {
    const record = {
      timestamp: new Date().toISOString(),
      origin,
      networkName,
      purpose,
      approved: Boolean(approved),
    };
    this.consentDecisions.push(record);
    this.addEvent("consent", record);
    return record;
  }

  addReceipt(receipt) {
    this.receipts.push(receipt);
    this.addEvent("action_receipt", { receipt });
    return receipt;
  }

  toJSON() {
    return {
      events: [...this.events],
      edges: [...this.edges],
      consentDecisions: [...this.consentDecisions],
      receipts: [...this.receipts],
    };
  }
}
