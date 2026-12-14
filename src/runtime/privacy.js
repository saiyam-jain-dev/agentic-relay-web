/**
 * Private context (`sly_data`) boundary filtering and redaction helpers.
 * Enforces deny-by-default across agent and peer-network boundaries.
 */

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Redact all values in a sly_data map while keeping keys visible for trace inspection.
 *
 * @param {Record<string, unknown> | null | undefined} slyData
 * @returns {Record<string, string>}
 */
export function redactSlyData(slyData) {
  if (!isPlainObject(slyData)) {
    return {};
  }
  const redacted = {};
  for (const key of Object.keys(slyData)) {
    redacted[key] = "<redacted>";
  }
  return redacted;
}

/**
 * Filter a sly_data object using Neuro SAN allow rules:
 * - true: allow all own keys with non-nullish values
 * - string[]: allow listed keys
 * - Record<string, boolean | string>: allow or rename keys
 * - anything else: deny all
 *
 * @param {Record<string, unknown> | null | undefined} slyData
 * @param {unknown} allowRule
 * @returns {Record<string, unknown>}
 */
export function filterSlyData(slyData, allowRule) {
  if (!isPlainObject(slyData)) {
    return {};
  }
  if (allowRule === true) {
    const out = {};
    for (const [k, v] of Object.entries(slyData)) {
      if (v !== null && v !== undefined) {
        out[k] = v;
      }
    }
    return out;
  }

  let pairs;
  if (Array.isArray(allowRule)) {
    pairs = allowRule
      .filter((item) => typeof item === "string" && item.length > 0)
      .map((item) => [item, true]);
  } else if (isPlainObject(allowRule)) {
    pairs = Object.entries(allowRule);
  } else {
    return {};
  }

  const entries = [];
  for (const [sourceKey, targetRule] of pairs) {
    if (!Object.prototype.hasOwnProperty.call(slyData, sourceKey)) {
      continue;
    }
    const value = slyData[sourceKey];
    if (value === null || value === undefined) {
      continue;
    }
    if (targetRule === true) {
      entries.push([sourceKey, value]);
    } else if (typeof targetRule === "string" && targetRule.length > 0) {
      entries.push([targetRule, value]);
    }
  }
  return Object.fromEntries(entries);
}

export function allowedDownstreamSly(agentSpec) {
  const allow = agentSpec?.allow;
  if (!isPlainObject(allow)) {
    return null;
  }
  const toDownstream = allow.to_downstream;
  if (isPlainObject(toDownstream) && Object.prototype.hasOwnProperty.call(toDownstream, "sly_data")) {
    return toDownstream.sly_data;
  }
  return allow.sly_data ?? null;
}

export function allowedUpstreamSly(agentSpec) {
  return agentSpec?.allow?.to_upstream?.sly_data ?? null;
}

export function allowedFromDownstreamSly(agentSpec) {
  return agentSpec?.allow?.from_downstream?.sly_data ?? null;
}
