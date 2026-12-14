/**
 * Capability-weighted DAG task router with exponential trust and latency decay.
 */

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "before",
  "by",
  "for",
  "from",
  "in",
  "into",
  "is",
  "it",
  "of",
  "on",
  "or",
  "the",
  "to",
  "with",
]);

export function tokenize(text) {
  const words = String(text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, " ")
    .split(/\s+/)
    .filter((token) => token.length > 1 && !STOP_WORDS.has(token));
  return new Set(words);
}

export function jaccardSimilarity(setA, setB) {
  if (setA.size === 0 && setB.size === 0) {
    return 0;
  }
  let intersection = 0;
  for (const item of setA) {
    if (setB.has(item)) {
      intersection += 1;
    }
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function overlapRatio(requiredList, candidateList) {
  if (!Array.isArray(requiredList) || requiredList.length === 0) {
    return 0;
  }
  const candidateSet = new Set((candidateList || []).map((c) => String(c).toLowerCase()));
  let hits = 0;
  for (const item of requiredList) {
    if (candidateSet.has(String(item).toLowerCase())) {
      hits += 1;
    }
  }
  return hits / requiredList.length;
}

export class CapabilityRouter {
  /**
   * @param {{
   *   baselineTrust?: number,
   *   trustAlpha?: number,
   *   trustDecayPerSec?: number,
   *   latencyAlpha?: number,
   *   latencyDecay?: number,
   *   nowFn?: () => number
   * }} [options]
   */
  constructor(options = {}) {
    this.baselineTrust = options.baselineTrust ?? 0.75;
    this.trustAlpha = options.trustAlpha ?? 0.35;
    this.trustDecayPerSec = options.trustDecayPerSec ?? 0.01;
    this.latencyAlpha = options.latencyAlpha ?? 0.3;
    this.latencyDecay = options.latencyDecay ?? 0.12;
    this.now = typeof options.nowFn === "function" ? options.nowFn : () => Date.now();
    this.stats = new Map();
  }

  getNodeState(nodeId) {
    if (!this.stats.has(nodeId)) {
      this.stats.set(nodeId, {
        trustScore: this.baselineTrust,
        ewmaLatencyMs: 120,
        lastUpdatedAt: this.now(),
        successes: 0,
        failures: 0,
      });
    }
    return this.stats.get(nodeId);
  }

  /**
   * Update trust and latency EWMA from an observed execution outcome.
   *
   * @param {string} nodeId
   * @param {"success" | "partial" | "failure" | "unknown_outcome"} outcome
   * @param {number} latencyMs
   */
  recordOutcome(nodeId, outcome, latencyMs) {
    const state = this.getNodeState(nodeId);
    const reward = outcome === "success" ? 1.0 : outcome === "partial" ? 0.35 : 0.0;
    state.trustScore = (1 - this.trustAlpha) * state.trustScore + this.trustAlpha * reward;
    if (Number.isFinite(latencyMs) && latencyMs >= 0) {
      state.ewmaLatencyMs =
        (1 - this.latencyAlpha) * state.ewmaLatencyMs + this.latencyAlpha * latencyMs;
    }
    state.lastUpdatedAt = this.now();
    if (outcome === "success") {
      state.successes += 1;
    } else if (outcome === "failure" || outcome === "unknown_outcome") {
      state.failures += 1;
    }
  }

  /**
   * Compute effective trust after exponential relaxation toward baseline over idle time.
   */
  effectiveTrust(nodeId) {
    const state = this.getNodeState(nodeId);
    const idleSec = Math.max(0, (this.now() - state.lastUpdatedAt) / 1000);
    return (
      this.baselineTrust +
      (state.trustScore - this.baselineTrust) * Math.exp(-this.trustDecayPerSec * idleSec)
    );
  }

  /**
   * Score a single candidate against a subtask query.
   *
   * @param {{ text: string, requiredCaps?: string[], inputKeys?: string[] }} query
   * @param {{
   *   id: string,
   *   description?: string,
   *   capabilities?: string[],
   *   schemaKeys?: string[],
   *   cyclePenalty?: number
   * }} candidate
   */
  scoreCandidate(query, candidate) {
    const queryTokens = tokenize(query.text);
    const candText = `${candidate.id} ${candidate.description || ""} ${(candidate.capabilities || []).join(" ")}`;
    const candTokens = tokenize(candText);

    const lexical = jaccardSimilarity(queryTokens, candTokens);
    const capOverlap = query.requiredCaps?.length
      ? overlapRatio(query.requiredCaps, candidate.capabilities)
      : overlapRatio([...queryTokens], candidate.capabilities);
    const schemaScore = query.inputKeys?.length
      ? overlapRatio(query.inputKeys, candidate.schemaKeys)
      : 0.5;

    const match = 0.6 * lexical + 0.25 * capOverlap + 0.15 * schemaScore;
    const trust = this.effectiveTrust(candidate.id);
    const state = this.getNodeState(candidate.id);
    const latencyFactor = Math.exp(-this.latencyDecay * (state.ewmaLatencyMs / 1000));
    const penalty = candidate.cyclePenalty ?? 0;

    const score = (0.7 * match + 0.3 * trust) * latencyFactor - penalty;

    return {
      id: candidate.id,
      score: Number(score.toFixed(4)),
      breakdown: {
        match: Number(match.toFixed(4)),
        lexical: Number(lexical.toFixed(4)),
        capOverlap: Number(capOverlap.toFixed(4)),
        schemaScore: Number(schemaScore.toFixed(4)),
        effectiveTrust: Number(trust.toFixed(4)),
        ewmaLatencyMs: Math.round(state.ewmaLatencyMs),
        latencyFactor: Number(latencyFactor.toFixed(4)),
        penalty,
      },
    };
  }

  /**
   * Rank candidates descending by score; ties preserve declaration order.
   */
  rank(query, candidates) {
    return candidates
      .map((candidate, index) => ({
        index,
        candidate,
        ...this.scoreCandidate(query, candidate),
      }))
      .sort((a, b) => {
        if (b.score !== a.score) {
          return b.score - a.score;
        }
        return a.index - b.index;
      });
  }
}
