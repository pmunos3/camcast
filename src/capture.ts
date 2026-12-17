/**
 * The capture pipeline.
 *
 * ONE ffmpeg process grabs the USB camera exactly once (single client on the
 * device — important for UVC webcams) and a split filtergraph fans the frames
 * out to every consumer:
 *
 *   [0:v] → split ─┬→ scale/fps → MJPEG encoder → pipe:1  (browser preview, snapshots)
 *                 ├→ scale/fps → libx264       → HLS files (VLC/OBS/phones)
 *                 ├→ scale/fps → libx264       → segment MP4 files (recording, optional)
 *                 ├→ yuv422                    → /dev/videoN  (v4l2loopback, optional, Linux)
 *                 └→ 160x90@5 gray → scene detect → metadata log (motion detection)
 *
 * stdout carries the MJPEG stream; everything else is files. The pipeline
 * auto-restarts ffmpeg with backoff if the camera is unplugged or dies.
 */
import { EventEmitter } from "node:events";
import { mkdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CamcastConfig } from "./config";
import { MotionWatcher, type MotionEvent } from "./motion";

export type PipelineState = "idle" | "running" | "restarting" | "error";

/** Split an MJPEG byte stream into individual JPEG frames (SOI FFD8 … EOI FFD9). */
export class MjpegParser {
  private buf: Buffer = Buffer.alloc(0);
  private static readonly MAX_BUF = 16 * 1024 * 1024;

  push(chunk: Buffer, onFrame: (jpeg: Buffer) => void): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    if (this.buf.length > MjpegParser.MAX_BUF) this.buf = this.buf.subarray(this.buf.length - 3);

    let pos = 0;
    for (;;) {
      const start = this.buf.indexOf(0xff, pos);
      if (start < 0 || start + 1 >= this.buf.length) break;
      if (this.buf[start + 1] !== 0xd8) { pos = start + 1; continue; }
      // Hunt for EOI (0xff 0xd9) WITHOUT losing the frame start: 0xff bytes
      // inside the scan data (fill/stuffing, RST markers) must be skipped.
      let found = -1;
      let cursor = start + 2;
      while (cursor < this.buf.length - 1) {
        const f = this.buf.indexOf(0xff, cursor);
        if (f < 0) break;
        if (this.buf[f + 1] === 0xd9) { found = f; break; }
        cursor = f + 1;
      }
      if (found < 0) break; // incomplete frame — wait for more data
      onFrame(this.buf.subarray(start, found + 2));
      pos = found + 2;
    }
    if (pos > 0) this.buf = this.buf.subarray(pos);
  }
}

/** Escape a path for use inside an ffmpeg filtergraph string (metadata=print:file=…).
 *
 * Two escaping layers matter: the filtergraph parser honors '…' quoting for
 * , ; [ ] — but the option parser that splits file= values on ':' does NOT
 * honor those quotes; it only honors backslash escapes. Windows paths contain
 * a drive-letter colon (C:/…), so an unescaped colon makes the whole graph
 * fail to parse with "Invalid argument" (observed: ffmpeg 9.1 / Windows 11,
 * camcast 0.1.0 motion branch). POSIX tmp paths never contain a colon, so
 * this is a no-op on Linux/macOS.
 */
