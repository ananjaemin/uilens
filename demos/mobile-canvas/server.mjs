import { createServer } from "node:http";
import { once } from "node:events";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const NAME = "PulseFlow Mobile";
const DEFAULT_PORT = 4176;
const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), "public");

// Fixed route table: request paths never reach the filesystem.
const ROUTES = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
};

function handle(req, res) {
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
}

/** Serve the demo from this process. Port 0 picks a free port. */
export async function startMobileCanvasServer({ port = 0, host = "127.0.0.1" } = {}) {
  const server = createServer(handle);
  server.listen(port, host);
  await once(server, "listening"); // rejects when the port is taken
  return {
    url: `http://${host}:${server.address().port}`,
    async close() {
      if (!server.listening) return;
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { port: { type: "string" }, host: { type: "string" } } });
    const demo = await startMobileCanvasServer({
      port: Number(values.port ?? process.env.PORT ?? DEFAULT_PORT),
      host: values.host ?? process.env.HOST ?? "127.0.0.1",
    });
    // @uilens/capture's openDemo reads the URL from this line.
    console.log(`${NAME} listening on ${demo.url}`);
    for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => demo.close().then(() => process.exit(0)));
  } catch (error) {
    console.error(`${NAME} failed to start: ${error.message}`);
    process.exit(1);
  }
}
