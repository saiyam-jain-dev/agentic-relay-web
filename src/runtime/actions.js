/**
 * Local site action registry implementing MVP Profile 0.3 read/write/irreversible semantics,
 * argument schema checks, user confirmation gating, and unknown-outcome handling.
 */

export class SiteActionRegistry {
  /**
   * @param {{
   *   manifest?: object,
   *   links?: object,
   *   initialState?: object
   * }} [options]
   */
  constructor(options = {}) {
    this.manifest = options.manifest || null;
    this.links = options.links || null;
    this.state = {
      incidents: structuredClone(
        options.initialState?.incidents || [
          {
            id: "INC-402",
            service: "checkout-edge-west",
            severity: "high",
            latencyP95Ms: 840,
            status: "investigating",
            stagedPatch: null,
            dispatched: false,
          },
          {
            id: "INC-409",
            service: "search-indexer",
            severity: "medium",
            latencyP95Ms: 310,
            status: "monitoring",
            stagedPatch: null,
            dispatched: false,
          },
        ]
      ),
      dispatches: [],
      simulateUnknownOutcome: false,
    };

    this.definitions = new Map([
      [
        "inspect_manifest",
        {
          name: "inspect_manifest",
          toolName: "website_inspect_manifest",
          effect: "read",
          description: "Inspect published manifest metadata, peer policy, and network count.",
          schema: {
            type: "object",
            properties: {},
          },
          handler: async () => ({
            brand: this.manifest?.brand || "Agentic Relay Studio",
            networkCount: Array.isArray(this.manifest?.networks) ? this.manifest.networks.length : 0,
            networks: (this.manifest?.networks || []).map((n) => ({
              name: n.name,
              front_man: n.front_man,
            })),
            peerPolicyMode: this.manifest?.peer_policy?.mode || "consent_required",
            allowedPeers: this.manifest?.allowed_peers || [],
          }),
        },
      ],
      [
        "list_incidents",
        {
          name: "list_incidents",
          toolName: "website_list_incidents",
          effect: "read",
          description: "Read current active incidents and staged remediation status.",
          schema: {
            type: "object",
            properties: {
              incidentId: { type: "string" },
            },
          },
          handler: async (args) => {
            if (args?.incidentId) {
              const found = this.state.incidents.find((i) => i.id === args.incidentId);
              return { incidents: found ? [found] : [] };
            }
            return { incidents: this.state.incidents };
          },
        },
      ],
      [
        "stage_patch",
        {
          name: "stage_patch",
          toolName: "website_stage_patch",
          effect: "write",
          description: "Stage a reversible traffic-shift patch for an incident.",
          schema: {
            type: "object",
            required: ["incidentId", "strategy"],
            properties: {
              incidentId: { type: "string" },
              strategy: { type: "string" },
              trafficPercent: { type: "number" },
            },
          },
          handler: async (args) => {
            const incident = this.state.incidents.find((i) => i.id === args.incidentId);
            if (!incident) {
              return { ok: false, error: `Incident ${args.incidentId} not found.` };
            }
            incident.stagedPatch = {
              strategy: args.strategy,
              trafficPercent: Number.isFinite(args.trafficPercent) ? args.trafficPercent : 50,
              stagedAt: new Date().toISOString(),
            };
            incident.status = "patch_staged";
            return {
              ok: true,
              incidentId: incident.id,
              stagedPatch: incident.stagedPatch,
            };
          },
        },
      ],
      [
        "commit_dispatch",
        {
          name: "commit_dispatch",
          toolName: "website_commit_dispatch",
          effect: "irreversible",
          description: "Commit emergency failover dispatch for an incident. Requires visitor confirmation.",
          schema: {
            type: "object",
            required: ["incidentId", "targetRegion"],
            properties: {
              incidentId: { type: "string" },
              targetRegion: { type: "string" },
            },
          },
          slyData: {
            reads: ["compliance_clearance"],
            writes: ["dispatch_receipt"],
          },
          handler: async (args, context = {}) => {
            if (this.state.simulateUnknownOutcome) {
              const err = new Error("Transport disconnected after write initiation.");
              err.unknownOutcome = true;
              throw err;
            }
            const incident = this.state.incidents.find((i) => i.id === args.incidentId);
            if (!incident) {
              return { ok: false, error: `Incident ${args.incidentId} not found.` };
            }
            const receiptId = `DSP-${incident.id}-${this.state.dispatches.length + 1}`;
            const receipt = {
              receiptId,
              incidentId: incident.id,
              targetRegion: args.targetRegion,
              clearanceUsed: Boolean(context?.slyData?.compliance_clearance),
              committedAt: new Date().toISOString(),
            };
            incident.dispatched = true;
            incident.status = "dispatched";
            this.state.dispatches.push(receipt);
            return {
              ok: true,
              receipt,
              sly_data: {
                dispatch_receipt: receiptId,
              },
            };
          },
        },
      ],
    ]);
  }

