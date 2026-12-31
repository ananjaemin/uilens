import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

const AUD = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x09, 0xf0]);
const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);
const MARKER_PREFIX = SOI.subarray(0, 1);

/** Frames the JPEGs emitted by ffmpeg's MJPEG image pipe. */
export class MjpegFrameParser {
  constructor({ maxFrameBytes = 4 * 1024 * 1024 } = {}) {
    if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes < 4) {
      throw new RangeError("maxFrameBytes must be an integer of at least 4 bytes");
    }
    this.maxFrameBytes = maxFrameBytes;
    this._parts = [];
    this._frameBytes = 0;
    this._trailingFF = false;
  }

  _discardFrame() {
    this._parts.length = 0;
    this._frameBytes = 0;
  }

  _finish(chunk, start, end, onFrame) {
    const size = this._frameBytes + end - start;
    if (size > this.maxFrameBytes) {
      this._discardFrame();
      return;
    }
    const tail = chunk.subarray(start, end);
    let frame;
    if (this._frameBytes) {
      this._parts.push(tail);
      frame = Buffer.concat(this._parts, size);
    } else {
      frame = Buffer.from(tail);
    }
    this._discardFrame();
    onFrame(frame);
  }

  push(chunk, onFrame) {
    if (!chunk.length) return;

    let start = this._frameBytes ? 0 : -1;
    let offset = 0;
    if (this._trailingFF) {
      if (chunk[0] === SOI[1]) {
        this._discardFrame();
        this._parts.push(MARKER_PREFIX);
        this._frameBytes = 1;
        start = 0;
        offset = 1;
      } else if (chunk[0] === EOI[1] && start === 0) {
        this._finish(chunk, 0, 1, onFrame);
        start = -1;
        offset = 1;
      }
    }
    this._trailingFF = chunk[chunk.length - 1] === MARKER_PREFIX[0];

    // Each marker search moves forward independently. A corrupt frame can have
    // many SOIs before the next EOI, so keep the EOI search result across resets.
    let soi = chunk.indexOf(SOI, offset);
    let eoi = -1;
    while (start >= 0 || soi >= 0) {
      if (start < 0 || (soi >= 0 && soi < eoi)) {
        this._discardFrame();
        start = soi;
        offset = soi + SOI.length;
        soi = chunk.indexOf(SOI, offset);
      }
      if (eoi < offset) {
        const found = chunk.indexOf(EOI, offset);
        eoi = found < 0 ? chunk.length : found;
      }
      if (soi >= 0 && soi < eoi) continue;
      if (eoi === chunk.length) break;

      offset = eoi + EOI.length;
      this._finish(chunk, start, offset, onFrame);
      start = -1;
    }

    if (start >= 0) {
      const size = this._frameBytes + chunk.length - start;
      if (size > this.maxFrameBytes) {
        this._discardFrame();
      } else {
        const tail = start === 0 ? chunk : chunk.subarray(start);
        // Avoid retaining a huge backing buffer for a short unfinished tail.
        this._parts.push(tail.buffer.byteLength > this.maxFrameBytes ? Buffer.from(tail) : tail);
        this._frameBytes = size;
      }
    }
  }
}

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
    this._flushTimer = null;
    this._forwarded = false;
    this._closed = false;
    this._closePromise = null;
  }

  async start() {
    if (this._closed) throw new Error("AndroidScreenStream closed");
    const onDisconnect = () => { void this.close(); };
    const serverJar = findScrcpyServer();
    execFileSync(this.adbBin, ["-s", this.serial, "push", serverJar, "/data/local/tmp/scrcpy-server.jar"], {
      stdio: "ignore",
    });
    const scidHex = this.scid.padStart(8, "0");
    execFileSync(this.adbBin, ["-s", this.serial, "forward", `tcp:${this.port}`, `localabstract:scrcpy_${scidHex}`], {
      stdio: "ignore",
    });
    this._forwarded = true;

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
    this._srv.on("error", onDisconnect);

    await new Promise((r) => setTimeout(r, 450));
    if (this._closed) throw new Error("AndroidScreenStream closed");

    const ff = this._ff = spawn(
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
    ff.on("error", onDisconnect);
    ff.once("close", onDisconnect);
    ff.stdin.on("error", onDisconnect);
    ff.stdout.on("error", onDisconnect);

    const parser = new MjpegFrameParser();
    const onFrame = (frame) => {
      this.latestFrame = frame;
      this.frameSeq += 1;
      this.frameAtMs = performance.now();
      if (!this._waiters.length) return;

      const payload = { frame, seq: this.frameSeq, atMs: this.frameAtMs };
      this._waiters = this._waiters.filter((waiter) => {
        if (payload.seq <= waiter.afterSeq) return true;
        clearTimeout(waiter.timer);
        waiter.resolve(payload);
        return false;
      });
    };
    ff.stdout.on("data", (chunk) => {
      if (!this._closed) parser.push(chunk, onFrame);
    });

    try {
      await new Promise((resolve, reject) => {
        const sock = this._sock = net.createConnection({ host: "127.0.0.1", port: this.port });
        sock.once("connect", resolve);
        sock.on("error", (error) => {
          reject(error);
          onDisconnect();
        });
        sock.once("close", () => {
          reject(new Error("AndroidScreenStream closed"));
          onDisconnect();
        });
      });

      this._sock?.on("data", (chunk) => {
        if (this._closed || ff.killed || !ff.stdin.writable) return;
        ff.stdin.write(chunk);
        clearTimeout(this._flushTimer);
        this._flushTimer = setTimeout(() => {
          this._flushTimer = null;
          if (!this._closed && !ff.killed && ff.stdin.writable) ff.stdin.write(AUD);
        }, 12);
      });

      // Wait for first decoded frame
      await this.waitForNextFrame(3000);
      return this;
    } catch (error) {
      onDisconnect();
      throw error;
    }
  }

  /** Returns the latest decoded frame immediately (0 ms capture wait). */
  getLatestFrame() {
    return this.latestFrame;
  }

  /** Waits for the next freshly decoded frame after `afterSeq`. */
  waitForNextFrame(timeoutMs = 2000, afterSeq = this.frameSeq) {
    if (this._closed) return Promise.reject(new Error("AndroidScreenStream closed"));
    if (this.frameSeq > afterSeq && this.latestFrame) {
      return Promise.resolve({ frame: this.latestFrame, seq: this.frameSeq, atMs: this.frameAtMs });
    }
    return new Promise((resolve, reject) => {
      const waiter = { afterSeq, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        this._waiters = this._waiters.filter((pending) => pending !== waiter);
        reject(new Error(`Timed out waiting for Android stream frame (${timeoutMs} ms)`));
      }, timeoutMs);
      this._waiters.push(waiter);
    });
  }

  async close() {
    if (this._closed) return this._closePromise;
    this._closed = true;
    clearTimeout(this._flushTimer);
    this._flushTimer = null;
    const error = new Error("AndroidScreenStream closed");
    for (const waiter of this._waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this._waiters = [];

    try { this._sock?.destroy(); } catch {}
    try { this._ff?.stdin?.end(); } catch {}
    try { this._ff?.kill("SIGKILL"); } catch {}
    try { this._srv?.kill("SIGKILL"); } catch {}
    this._sock = this._ff = this._srv = null;

    if (this._forwarded) {
      // Settle frame waits before spawning the ADB cleanup process.
      this._closePromise = new Promise((resolve) => setImmediate(resolve))
        .then(() => new Promise((resolve) => {
          execFile(this.adbBin, ["-s", this.serial, "forward", "--remove", `tcp:${this.port}`], () => resolve());
        }))
        .catch(() => {});
      await this._closePromise;
    }
  }
}
