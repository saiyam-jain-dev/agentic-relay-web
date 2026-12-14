import { cp, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateSiteBundle } from "./validate.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.join(__dirname, "..");
const PUBLIC_DIR = path.join(ROOT_DIR, "public");
const SRC_DIR = path.join(ROOT_DIR, "src");
const DIST_DIR = path.join(ROOT_DIR, "dist");

async function build() {
  const report = await validateSiteBundle(PUBLIC_DIR);
  if (!report.valid) {
    throw new Error(`Validation failed before build: ${report.errors.join("; ")}`);
  }

  await rm(DIST_DIR, { recursive: true, force: true });
  await mkdir(DIST_DIR, { recursive: true });
  await cp(PUBLIC_DIR, DIST_DIR, { recursive: true });
  await cp(SRC_DIR, path.join(DIST_DIR, "src"), { recursive: true });

  console.log(`Built static agentic web bundle in ${DIST_DIR}`);
}

build().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
