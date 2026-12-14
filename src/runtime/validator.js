/**
 * Schema and graph conformance validator for Open Agentic Web MVP Profile 0.3
 * manifests, links maps, and resolved Neuro SAN .network.json definitions.
 */

const DEFAULT_KEYS = [
  "llm_config",
  "verbose",
  "max_steps",
  "max_iterations",
  "max_execution_seconds",
  "max_attempts",
];

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function deepClone(value) {
  return typeof structuredClone === "function"
    ? structuredClone(value)
    : JSON.parse(JSON.stringify(value));
}

function deepMerge(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return deepClone(override);
  }
  const merged = deepClone(base);
  for (const [k, v] of Object.entries(override)) {
    if (isPlainObject(v) && isPlainObject(merged[k])) {
      merged[k] = deepMerge(merged[k], v);
    } else {
      merged[k] = deepClone(v);
    }
  }
  return merged;
}

function walkReplace(node, replacer) {
  if (Array.isArray(node)) {
    return node.map((item) => walkReplace(item, replacer));
  }
  if (isPlainObject(node)) {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      out[k] = walkReplace(v, replacer);
    }
    return out;
  }
  return replacer(node);
}

/**
 * Expand commondefs replacement_strings/replacement_values and push top-level defaults down.
 */
export function filterConfig(rawConfig) {
  if (!isPlainObject(rawConfig)) {
    return {};
  }
  let config = deepClone(rawConfig);
  const commondefs = isPlainObject(config.commondefs) ? config.commondefs : {};
  const strings = isPlainObject(commondefs.replacement_strings)
    ? commondefs.replacement_strings
    : {};
  const values = isPlainObject(commondefs.replacement_values)
    ? commondefs.replacement_values
    : {};

  config = walkReplace(config, (val) => {
    if (typeof val !== "string") {
      return val;
    }
    if (Object.prototype.hasOwnProperty.call(values, val)) {
      return deepClone(values[val]);
    }
    return val.replace(/\{([A-Za-z0-9_]+)\}/g, (match, key) =>
      Object.prototype.hasOwnProperty.call(strings, key) ? String(strings[key]) : match
    );
  });

  const tools = Array.isArray(config.tools) ? config.tools : [];
  for (const agent of tools) {
    if (!isPlainObject(agent)) {
      continue;
    }
    for (const key of DEFAULT_KEYS) {
      if (key in config) {
        if (isPlainObject(config[key]) && isPlainObject(agent[key])) {
          agent[key] = deepMerge(config[key], agent[key]);
        } else if (!(key in agent)) {
          agent[key] = deepClone(config[key]);
        }
      }
    }
    if (typeof agent.name === "string") {
      agent.name = agent.name.trim();
    }
  }
  return config;
}

export function isExternalAgentRef(ref) {
  if (typeof ref !== "string") {
    return false;
  }
  return /^https?:\/\//i.test(ref) || ref.startsWith("/") || ref.startsWith("./");
}

export function isMcpRef(ref) {
  if (isPlainObject(ref)) {
    return typeof ref.url === "string";
  }
  if (typeof ref !== "string" || !/^https?:\/\//i.test(ref)) {
    return false;
  }
  try {
    const parsed = new URL(ref);
    const hostParts = parsed.hostname.toLowerCase().split(".");
    const pathParts = parsed.pathname
      .split("/")
      .filter(Boolean)
      .map((s) => s.toLowerCase());
    return hostParts.includes("mcp") || pathParts.includes("mcp");
  } catch {
    return false;
  }
}

