import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const NAME = "PulseBoard";
const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 4173);
const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), "public");

// Fixed route table: request paths never reach the filesystem.
const ROUTES = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
};

const server = createServer((req, res) => {
  const send = (status, type, body) => {
    res.writeHead(status, {
      "content-type": type,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    res.end(req.method === "HEAD" ? undefined : body);
  };

  if (req.method !== "GET" && req.method !== "HEAD") {
    return send(405, "text/plain; charset=utf-8", "Method not allowed");
  }
  const path = req.url.split("?", 1)[0];
  if (path === "/health") return send(200, "application/json", JSON.stringify({ ok: true }));
  if (!Object.hasOwn(ROUTES, path)) return send(404, "text/plain; charset=utf-8", "Not found");

  const [file, type] = ROUTES[path];
  send(200, type, readFileSync(join(PUBLIC_DIR, file)));
});

server.on("error", (error) => {
  console.error(`${NAME} failed to start: ${error.message}`);
  process.exit(1);
});

// PORT=0 picks a free port; @uilens/capture reads the URL from this line.
server.listen(PORT, HOST, () => {
  console.log(`${NAME} listening on http://${HOST}:${server.address().port}`);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => {
    server.close(() => process.exit(0));
    server.closeAllConnections();
  });
}
