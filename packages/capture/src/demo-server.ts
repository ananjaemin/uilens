import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

export type DemoName = "webapp-target" | "canvas-bench" | "canvas-studio";

export interface DemoServer {
  url: string;
  close(): Promise<void>;
}

/** Start a bundled demo on a free port, or wrap an already running one when `url` is given. */
export async function openDemo(name: DemoName, url?: string): Promise<DemoServer> {
  if (url) return { url, close: async () => {} };

  // Same depth from src/ and dist/.
  const script = fileURLToPath(new URL(`../../../demos/${name}/server.mjs`, import.meta.url));
  const child = spawn(process.execPath, [script], {
    env: { ...process.env, PORT: "0", HOST: "127.0.0.1" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  // Covers exits that skip close(), such as an uncaught error or Ctrl+C.
  const killChild = () => child.kill();
  process.once("exit", killChild);

  const address = await new Promise<string>((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error(`${name} did not start within 10 seconds`)), 10_000);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
      const match = /listening on (http:\/\/\S+)\n/.exec(output);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]!);
      }
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`${name} exited with code ${code} before it was ready`));
    });
  }).catch((error: unknown) => {
    process.off("exit", killChild);
    killChild();
    throw error;
  });

  return {
    url: address,
    async close() {
      process.off("exit", killChild);
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    },
  };
}