export function isAllowedWebOrigin(urlString) {
  try {
    const parsed = new URL(urlString);
    if (parsed.username || parsed.password) return false;
    if (parsed.protocol === "https:") {
      return true;
    }
    if (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export class AgentNetwork {
  constructor(rawConfig, name, links = {}) {
    this.config = filterConfig(rawConfig);
    this.name = name || "unnamed_network";
    this.linkSlots = new Set(
      isPlainObject(this.config.link_slots) ? Object.keys(this.config.link_slots) : []
    );
    this.links = isPlainObject(links) ? { ...links } : {};
    this.specMap = new Map();
    for (const spec of Array.isArray(this.config.tools) ? this.config.tools : []) {
      if (isPlainObject(spec) && typeof spec.name === "string" && spec.name.length > 0) {
        this.specMap.set(spec.name, spec);
      }
    }
  }

  getAgentSpec(name) {
    return this.specMap.get(name) || null;
  }

  findFrontMan(declaredFrontMan) {
    if (declaredFrontMan && this.specMap.has(declaredFrontMan)) {
      return declaredFrontMan;
    }
    const referenced = new Set();
    for (const spec of this.specMap.values()) {
      for (const ref of Array.isArray(spec.tools) ? spec.tools : []) {
        if (typeof ref === "string") {
          referenced.add(ref);
        }
      }
    }
    for (const spec of this.specMap.values()) {
      if (!spec.toolbox && !referenced.has(spec.name)) {
        return spec.name;
      }
    }
    return this.config.tools?.[0]?.name || null;
  }

  classifyTool(ref) {
    if (isMcpRef(ref)) {
      return { kind: "mcp", ref, spec: null };
    }
    if (typeof ref !== "string") {
      return { kind: "invalid", ref, spec: null };
    }
    if (this.linkSlots.has(ref)) {
      return { kind: "link", ref, target: this.links[ref] || null, spec: null };
    }
    if (isExternalAgentRef(ref)) {
      return { kind: "remote", ref, spec: null };
    }
    const spec = this.specMap.get(ref);
    if (!spec) {
      return { kind: "missing", ref, spec: null };
    }
    if (typeof spec.toolbox === "string" && spec.toolbox.length > 0) {
      return { kind: "toolbox", ref, spec };
    }
    return { kind: "local", ref, spec };
  }
}

/**
 * Validate an agent-manifest.json object against MVP Profile 0.3 rules.
 */
export function validateManifest(manifest) {
  const errors = [];
  const warnings = [];

  if (!isPlainObject(manifest)) {
    return { valid: false, errors: ["Manifest root must be a JSON object."], warnings };
  }

  if (!Array.isArray(manifest.networks) || manifest.networks.length === 0) {
    errors.push("Manifest must declare a non-empty 'networks' array.");
  } else {
    const seenNames = new Set();
    for (const entry of manifest.networks) {
      if (!isPlainObject(entry)) {
        errors.push("Each entry in 'networks' must be an object.");
        continue;
      }
      if (typeof entry.name !== "string" || entry.name.trim().length === 0) {
        errors.push("Network entry is missing a non-empty 'name'.");
      } else if (seenNames.has(entry.name)) {
        errors.push(`Duplicate network name '${entry.name}' in manifest.`);
      } else {
        seenNames.add(entry.name);
      }
      if (typeof entry.front_man !== "string" || entry.front_man.trim().length === 0) {
        errors.push(`Network '${entry.name || "?"}' is missing 'front_man'.`);
      }
      if (typeof entry.hocon !== "string" || entry.hocon.trim().length === 0) {
        errors.push(`Network '${entry.name || "?"}' is missing 'hocon' path or URL.`);
      }
    }
  }

  if (manifest.allowed_peers !== undefined) {
    if (!Array.isArray(manifest.allowed_peers)) {
      errors.push("'allowed_peers' must be an array of origin strings.");
    } else {
      for (const peer of manifest.allowed_peers) {
        if (typeof peer !== "string" || !isAllowedWebOrigin(peer)) {
          errors.push(`Peer origin '${String(peer)}' must use https:// or loopback http://.`);
        }
      }
    }
  }

  if (manifest.peer_policy !== undefined) {
    if (!isPlainObject(manifest.peer_policy)) {
      errors.push("'peer_policy' must be an object.");
    } else if (
      manifest.peer_policy.mode &&
      !["closed", "consent_required", "open"].includes(manifest.peer_policy.mode)
    ) {
      errors.push(`Unsupported peer_policy.mode '${manifest.peer_policy.mode}'.`);
    }
  }

  if (manifest.llm_router !== undefined && !isPlainObject(manifest.llm_router)) {
    errors.push("'llm_router' must be an object when present.");
  }

  return { valid: errors.length === 0, errors, warnings };
}

/**
 * Validate a links.json document.
 */
export function validateLinks(linksDoc) {
  const errors = [];
  const warnings = [];
  if (!isPlainObject(linksDoc)) {
    return { valid: false, errors: ["links.json must be a JSON object."], warnings };
  }
  if (typeof linksDoc.version !== "number" || linksDoc.version < 1) {
    errors.push("links.json must declare numeric 'version' >= 1.");
  }
  if (!isPlainObject(linksDoc.networks)) {
    errors.push("links.json must contain a 'networks' object.");
  } else {
    for (const [netName, bindings] of Object.entries(linksDoc.networks)) {
      if (!isPlainObject(bindings)) {
        errors.push(`links.json networks.${netName} must be an object.`);
        continue;
      }
      for (const [slot, target] of Object.entries(bindings)) {
        if (typeof target !== "string" || target.trim().length === 0) {
          errors.push(`links.json networks.${netName}.${slot} must be a non-empty string.`);
        } else if (/^https?:\/\//i.test(target) && !isAllowedWebOrigin(target)) {
          errors.push(`Link target '${target}' must use https:// or loopback http://.`);
        }
      }
    }
  }
  return { valid: errors.length === 0, errors, warnings };
}

function validateSlyRule(rule, label, errors) {
  if (rule === undefined || rule === null || typeof rule === "boolean") {
    return;
  }
  if (Array.isArray(rule)) {
    if (!rule.every((item) => typeof item === "string")) {
      errors.push(`${label} sly_data array must contain only strings.`);
    }
    return;
  }
  if (isPlainObject(rule)) {
    for (const [k, v] of Object.entries(rule)) {
      if (typeof v !== "boolean" && typeof v !== "string") {
        errors.push(`${label} sly_data mapping for '${k}' must be boolean or string.`);
      }
    }
    return;
  }
  errors.push(`${label} sly_data rule must be a boolean, string array, or mapping object.`);
}

/**
 * Validate a resolved Neuro SAN .network.json document against a manifest entry.
 */
export function validateNetwork(rawConfig, options = {}) {
  const errors = [];
  const warnings = [];
  const externals = [];
  const mcps = [];

  if (!isPlainObject(rawConfig)) {
    return {
      valid: false,
      errors: ["Network definition must be a JSON object."],
      warnings,
      externals,
      mcps,
      network: null,
    };
  }

  const tools = rawConfig.tools;
  if (!Array.isArray(tools) || tools.length === 0) {
    errors.push("Network definition must declare a non-empty 'tools' array.");
    return { valid: false, errors, warnings, externals, mcps, network: null };
  }

  const seenNames = new Set();
  for (const agent of tools) {
    if (!isPlainObject(agent) || typeof agent.name !== "string" || agent.name.trim().length === 0) {
      errors.push("Every entry in 'tools' must be an object with a non-empty 'name'.");
      continue;
    }
    const cleanName = agent.name.trim();
    if (seenNames.has(cleanName)) {
      errors.push(`Duplicate agent/tool name '${cleanName}'.`);
    }
    seenNames.add(cleanName);

    if (!agent.toolbox) {
      if (!isPlainObject(agent.function) || typeof agent.function.description !== "string") {
        errors.push(`Agent '${cleanName}' must define function.description.`);
      }
      if (typeof agent.instructions !== "string" || agent.instructions.trim().length === 0) {
        errors.push(`Agent '${cleanName}' must define non-empty instructions.`);
      }
    }

    if (agent.allow !== undefined) {
      if (!isPlainObject(agent.allow)) {
        errors.push(`Agent '${cleanName}' allow block must be an object.`);
      } else {
        validateSlyRule(agent.allow.sly_data, `${cleanName}.allow`, errors);
        validateSlyRule(agent.allow.to_downstream?.sly_data, `${cleanName}.allow.to_downstream`, errors);
        validateSlyRule(agent.allow.to_upstream?.sly_data, `${cleanName}.allow.to_upstream`, errors);
        validateSlyRule(
          agent.allow.from_downstream?.sly_data,
          `${cleanName}.allow.from_downstream`,
          errors
        );
      }
    }
  }

  const network = new AgentNetwork(rawConfig, options.name, options.links);
  const declaredFrontMan = options.frontMan;
  if (declaredFrontMan && !network.getAgentSpec(declaredFrontMan)) {
    errors.push(`Declared front_man '${declaredFrontMan}' does not exist in network tools.`);
  }
  const frontMan = network.findFrontMan(declaredFrontMan);
  if (!frontMan) {
    errors.push("Unable to resolve a front_man entry agent.");
  }

  for (const agent of network.config.tools || []) {
    if (!isPlainObject(agent) || !Array.isArray(agent.tools)) {
      continue;
    }
    for (const ref of agent.tools) {
      const classified = network.classifyTool(ref);
      if (classified.kind === "missing") {
        errors.push(`Agent '${agent.name}' references missing tool '${ref}'.`);
      } else if (classified.kind === "invalid") {
        errors.push(`Agent '${agent.name}' contains invalid tool reference.`);
      } else if (classified.kind === "remote") {
        externals.push(ref);
        if (/^https?:\/\//i.test(ref) && !isAllowedWebOrigin(ref)) {
          errors.push(`External peer URL '${ref}' must use https:// or loopback http://.`);
        }
      } else if (classified.kind === "mcp") {
        const url = typeof ref === "string" ? ref : ref.url;
        mcps.push(url);
        if (!isAllowedWebOrigin(url)) {
          errors.push(`MCP URL '${url}' must use https:// or loopback http://.`);
        }
      } else if (classified.kind === "link" && !classified.target) {
        warnings.push(`Agent '${agent.name}' uses unbound link slot '${ref}'.`);
      }
    }
  }

  // Static cycle warning (spec allows repeated agent calls with distinct state, so warn rather than fail static build).
  const visiting = new Set();
  const visited = new Set();
  const staticCycles = [];
  function dfs(nodeName, trail) {
    if (visiting.has(nodeName)) {
      staticCycles.push([...trail, nodeName].join(" -> "));
      return;
    }
    if (visited.has(nodeName)) {
      return;
    }
    visiting.add(nodeName);
    const spec = network.getAgentSpec(nodeName);
    for (const ref of spec?.tools || []) {
      const c = network.classifyTool(ref);
      if (c.kind === "local") {
        dfs(c.ref, [...trail, nodeName]);
      }
    }
    visiting.delete(nodeName);
    visited.add(nodeName);
  }
  if (frontMan) {
    dfs(frontMan, []);
  }
  for (const cyclePath of staticCycles) {
    warnings.push(`Static graph path revisits an internal agent: ${cyclePath}`);
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    externals,
    mcps,
    frontMan,
    network,
  };
}
