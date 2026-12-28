import { createServer } from "node:http";
import { once } from "node:events";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const NAME = "Harborlight";
const DEFAULT_PORT = 4178;
const ROOT = dirname(fileURLToPath(import.meta.url));
const RUNTIME = "node_modules/@rive-app/canvas";

// Fixed route table: request paths never reach the filesystem.
const RIV = "application/octet-stream";
const ROUTES = {
  "/": ["public/index.html", "text/html; charset=utf-8"],
  "/app.js": ["public/app.js", "text/javascript; charset=utf-8"],
  "/rive.js": [`${RUNTIME}/rive.js`, "text/javascript; charset=utf-8"],
  "/rive.wasm": [`${RUNTIME}/rive.wasm`, "application/wasm"],
  "/player.riv": ["assets/rive-app/play_button_event_example.riv", RIV],
  "/rating.riv": ["assets/rive-app/rating_animation.riv", RIV],
  "/night.riv": ["assets/rive-app/switch_event_example.riv", RIV],
  "/controls-indigo.riv": ["assets/controls-indigo.riv", RIV],
  "/controls-amber.riv": ["assets/controls-amber.riv", RIV],
  "/controls-teal.riv": ["assets/controls-teal.riv", RIV],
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
  send(200, type, readFileSync(join(ROOT, file)));
}

/** Serve the demo from this process. Port 0 picks a free port. */
export async function startRiveDemoServer({ port = 0, host = "127.0.0.1" } = {}) {
  if (!existsSync(join(ROOT, RUNTIME))) {
    throw new Error("@rive-app/canvas is missing. Run: npm install --prefix demos/rive-demo");
  }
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
    const demo = await startRiveDemoServer({
      port: Number(values.port ?? process.env.PORT ?? DEFAULT_PORT),
      host: values.host ?? process.env.HOST ?? "127.0.0.1",
    });
    console.log(`${NAME} listening on ${demo.url}`);
    for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => demo.close().then(() => process.exit(0)));
  } catch (error) {
    console.error(`${NAME} failed to start: ${error.message}`);
    process.exit(1);
  }
}