export function escFilterPath(p: string): string {
  return "'" + p.replaceAll("\\", "/").replaceAll(":", "\\:").replace(/'/g, "\\'") + "'";
}

export interface CapturePaths {
  hlsDir: string;
  motionLog: string;
}

export interface CaptureStatus {
  state: PipelineState;
  device: string;
  deviceName: string;
  width: number;
  height: number;
  fps: number;
  recording: boolean;
  loopback: string;
  uptimeS: number;
  frames: number;
  bytesOut: number;
  ffmpegPid: number;
  lastError: string;
  restarts: number;
}

export class CapturePipeline extends EventEmitter {
  cfg: CamcastConfig;
  deviceName = "";
  state: PipelineState = "idle";
  lastError = "";
  frames = 0;
  bytesOut = 0;
  recording = false;
  ffmpegPid = 0;
  startedAt = 0;
  restarts = 0;
  latestFrame: Buffer | null = null;
  paths: CapturePaths;

  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private parser = new MjpegParser();
  private motion: MotionWatcher | null = null;
  private stopping = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private stableSince = 0;
  private stderrTail: string[] = [];

  constructor(cfg: CamcastConfig, deviceName = "") {
    super();
    this.cfg = cfg;
    this.deviceName = deviceName;
    const base = join(tmpdir(), `camcast-${process.pid}`);
    this.paths = {
      hlsDir: cfg.hls ? join(base, "hls") : "",
      motionLog: join(base, "motion.log"),
    };
    if (cfg.hls) mkdirSync(this.paths.hlsDir, { recursive: true });
  }

  // ---------------------------------------------------------------- lifecycle

  async start(): Promise<void> {
    this.stopping = false;
    this.prepareDirs();
    this.spawn();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.motion?.stop();
    this.motion = null;
    if (this.proc) {
      try { this.proc.kill("SIGTERM"); } catch { /* gone */ }
      const p = this.proc;
      this.proc = null;
      // give ffmpeg a moment to exit cleanly, then force
      setTimeout(() => { try { p.kill("SIGKILL"); } catch { /* gone */ } }, 1500);
    }
    this.setState("idle");
    this.cleanupHls();
  }

  /** Motion events seen since start (newest last). */
  get motionEvents(): ReadonlyArray<MotionEvent> {
    return this.motion?.events ?? [];
  }

  /** Apply a config change; restarts ffmpeg only when capture-affecting fields changed.
   *  NOTE: mutates this.cfg in place — the server shares this object reference. */
  applyConfig(next: Partial<CamcastConfig>): void {
    const before = { ...this.cfg };
    Object.assign(this.cfg, next);
    const affects = (Object.keys(next) as Array<keyof CamcastConfig>).some(
      (k) => before[k] !== this.cfg[k] &&
        ["device", "inputFormat", "width", "height", "fps", "hflip", "vflip", "motion", "motionThreshold", "loopback", "ffmpeg"].includes(k),
    );
    if (affects && this.state !== "idle") this.restart();
  }

  setRecording(on: boolean): void {
    if (this.recording === on) return;
    this.recording = on;
    if (this.state !== "idle") this.restart();
  }

  restart(): void {
    if (this.stopping) return;
    this.setState("restarting");
    this.killProc();
    this.motion?.reset();
    this.cleanupHls();
    this.prepareDirs();
    this.scheduleSpawn(300);
  }

  private prepareDirs(): void {
    mkdirSync(this.cfg.recordingsDir, { recursive: true });
    mkdirSync(this.cfg.shotsDir, { recursive: true });
    if (this.cfg.hls) mkdirSync(this.paths.hlsDir, { recursive: true });
  }

  private cleanupHls(): void {
    if (this.cfg.hls && this.paths.hlsDir && existsSync(this.paths.hlsDir)) {
      try { rmSync(this.paths.hlsDir, { recursive: true, force: true }); } catch { /* busy */ }
      mkdirSync(this.paths.hlsDir, { recursive: true });
    }
  }

  private scheduleSpawn(delayMs: number): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.stopping) this.spawn();
    }, delayMs);
  }

  private killProc(): void {
    if (!this.proc) return;
    const p = this.proc;
    this.proc = null;
    // Graceful first: SIGINT lets ffmpeg finalize MP4 segments/moov atoms.
    // Escalate to SIGKILL if it hasn't exited shortly after.
    try { p.kill("SIGINT"); } catch { /* already gone */ }
    const escalate = setTimeout(() => {
      try { p.kill("SIGKILL"); } catch { /* already gone */ }
    }, 1500);
    p.exited.then(() => clearTimeout(escalate)).catch(() => clearTimeout(escalate));
  }

  private setState(s: PipelineState): void {
    if (this.state !== s) {
      this.state = s;
      this.emit("state", s);
    }
  }

  // ------------------------------------------------------------------ ffmpeg

  inputArgs(platform: string = process.platform): string[] {
    const c = this.cfg;
    if (platform === "win32") {
      // request the capture mode explicitly — dshow otherwise keeps the
      // camera's default mode (often 30fps) and the fps filter just resamples
      return ["-f", "dshow", "-video_size", `${c.width}x${c.height}`, "-framerate", String(c.fps),
        "-i", `video=${c.device}`];
    }
    if (platform === "darwin") {
      return ["-f", "avfoundation", "-i", c.device];
    }
    const args = ["-f", "v4l2", "-video_size", `${c.width}x${c.height}`, "-framerate", String(c.fps)];
    if (c.inputFormat) args.push("-input_format", c.inputFormat);
    args.push("-i", c.device);
    return args;
  }

  /** Build the full ffmpeg argv. Pure + exported for tests. */
  buildArgs(): string[] {
    const c = this.cfg;
    const args = ["-hide_banner", "-loglevel", "warning", "-nostdin", ...this.inputArgs()];

    const branches: string[] = ["[mj]", "[hl]"];
    if (this.recording) branches.push("[hr]");
    if (c.loopback) branches.push("[lb]");
    if (c.motion) branches.push("[mo]");

    let fg = "";
    const flips = [c.hflip ? "hflip" : "", c.vflip ? "vflip" : ""].filter(Boolean);
    if (flips.length) {
      fg += `[0:v]${flips.join(",")}[prep];[prep]split=${branches.length}${branches.join("")};`;
    } else {
      fg += `[0:v]split=${branches.length}${branches.join("")};`;
    }

    fg += `[mj]scale=${c.width}:${c.height},fps=${c.fps},format=yuvj420p[mjo];`;
    fg += `[hl]scale=${c.width}:${c.height},fps=${c.fps},format=yuv420p[hlo];`;
    if (this.recording) fg += `[hr]scale=${c.width}:${c.height},fps=${c.fps},format=yuv420p[hro];`;
    if (c.loopback) fg += `[lb]scale=${c.width}:${c.height},fps=${c.fps},format=yuyv422[lbo];`;
    if (c.motion) {
      fg += `[mo]scale=160:90,fps=5,select='gt(scene,${c.motionThreshold})',` +
        `metadata=print:file=${escFilterPath(this.paths.motionLog)}[moo];`;
    }

    args.push("-filter_complex", fg);

    // output 1: MJPEG on stdout (always)
    args.push(
      "-map", "[mjo]",
      "-f", "image2pipe", "-vcodec", "mjpeg", "-q:v", String(c.jpegQuality),
      "pipe:1",
    );

    // output 2: HLS (optional)
    if (c.hls) {
      args.push(
        "-map", "[hlo]",
        "-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency",
        "-g", String(c.fps), "-sc_threshold", "0",
        "-f", "hls", "-hls_time", "1", "-hls_list_size", "6",
        "-hls_flags", "delete_segments",
        "-hls_segment_filename", join(this.paths.hlsDir, "seg%05d.ts"),
        join(this.paths.hlsDir, "index.m3u8"),
      );
    }

    // output 3: recording (optional, rolling 60s MP4 segments)
    if (this.recording) {
      args.push(
        "-map", "[hro]",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-g", String(c.fps),
        "-f", "segment", "-segment_time", "60", "-reset_timestamps", "1", "-segment_format", "mp4",
        join(c.recordingsDir, "rec-%03d.mp4"),
      );
    }

    // output 4: v4l2 loopback (optional, Linux)
    if (c.loopback) {
      args.push("-map", "[lbo]", "-pix_fmt", "yuyv422", "-f", "v4l2", c.loopback);
    }

    // output 5: motion branch sink (optional)
    if (c.motion) {
      args.push("-map", "[moo]", "-f", "null", "-");
    }

    return args;
  }

  private spawn(): void {
    this.killProc();
    this.cleanupHls();
    const args = this.buildArgs();

    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn([this.cfg.ffmpeg, ...args], {
        stdout: "pipe",
        stderr: "pipe",
        stdin: "ignore",
      });
    } catch (err) {
      this.lastError = `failed to start ffmpeg: ${String(err)}`;
      this.setState("error");
      this.emit("error", this.lastError);
      return;
    }

    this.proc = proc;
    this.ffmpegPid = proc.pid;
    this.parser = new MjpegParser();
    this.startedAt = Date.now();
    this.frames = 0;
    this.bytesOut = 0;
    this.stderrTail = [];
    this.stableSince = Date.now();

    // motion log watcher
    if (this.cfg.motion) {
      this.motion?.stop();
      this.motion = new MotionWatcher(this.paths.motionLog, {
        onEvent: (e) => this.handleMotionEvent(e),
      });
      this.motion.start();
    }

    this.consumeStdout(proc);
    this.consumeStderr(proc);

    proc.exited.then((code) => this.onExit(code, proc)).catch(() => { /* ignore */ });
    this.setState("running");
    this.emit("state", "running");
  }

  private async consumeStdout(proc: ReturnType<typeof Bun.spawn>): Promise<void> {
    const stream = proc.stdout as ReadableStream<Uint8Array>;
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const chunk = Buffer.from(value);
      this.bytesOut += chunk.length;
      this.parser.push(chunk, (jpeg) => {
        this.frames++;
        this.latestFrame = jpeg;
        this.emit("frame", jpeg);
      });
    }
  }

  private async consumeStderr(proc: ReturnType<typeof Bun.spawn>): Promise<void> {
    const decoder = new TextDecoder();
    const stream = proc.stderr as ReadableStream<Uint8Array>;
    const reader = stream.getReader();
    let carry = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      carry += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = carry.indexOf("\n")) >= 0) {
        const line = carry.slice(0, idx).trim();
        carry = carry.slice(idx + 1);
        if (!line) continue;
        this.stderrTail.push(line);
        if (this.stderrTail.length > 200) this.stderrTail.shift();
        if (/error|failed|cannot|no such|not found|invalid/i.test(line)) this.lastError = line;
      }
    }
    if (carry.trim()) {
      this.stderrTail.push(carry.trim());
      this.lastError = carry.trim();
    }
  }

  private onExit(code: number | null, proc: ReturnType<typeof Bun.spawn>): void {
    // ignore exits from procs we already replaced (restart/stop races)
    if (this.stopping || this.proc !== proc) return;
    this.proc = null;
    const stableFor = Date.now() - this.stableSince;
    if (this.frames === 0 || stableFor < 5000) {
      this.restarts++;
    } else {
      this.restarts = 0; // long stable run: forget old failures
    }
    if (this.restarts > 8) {
      this.lastError = this.stderrTail.slice(-3).join(" | ") || `ffmpeg exited with code ${code}`;
      this.setState("error");
      this.emit("error", this.lastError);
      return;
    }
    // backoff grows with consecutive fast failures, resets after stable running
    const backoff = Math.min(15000, 1000 * 2 ** Math.min(this.restarts - 1, 4));
    this.setState("restarting");
    this.emit("state", "restarting");
    this.scheduleSpawn(stableFor >= 30000 ? Math.min(backoff, 2000) : backoff);
  }

  private handleMotionEvent(e: MotionEvent): void {
    this.emit("motion", e);
    if (this.cfg.motionShots && this.latestFrame) {
      const ts = new Date().toISOString().replace(/[:.]/g, "-");
      const path = join(this.cfg.shotsDir, `motion-${ts}.jpg`);
      try {
        Bun.write(path, this.latestFrame);
        this.emit("motionShot", path);
      } catch { /* disk issues shouldn't kill the pipeline */ }
    }
  }

  status(): CaptureStatus {
    return {
      state: this.state,
      device: this.cfg.device,
      deviceName: this.deviceName,
      width: this.cfg.width,
      height: this.cfg.height,
      fps: this.cfg.fps,
      recording: this.recording,
      loopback: this.cfg.loopback,
      uptimeS: this.startedAt ? Math.round((Date.now() - this.startedAt) / 1000) : 0,
      frames: this.frames,
      bytesOut: this.bytesOut,
      ffmpegPid: this.ffmpegPid,
      lastError: this.lastError,
      restarts: this.restarts,
    };
  }
}

/** One-shot snapshot without the server (camcast snapshot out.jpg). */
export async function grabSnapshot(cfg: CamcastConfig, device: string, outPath: string): Promise<void> {
  const args = [
    "-hide_banner", "-loglevel", "error", "-nostdin",
    ...(process.platform === "win32"
      ? ["-f", "dshow", "-i", `video=${device}`]
      : process.platform === "darwin"
        ? ["-f", "avfoundation", "-i", device]
        : ["-f", "v4l2", "-video_size", `${cfg.width}x${cfg.height}`, "-framerate", String(cfg.fps), "-i", device]),
    "-frames:v", "1",
    "-vf", `scale=${cfg.width}:${cfg.height}`,
    "-q:v", "2",
    "-update", "1",
    "-y", outPath,
  ];
  const proc = Bun.spawn([cfg.ffmpeg, ...args], { stdout: "inherit", stderr: "inherit", stdin: "ignore" });
  const code = await proc.exited;
  if (code !== 0) throw new Error(`ffmpeg exited with code ${code}`);
}