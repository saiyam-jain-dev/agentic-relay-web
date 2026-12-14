import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { validateSiteBundle } from "../scripts/validate.mjs";
import {
  filterConfig,
  validateLinks,
  validateManifest,
  validateNetwork,
} from "../src/runtime/validator.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "..", "public");

test("published public site bundle passes MVP Profile 0.3 validation", async () => {
  const report = await validateSiteBundle(PUBLIC_DIR);
  assert.equal(report.valid, true, `Unexpected validation errors: ${report.errors.join("; ")}`);
  assert.equal(report.networkReports.length, 2);
});

test("filterConfig expands commondefs replacement_strings and replacement_values", () => {
  const expanded = filterConfig({
    llm_config: { model_name: "openai/gpt-4o-mini" },
    commondefs: {
      replacement_strings: { site_name: "Relay" },
      replacement_values: { retry_token: 3 },
    },
    tools: [
      {
        name: "entry",
        function: { description: "Entry at {site_name}" },
        instructions: "Run at {site_name}",
        max_attempts: "retry_token",
      },
    ],
  });
  assert.equal(expanded.tools[0].function.description, "Entry at Relay");
  assert.equal(expanded.tools[0].max_attempts, 3);
  assert.equal(expanded.tools[0].llm_config.model_name, "openai/gpt-4o-mini");
});

test("validateManifest rejects non-https external peer origins and duplicate networks", () => {
  const res = validateManifest({
    networks: [
      { name: "net_a", front_man: "entry", hocon: "./a.json" },
      { name: "net_a", front_man: "entry", hocon: "./b.json" },
    ],
    allowed_peers: ["http://insecure-peer.example.com"],
  });
  assert.equal(res.valid, false);
  assert.ok(res.errors.some((e) => e.includes("Duplicate network name")));
  assert.ok(res.errors.some((e) => e.includes("https:// or loopback http://")));
});

test("validateNetwork rejects missing front_man, dangling tool refs, and invalid sly_data", () => {
  const res = validateNetwork(
    {
      tools: [
        {
          name: "entry",
          function: { description: "Entry agent" },
          instructions: "Route tasks",
          allow: { to_downstream: { sly_data: 42 } },
          tools: ["ghost_agent"],
        },
      ],
    },
    { frontMan: "missing_root" }
  );
  assert.equal(res.valid, false);
  assert.ok(res.errors.some((e) => e.includes("missing tool 'ghost_agent'")));
  assert.ok(res.errors.some((e) => e.includes("Declared front_man 'missing_root'")));
  assert.ok(res.errors.some((e) => e.includes("sly_data rule")));
});

test("validateLinks rejects non-https remote link targets", () => {
  const res = validateLinks({
    version: 1,
    networks: {
      relay_dispatch: {
        peer_slot: "http://remote.example.com/peer",
      },
    },
  });
  assert.equal(res.valid, false);
  assert.ok(res.errors.some((e) => e.includes("https:// or loopback http://")));
});

test("relay_dispatch network declares compliance_peer link slot resolved in links.json", async () => {
  const links = JSON.parse(await readFile(path.join(PUBLIC_DIR, "links.json"), "utf8"));
  const net = JSON.parse(
    await readFile(path.join(PUBLIC_DIR, "networks", "relay_dispatch.network.json"), "utf8")
  );
  const res = validateNetwork(net, {
    name: "relay_dispatch",
    frontMan: "relay_coordinator",
    links: links.networks.relay_dispatch,
  });
  assert.equal(res.valid, true);
  assert.equal(res.network.classifyTool("compliance_peer").kind, "link");
  assert.equal(res.network.classifyTool("compliance_peer").target, "./compliance_desk");
});
