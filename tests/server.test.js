import assert from "node:assert/strict";
import test from "node:test";
import { createAppServer } from "../server.mjs";

test("HTTP server serves manifest, networks, runtime modules, and CORS headers", async () => {
  const server = createAppServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const manifestRes = await fetch(`${baseUrl}/agent-manifest.json`);
    assert.equal(manifestRes.status, 200);
    assert.equal(manifestRes.headers.get("access-control-allow-origin"), "*");
    const manifest = await manifestRes.json();
    assert.equal(manifest.brand, "Agentic Relay Studio");

    const linksRes = await fetch(`${baseUrl}/links.json`);
    assert.equal(linksRes.status, 200);
    const links = await linksRes.json();
    assert.equal(links.networks.relay_dispatch.compliance_peer, "./compliance_desk");

    const netRes = await fetch(`${baseUrl}/networks/relay_dispatch.network.json`);
    assert.equal(netRes.status, 200);
    const net = await netRes.json();
    assert.ok(Array.isArray(net.tools) && net.tools.length > 0);

    const runtimeRes = await fetch(`${baseUrl}/src/runtime/engine.js`);
    assert.equal(runtimeRes.status, 200);
    assert.ok(runtimeRes.headers.get("content-type").includes("javascript"));

    const indexRes = await fetch(`${baseUrl}/`);
    assert.equal(indexRes.status, 200);
    const html = await indexRes.text();
    assert.ok(html.includes("Agentic Relay Studio"));

    const healthRes = await fetch(`${baseUrl}/healthz`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
