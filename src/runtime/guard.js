/**
 * Active-stack cycle detection and finite execution budget guard.
 * Distinguishes true recursive cycles (same agent + same normalized intent on active stack)
 * from valid DAG diamond reuse across sibling branches or distinct sub-queries.
 */

export const GuardErrorCodes = {
  CYCLE_DETECTED: "CYCLE_DETECTED",
  REENTRY_CAP_EXCEEDED: "REENTRY_CAP_EXCEEDED",
  DEPTH_LIMIT_EXCEEDED: "DEPTH_LIMIT_EXCEEDED",
  INVOCATION_BUDGET_EXCEEDED: "INVOCATION_BUDGET_EXCEEDED",
  PEER_HOP_BUDGET_EXCEEDED: "PEER_HOP_BUDGET_EXCEEDED",
  TIMEOUT_EXCEEDED: "TIMEOUT_EXCEEDED",
};

/**
 * Compute deterministic FNV-1a 32-bit digest for normalized intent text.
 *
 * @param {string} text
 * @returns {string}
 */
export function hashIntent(text) {
  const normalized = String(text ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export class ExecutionGuard {
  /**
   * @param {{
   *   maxDepth?: number,
   *   maxInvocations?: number,
   *   maxPeerHops?: number,
   *   maxExecutionMs?: number,
   *   maxSameAgentReentry?: number,
   *   nowFn?: () => number
   * }} [options]
   */
  constructor(options = {}) {
    this.maxDepth = Number.isFinite(options.maxDepth) ? options.maxDepth : 6;
    this.maxInvocations = Number.isFinite(options.maxInvocations) ? options.maxInvocations : 20;
    this.maxPeerHops = Number.isFinite(options.maxPeerHops) ? options.maxPeerHops : 4;
    this.maxExecutionMs = Number.isFinite(options.maxExecutionMs) ? options.maxExecutionMs : 90000;
    this.maxSameAgentReentry = Number.isFinite(options.maxSameAgentReentry)
      ? options.maxSameAgentReentry
      : 3;
    this.now = typeof options.nowFn === "function" ? options.nowFn : () => Date.now();

    this.startedAtMs = this.now();
    this.pausedMs = 0;
    this.invocations = 0;
    this.peerHops = 0;
    this.agentHits = new Map();
  }

  /**
   * Record user-consent or action-confirmation wait time so interactive prompts
   * do not count against the execution timeout budget.
   *
   * @param {number} durationMs
   */
  recordPause(durationMs) {
    if (Number.isFinite(durationMs) && durationMs > 0) {
      this.pausedMs += durationMs;
    }
  }

  remainingMs() {
    const left = Math.floor(this.maxExecutionMs - this.elapsedActiveMs());
    if (left <= 0) {
      throw Object.assign(new Error("Active execution time exhausted."), {
        code: GuardErrorCodes.TIMEOUT_EXCEEDED,
      });
    }
    return left;
  }

  elapsedActiveMs() {
    return Math.max(0, this.now() - this.startedAtMs - this.pausedMs);
  }

  /**
   * Build canonical active-stack key for cycle checks.
   */
  static frameKey(origin, networkName, agentName, intentText) {
    return `${origin || "local"}|${networkName || "default"}|${agentName}|${hashIntent(intentText)}`;
  }

  /**
   * Check budgets and active stack before entering a frame.
   * Returns `{ ok: true, frameKey, nextStack }` or `{ ok: false, code, message }`.
   *
   * @param {{
   *   origin: string,
   *   networkName: string,
   *   agentName: string,
   *   intentText: string,
   *   depth: number,
   *   isPeerHop?: boolean,
   *   activeStack?: Set<string>
   * }} params
   */
  tryEnter(params) {
    const {
      origin,
      networkName,
      agentName,
      intentText,
      depth,
      isPeerHop = false,
      activeStack = new Set(),
    } = params;

    if (this.elapsedActiveMs() >= this.maxExecutionMs) {
      return {
        ok: false,
        code: GuardErrorCodes.TIMEOUT_EXCEEDED,
        message: `Execution exceeded active budget of ${this.maxExecutionMs}ms.`,
      };
    }

    if (depth > this.maxDepth) {
      return {
        ok: false,
        code: GuardErrorCodes.DEPTH_LIMIT_EXCEEDED,
        message: `Composition depth ${depth} exceeds maxDepth ${this.maxDepth}.`,
      };
    }

    if (this.invocations >= this.maxInvocations) {
      return {
        ok: false,
        code: GuardErrorCodes.INVOCATION_BUDGET_EXCEEDED,
        message: `Invocation budget ${this.maxInvocations} exhausted.`,
      };
    }

    if (isPeerHop && this.peerHops >= this.maxPeerHops) {
      return {
        ok: false,
        code: GuardErrorCodes.PEER_HOP_BUDGET_EXCEEDED,
        message: `Peer hop budget ${this.maxPeerHops} exhausted.`,
      };
    }

    const frameKey = ExecutionGuard.frameKey(origin, networkName, agentName, intentText);
    if (activeStack.has(frameKey)) {
      return {
        ok: false,
        code: GuardErrorCodes.CYCLE_DETECTED,
        message: `Active cycle detected for ${networkName}/${agentName} with repeating intent.`,
      };
    }

    const agentIdentity = `${origin || "local"}|${networkName || "default"}|${agentName}`;
    const priorHits = this.agentHits.get(agentIdentity) || 0;
    if (priorHits >= this.maxSameAgentReentry) {
      return {
        ok: false,
        code: GuardErrorCodes.REENTRY_CAP_EXCEEDED,
        message: `Agent ${agentName} reached per-run re-entry cap (${this.maxSameAgentReentry}).`,
      };
    }

    this.invocations += 1;
    if (isPeerHop) {
      this.peerHops += 1;
    }
    this.agentHits.set(agentIdentity, priorHits + 1);

    const nextStack = new Set(activeStack);
    nextStack.add(frameKey);

    return {
      ok: true,
      frameKey,
      nextStack,
      snapshot: this.snapshot(),
    };
  }

  snapshot() {
    return {
      invocations: this.invocations,
      maxInvocations: this.maxInvocations,
      peerHops: this.peerHops,
      maxPeerHops: this.maxPeerHops,
      elapsedActiveMs: this.elapsedActiveMs(),
      maxExecutionMs: this.maxExecutionMs,
      pausedMs: this.pausedMs,
    };
  }
}
