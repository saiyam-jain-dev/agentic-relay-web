import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
const SRC_DIR = path.join(__dirname, "src");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
};

function safeJoin(rootDir, reqPath) {
  const clean = reqPath.split("?")[0].split("#")[0];
  let decoded;
  try {
    decoded = decodeURIComponent(clean);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const resolved = path.resolve(rootDir, `.${decoded}`);
  const relative = path.relative(rootDir, resolved);
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    return null;
  }
  return resolved;
}

export function createAppServer({ publicDir = PUBLIC_DIR, srcDir = SRC_DIR } = {}) {
  return createServer(async (req, res) => {
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
    };

    if (req.method === "OPTIONS") {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }

    const reqPath = (req.url || "/").split("?")[0];
    if (reqPath === "/healthz") {
      res.writeHead(200, { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    let filePath = null;
    if (reqPath.startsWith("/src/")) {
      filePath = safeJoin(srcDir, reqPath.slice("/src".length));
    } else {
      const target = reqPath === "/" ? "/index.html" : reqPath;
      filePath = safeJoin(publicDir, target);
    }

    if (!filePath) {
      res.writeHead(403, { ...corsHeaders, "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }

    try {
      let info = await stat(filePath);
      if (info.isDirectory()) {
        filePath = path.join(filePath, "index.html");
        info = await stat(filePath);
      }
      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] || "application/octet-stream";
      const body = req.method === "HEAD" ? null : await readFile(filePath);
      res.writeHead(200, {
        ...corsHeaders,
        "Content-Type": contentType,
        "Cache-Control": "no-store",
      });
      res.end(body);
    } catch {
      res.writeHead(404, { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Not found", path: reqPath }));
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 4173);
  const host = process.env.HOST || "127.0.0.1";
  const server = createAppServer();
  server.listen(port, host, () => {
    console.log(`agentic-relay-web listening at http://${host}:${port}`);
  });
}
