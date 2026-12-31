import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatasetFrame } from "../types.js";

const nav = `<nav><a href="/">Home</a> <a href="/settings">Settings</a> <a href="/users/7?tab=a">User</a></nav>`;
const page = (title: string, body: string) =>
  `<!doctype html><meta name="viewport" content="width=device-width"><title>${title}</title>
  <style>body{margin:0;font:16px sans-serif}nav{padding:16px}a,button{display:inline-block;padding:8px 16px}
  @media (prefers-color-scheme:dark){body{background:#111;color:#eee}a{color:#9cf}}</style>${nav}<h1>${title}</h1>${body}`;

const PAGES: Record<string, string> = {
  "/": page("Home", `<button id="open">Open dialog</button><button id="route">Client route</button>
    <div id="dialog" role="dialog" aria-modal="true" hidden style="position:fixed;inset:100px;background:#fff"><button id="close">Close</button></div>
    <script>
      const dialog = document.getElementById("dialog");
      const show = (open) => (dialog.hidden = !open);
      document.getElementById("open").onclick = (event) => { event.stopPropagation(); show(true); };
      document.getElementById("close").onclick = () => show(false);
      document.getElementById("route").onclick = () => { history.pushState({}, "", "/reports"); document.querySelector("h1").textContent = "Reports"; };
      addEventListener("keydown", (event) => {
        if (event.key === "Escape") { show(false); document.querySelector("h1").textContent = "Closed"; }
        if (event.code === "KeyS") document.title = "The page saw the hotkey";
      });
    </script>`),
  "/settings": page("Settings", `<label><input type="checkbox"> Email</label><button>Save</button>`),
  "/users/7": page("User 7", `<button>Follow</button>`),
  "/long": page("Long", Array.from({ length: 60 }, (_, i) => `<p><button>Row ${i}</button></p>`).join("")),
  // Every capture looks for the canvas hook once before and once after its picture. These two pages
  // change at that moment, so they are never the same twice, however fast or slow the machine is.
  "/moving": page("Moving", `<button id="m" style="position:absolute;top:200px">Run</button>
    <script>let x = 0; Object.defineProperty(window, "__UILENS_CANVAS_GT__", { get() { x = (x + 40) % 600; m.style.left = x + "px"; } });</script>`),
  "/counting": page("Counting", `<button id="n">0 new</button>
    <script>let n = 0; Object.defineProperty(window, "__UILENS_CANVAS_GT__", { get() { n = (n + 1) % 10; document.getElementById("n").textContent = n + " new"; } });</script>`),
  "/canvas": page("Canvas", `<script>window.__UILENS_CANVAS_GT__ = () => ({ screen_states: ["embedded_canvas"],
    elements: [{ bbox: [10, 20, 60, 70], role: "node_1", states: [], text: "1" }] });</script>`),
};

export interface WebApp {
  url: string;
  close(): Promise<void>;
}

/** A small multi-page app. `extra` adds JSON or HTML responses by path. */
export async function startWebApp(extra: Record<string, string> = {}): Promise<WebApp> {
  const server = createServer((request, response) => {
    const path = new URL(request.url!, "http://localhost").pathname;
    const body = extra[path] ?? PAGES[path];
    response.writeHead(body === undefined ? 404 : 200, { "content-type": path.endsWith(".json") ? "application/json" : "text/html" });
    response.end(body ?? "Not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

export async function tempDir(): Promise<{ path: string; remove(): Promise<void> }> {
  const path = await mkdtemp(join(tmpdir(), "uilens-"));
  return { path, remove: () => rm(path, { recursive: true, force: true }) };
}

export async function readFrames(out: string): Promise<DatasetFrame[]> {
  return (await readFile(join(out, "dataset.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as DatasetFrame);
}

export const groupsOf = (frames: readonly DatasetFrame[]) => [...new Set(frames.map(({ meta }) => meta!.screenGroup))].sort();

/** Every split a group was put in. More than one means that it leaked. */
export function splitsByGroup(frames: readonly DatasetFrame[]): Map<string, Set<string>> {
  const splits = new Map<string, Set<string>>();
  for (const { meta, split } of frames) splits.set(meta!.screenGroup, (splits.get(meta!.screenGroup) ?? new Set()).add(split));
  return splits;
}
