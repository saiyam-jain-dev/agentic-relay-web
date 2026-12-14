import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateLinks, validateManifest, validateNetwork } from "../src/runtime/validator.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "..", "public");

async function readJson(filePath) {
  const raw = await readFile(filePath, "utf8");
  return JSON.parse(raw);
}

export async function validateSiteBundle(publicDir = PUBLIC_DIR) {
  const manifest = await readJson(path.join(publicDir, "agent-manifest.json"));
  const links = await readJson(path.join(publicDir, "links.json"));

  const manifestReport = validateManifest(manifest);
  const linksReport = validateLinks(links);
  const errors = [...manifestReport.errors, ...linksReport.errors];
  const warnings = [...manifestReport.warnings, ...linksReport.warnings];
  const networkReports = [];

  for (const entry of manifest.networks || []) {
    const netPath = path.resolve(publicDir, entry.hocon);
    const rawNet = await readJson(netPath);
    const report = validateNetwork(rawNet, {
      name: entry.name,
      frontMan: entry.front_man,
      links: links.networks?.[entry.name] || {},
    });
    networkReports.push({ name: entry.name, ...report });
    errors.push(...report.errors);
    warnings.push(...report.warnings);
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    networkReports,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = await validateSiteBundle();
  for (const w of result.warnings) {
    console.warn(`WARN: ${w}`);
  }
  for (const e of result.errors) {
    console.error(`ERROR: ${e}`);
  }
  if (!result.valid) {
    process.exitCode = 1;
  } else {
    console.log(
      `OK: validated ${result.networkReports.length} agent networks (${result.networkReports
        .map((n) => n.name)
        .join(", ")}).`
    );
  }
}