  getActionByToolName(toolName) {
    for (const def of this.definitions.values()) {
      if (def.toolName === toolName) {
        return def;
      }
    }
    return null;
  }

  validateArguments(def, args) {
    const payload = args && typeof args === "object" && !Array.isArray(args) ? args : {};
    if (payload !== args || Object.keys(payload).some((k) => !Object.hasOwn(def.schema.properties, k))) {
      return { ok: false, error: "Unexpected action arguments." };
    }
    if (payload.trafficPercent !== undefined &&
        (!Number.isFinite(payload.trafficPercent) || payload.trafficPercent < 0 || payload.trafficPercent > 100)) {
      return { ok: false, error: "Traffic percentage must be between 0 and 100." };
    }
    const required = def.schema?.required || [];
    for (const key of required) {
      if (
        !Object.prototype.hasOwnProperty.call(payload, key) ||
        payload[key] === undefined ||
        payload[key] === null ||
        payload[key] === ""
      ) {
        return { ok: false, error: `Missing required argument '${key}' for ${def.toolName}.` };
      }
    }
    const props = def.schema?.properties || {};
    for (const [key, propSchema] of Object.entries(props)) {
      if (!(key in payload) || payload[key] === undefined) {
        continue;
      }
      if (propSchema.type === "string" && typeof payload[key] !== "string") {
        return { ok: false, error: `Argument '${key}' must be a string.` };
      }
      if (propSchema.type === "number" && typeof payload[key] !== "number") {
        return { ok: false, error: `Argument '${key}' must be a number.` };
      }
    }
    return { ok: true, payload };
  }

  /**
   * Execute a registered local site action with effect-based confirmation and unknown-outcome guards.
   */
  async invoke(toolName, args, context = {}) {
    const def = this.getActionByToolName(toolName);
    if (!def) {
      return {
        status: "error",
        error: `Unknown site action '${toolName}'.`,
      };
    }

    const validation = this.validateArguments(def, args);
    if (!validation.ok) {
      return {
        status: "error",
        error: validation.error,
      };
    }

    if (def.effect !== "read") {
      const confirm = def.effect === "write" ? context.onConfirmWrite : context.onConfirmIrreversible;
      if (typeof confirm !== "function") {
        return {
          status: "denied",
          error: `Site action '${def.toolName}' rejected: no confirmation handler available.`,
        };
      }
      const confirmStart = Date.now();
      const approved = await confirm({
        destination: context.origin,
        action: def.name,
        toolName: def.toolName,
        effect: def.effect,
        description: def.description,
        arguments: validation.payload,
      });
      if (typeof context.onPauseDuration === "function") {
        context.onPauseDuration(Date.now() - confirmStart);
      }
      if (approved !== true) {
        return {
          status: "denied",
          error: `Visitor declined site action '${def.toolName}'.`,
        };
      }
    }

    try {
      context.checkBudget?.();
      const rawResult = await def.handler(validation.payload, {
        slyData: context.slyData || {},
      });
      if (rawResult?.ok === false) {
        return { status: "error", effect: def.effect, error: rawResult.error };
      }
      const slyOut = rawResult?.sly_data || null;
      const cleanResult = { ...rawResult };
      delete cleanResult.sly_data;
      return {
        status: "ok",
        effect: def.effect,
        data: cleanResult,
        slyData: slyOut,
      };
    } catch (error) {
      if (error && error.unknownOutcome) {
        return {
          status: "unknown_outcome",
          effect: def.effect,
          error: error.message,
          retryPermitted: false,
        };
      }
      return {
        status: "error",
        effect: def.effect,
        error: error?.message || String(error),
      };
    }
  }
}
