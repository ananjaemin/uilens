import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

const AUD = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x09, 0xf0]);
const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);

function findScrcpyServer() {
  const candidates = [
    process.env.SCRCPY_SERVER_PATH,
    "/opt/homebrew/share/scrcpy/scrcpy-server",
    "/usr/local/share/scrcpy/scrcpy-server",
    "/usr/share/scrcpy/scrcpy-server",
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error("scrcpy-server not found. Install scrcpy (e.g. `brew install scrcpy`) or set SCRCPY_SERVER_PATH.");
}

/**
 * Persistent zero-UiAutomation Android frame stream via scrcpy-server H.264 -> ffmpeg MJPEG.
 * Eliminates the ~220-240 ms per-call `adb exec-out screencap -p` PNG bottleneck.
 */
export class AndroidScreenStream {
  constructor({ adbBin, serial, maxSize = 640, maxFps = 30, port = 27199, scid = "1a" }) {
    this.adbBin = adbBin || process.env.ADB_BIN || join(process.env.HOME || "", "Library/Android/sdk/platform-tools/adb");
    this.serial = serial;
    this.maxSize = maxSize;
    this.maxFps = maxFps;
    this.port = port;
    this.scid = scid;
    this.latestFrame = null;
    this.frameSeq = 0;
    this.frameAtMs = 0;
    this._waiters = [];
    this._srv = null;
    this._ff = null;
    this._sock = null;
    this._closed = false;
  }

  async start() {
    const serverJar = findScrcpyServer();
    execFileSync(this.adbBin, ["-s", this.serial, "push", serverJar, "/data/local/tmp/scrcpy-server.jar"], {
      stdio: "ignore",
    });
    const scidHex = this.scid.padStart(8, "0");
    execFileSync(this.adbBin, ["-s", this.serial, "forward", `tcp:${this.port}`, `localabstract:scrcpy_${scidHex}`], {
      stdio: "ignore",
    });

    const repeatUs = Math.round(1_000_000 / this.maxFps);
    this._srv = spawn(
      this.adbBin,
      [
        "-s", this.serial, "shell",
        "CLASSPATH=/data/local/tmp/scrcpy-server.jar", "app_process", "/", "com.genymobile.scrcpy.Server", "4.1",
        `scid=${this.scid}`, "cleanup=false", "tunnel_forward=true", "audio=false", "control=false",
        `max_size=${this.maxSize}`, `max_fps=${this.maxFps}`, "raw_stream=true",
        `video_codec_options=i-frame-interval:int=0,repeat-previous-frame-after:long=${repeatUs}`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] }
    );

    await new Promise((r) => setTimeout(r, 450));

    this._ff = spawn(
      "ffmpeg",
      [
        "-loglevel", "error", "-threads", "1",
        "-fflags", "+nobuffer", "-flags", "low_delay",
        "-probesize", "8192", "-analyzeduration", "100000",
        "-f", "h264", "-i", "pipe:0",
        "-vf", "setpts=N/(30*TB)", "-r", "30", "-flush_packets", "1",
        "-f", "image2pipe", "-vcodec", "mjpeg", "-q:v", "2", "pipe:1",
      ],
      { stdio: ["pipe", "pipe", "pipe"] }
    );

    let buf = Buffer.alloc(0);
    this._ff.stdout.on("data", (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      while (true) {
        const s = buf.indexOf(SOI);
        if (s === -1) {
          if (buf.length > 1024 * 1024) buf = Buffer.alloc(0);
          break;
        }
        const e = buf.indexOf(EOI, s + 2);
        if (e === -1) {
          if (s > 0) buf = buf.subarray(s);
          break;
        }
        const frame = Buffer.from(buf.subarray(s, e + 2));
        buf = buf.subarray(e + 2);
        this.latestFrame = frame;
        this.frameSeq += 1;
        this.frameAtMs = performance.now();
        const ready = this._waiters;
        this._waiters = [];
        for (const resolve of ready) resolve({ frame, seq: this.frameSeq, atMs: this.frameAtMs });
      }
    });

    this._sock = await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: "127.0.0.1", port: this.port });
      sock.once("connect", () => resolve(sock));
      sock.once("error", reject);
    });

    let flushTimer = null;
    this._sock.on("data", (chunk) => {
      if (!this._closed && this._ff && !this._ff.killed && this._ff.stdin.writable) {
        this._ff.stdin.write(chunk);
        if (flushTimer) clearTimeout(flushTimer);
        flushTimer = setTimeout(() => {
          flushTimer = null;
          if (!this._closed && this._ff && !this._ff.killed && this._ff.stdin.writable) {
            this._ff.stdin.write(AUD);
          }
        }, 12);
      }
    });

    // Wait for first decoded frame
    await this.waitForNextFrame(3000);
    return this;
  }

  /** Returns the latest decoded frame immediately (0 ms capture wait). */
  getLatestFrame() {
    return this.latestFrame;
  }

  /** Waits for the next freshly decoded frame after `afterSeq`. */
  waitForNextFrame(timeoutMs = 2000, afterSeq = this.frameSeq) {
    if (this.frameSeq > afterSeq && this.latestFrame) {
      return Promise.resolve({ frame: this.latestFrame, seq: this.frameSeq, atMs: this.frameAtMs });
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._waiters = this._waiters.filter((fn) => fn !== onFrame);
        reject(new Error(`Timed out waiting for Android stream frame (${timeoutMs} ms)`));
      }, timeoutMs);
      const onFrame = (payload) => {
        if (payload.seq > afterSeq) {
          clearTimeout(timer);
          resolve(payload);
        } else {
          this._waiters.push(onFrame);
        }
      };
      this._waiters.push(onFrame);
    });
  }

  async close() {
    this._closed = true;
    try { this._sock?.destroy(); } catch {}
    try { this._ff?.stdin?.end(); } catch {}
    try { this._ff?.kill("SIGKILL"); } catch {}
    try { this._srv?.kill("SIGKILL"); } catch {}
    try {
      execFileSync(this.adbBin, ["-s", this.serial, "forward", "--remove", `tcp:${this.port}`], {
        stdio: "ignore",
      });
    } catch {}
  }
}
