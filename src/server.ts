/**
 * camcast HTTP server: web control room, MJPEG multipart stream, HLS files,
 * snapshots, and the JSON control API. Works with Bun.serve only (the app is
 * distributed as a compiled Bun binary).
 */
import { existsSync, readFileSync, statSync, readdirSync } from "node:fs";
import { join, resolve, extname } from "node:path";
import type { CamcastConfig } from "./config";
import { configFilePath, saveConfigFile, sanitizeConfig, captureAffectingChanges } from "./config";
import type { CapturePipeline } from "./capture";
import { listDevices, type CameraDevice } from "./devices";
import { qrSvg } from "./qrcode";
import uiHtml from "./ui/index.html" with { type: "text" };

export interface ServerHandle {
  port: number;
  url: string;
  stop(): void;
}

/** Rolling rate tracker for fps / bandwidth figures in the status API. */
export class RateTracker {
  private lastVal = 0;
  private lastT = Date.now();
  private rate = 0;

  sample(val: number): number {
    const now = Date.now();
    const dt = (now - this.lastT) / 1000;
    if (dt >= 1) {
      this.rate = (val - this.lastVal) / dt;
      this.lastVal = val;
      this.lastT = now;
    }
    return this.rate;
  }
  get current(): number {
    return this.rate;
  }
}

const MIME: Record<string, string> = {
  ".m3u8": "application/vnd.apple.mpegurl",
  ".ts": "video/mp2t",
  ".jpg": "image/jpeg",
  ".mp4": "video/mp4",
  ".svg": "image/svg+xml",
  ".html": "text/html; charset=utf-8",
};

function jsonErr(msg: string, status = 400): Response {
  return json({ ok: false, error: msg }, { status });
}

function json(data: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(data), {
    ...init,
    headers: { "Content-Type": "application/json; charset=utf-8", ...(init.headers ?? {}) },
  });
}

function corsHeaders(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Camcast-Token",
  };
}

function tokenOk(req: Request, cfg: CamcastConfig): boolean {
  if (!cfg.token) return true;
  const url = new URL(req.url);
  if (url.searchParams.get("token") === cfg.token) return true;
  return req.headers.get("x-camcast-token") === cfg.token;
}

export interface StartServerOptions {
  cfg: CamcastConfig;
  pipeline: CapturePipeline;
  version: string;
  /** Ports to try in order; first free one wins. */
  portCandidates?: number[];
}

export async function startServer(opts: StartServerOptions): Promise<ServerHandle> {
  const { cfg, pipeline, version } = opts;
  const candidates = opts.portCandidates ?? [cfg.port, ...Array.from({ length: 20 }, (_, i) => cfg.port + 1 + i)];

  // rate trackers (computed on demand by /api/status)
  const frameRate = new RateTracker();
  const byteRate = new RateTracker();
  pipeline.on("frame", (jpeg: Buffer) => {
    frameRate.sample(pipeline.frames);
    byteRate.sample(pipeline.bytesOut);
  });

  // device list cache (enumeration spawns ffmpeg; don't hammer it)
  let deviceCache: { at: number; list: CameraDevice[] } | null = null;
  async function getDevices(): Promise<CameraDevice[]> {
    if (deviceCache && Date.now() - deviceCache.at < 10_000) return deviceCache.list;
    const list = await listDevices(cfg.ffmpeg);
    deviceCache = { at: Date.now(), list };
    return list;
  }

  let activeStreams = 0;

  async function route(req: Request, url: URL): Promise<Response> {
    const path = url.pathname;
    const method = req.method;

    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    // ---- web UI (public shell; API calls behind it use the token) ----
    if (path === "/" || path === "/index.html") {
      return new Response(uiHtml as unknown as string, {
        headers: { "Content-Type": MIME[".html"], "Cache-Control": "no-store", ...corsHeaders() },
      });
    }

    if (path === "/favicon.ico" || path === "/favicon.svg") {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#0d1017"/><circle cx="16" cy="16" r="7" fill="none" stroke="#ffa657" stroke-width="2.5"/><circle cx="16" cy="16" r="2.6" fill="#ffa657"/></svg>`;
      return new Response(svg, { headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" } });
    }

    // ---- public endpoints (liveness probes stay unauthenticated) ----
    if (path === "/api/health") return json({ ok: true, version });

    // ---- everything else requires the token when one is configured ----
    if (!tokenOk(req, cfg)) {
      return jsonErr("missing or invalid token (use ?token=<your-t…r>` + ` or X-Camcast-Token header)", 401);
    }

    // ---- streams & snapshots ----
    if (path === "/snapshot.jpg" && method === "GET") {
      const frame = pipeline.latestFrame;
      if (!frame) return jsonErr("camera not producing frames yet", 503);
      return new Response(Buffer.from(frame), {
        headers: {
          "Content-Type": "image/jpeg",
          "Content-Length": String(frame.length),
          "Cache-Control": "no-store",
          ...corsHeaders(),
        },
      });
    }

    if (path === "/stream.mjpg" && method === "GET") {
      if (activeStreams >= cfg.maxClients) return jsonErr(`too many viewers (max ${cfg.maxClients})`, 503);
      return mjpegStream(cfg);
    }

    if (path.startsWith("/hls/") && cfg.hls && method === "GET") {
      return serveHls(path.slice("/hls/".length));
    }

    // ---- API ----

    if (path === "/api/status" && method === "GET") {
      const st = pipeline.status();
      return json({
        ok: true,
        version,
        ...st,
        motion: {
          enabled: cfg.motion,
          threshold: cfg.motionThreshold,
          shots: cfg.motionShots,
          events: pipelineMotionEvents(pipeline),
        },
        viewers: activeStreams,
        fps: Math.round(frameRate.current),
        kbps: Math.round((byteRate.current * 8) / 1000),
        tokenSet: Boolean(cfg.token),
        configPath: configFilePath(),
        recordingsDir: cfg.recordingsDir,
      }, { headers: corsHeaders() });
    }

    if (path === "/api/config" && method === "GET") {
      return json({ ok: true, config: publicConfig(cfg), file: configFilePath() }, { headers: corsHeaders() });
    }

    if (path === "/api/config" && method === "POST") {
      let body: Record<string, unknown>;
      try {
        body = (await req.json()) as Record<string, unknown>;
      } catch {
        return jsonErr("invalid JSON body");
      }
      const patch: Record<string, unknown> = {};
      for (const k of ["device", "inputFormat", "width", "height", "fps", "hflip", "vflip",
        "motion", "motionThreshold", "motionShots", "jpegQuality", "loopback", "maxClients", "token"] as const) {
        if (k in body) patch[k] = body[k];
      }
      const next = sanitizeConfig({ ...cfg, ...patch } as CamcastConfig);
      const needsRestart = captureAffectingChanges(cfg, patch as Partial<CamcastConfig>);
      Object.assign(cfg, next); // shared reference: pipeline sees it too
      if (needsRestart && pipeline.state !== "idle") pipeline.restart();
      if (body.persist === true) saveConfigFile(cfg);
      return json({ ok: true, restarted: needsRestart, status: pipeline.status() }, { headers: corsHeaders() });
    }

    if (path === "/api/devices" && method === "GET") {
      const list = await getDevices();
      return json({ ok: true, devices: list, current: cfg.device }, { headers: corsHeaders() });
    }

    if (path === "/api/record" && method === "POST") {
      let body: { action?: string } = {};
      try { body = (await req.json()) as { action?: string }; } catch { /* default below */ }
      const on = body.action === "start";
      pipeline.setRecording(on);
      return json({ ok: true, recording: pipeline.recording }, { headers: corsHeaders() });
    }

    if (path === "/api/snapshot" && method === "POST") {
      const frame = pipeline.latestFrame;
      if (!frame) return jsonErr("camera not producing frames yet", 503);
      const ts = new Date().toISOString().replace(/[:.]/g, "-");
      const name = `shot-${ts}.jpg`;
      await Bun.write(join(cfg.shotsDir, name), frame);
      return json({ ok: true, name, url: `/api/recordings/file/shots/${name}` }, { headers: corsHeaders() });
    }

    if (path === "/api/recordings" && method === "GET") {
      return json({ ok: true, ...listRecordings(cfg) }, { headers: corsHeaders() });
    }

    if (path.startsWith("/api/recordings/file/") && method === "GET") {
      return serveRecordingFile(cfg, path.slice("/api/recordings/file/".length));
    }

    if (path === "/api/motion/events" && method === "GET") {
      return json({ ok: true, events: pipelineMotionEvents(pipeline) }, { headers: corsHeaders() });
    }

    if (path === "/api/qrcode" && method === "GET") {
      const text = url.searchParams.get("text") ?? "";
      const scale = Math.min(12, Math.max(1, Number(url.searchParams.get("scale")) || 4));
      if (!text || text.length > 2000) return jsonErr("text param required (<=2000 chars)");
      try {
        return new Response(qrSvg(text, scale), {
          headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=3600", ...corsHeaders() },
        });
      } catch (err) {
        return jsonErr(`qr failed: ${String(err)}`, 500);
      }
    }

    return jsonErr(`not found: ${path}`, 404);
  }

  function pipelineMotionEvents(p: CapturePipeline) {
    return [...p.motionEvents];
  }

  function publicConfig(c: CamcastConfig) {
    const { token, ...rest } = c;
    return { ...rest, tokenSet: Boolean(token) };
  }

  function mjpegStream(c: CamcastConfig): Response {
    const boundary = `CamcastBoundary${crypto.randomUUID().replace(/-/g, "")}`;
    activeStreams++;
    let controller: { enqueue(chunk: Uint8Array): void } | null = null;
    let closed = false;
    const enc = new TextEncoder();

    const cleanup = () => {
      if (closed) return;
      closed = true;
      activeStreams--;
      pipeline.off("frame", onFrame);
    };

    const onFrame = (jpeg: Buffer) => {
      if (closed || !controller) return;
      try {
        controller.enqueue(enc.encode(
          `\r\n--${boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`,
        ));
        controller.enqueue(new Uint8Array(jpeg));
        controller.enqueue(enc.encode("\r\n"));
      } catch {
        cleanup();
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        controller = ctrl;
        pipeline.on("frame", onFrame);
      },
      cancel() { cleanup(); },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": `multipart/x-mixed-replace; boundary=${boundary}`,
        "Cache-Control": "no-store",
        "Connection": "keep-alive",
        ...corsHeaders(),
      },
    });
  }

  function serveHls(rel: string): Response {
    const base = resolve(pipeline.paths.hlsDir);
    const full = resolve(base, rel);
    if (!full.startsWith(base) || !existsSync(full) || !statSync(full).isFile()) {
      return jsonErr(`not found: ${rel}`, 404);
    }
    const ext = extname(full);
    const body = readFileSync(full);
    return new Response(body, {
      headers: {
        "Content-Type": MIME[ext] ?? "application/octet-stream",
        "Content-Length": String(body.length),
        "Cache-Control": "no-store",
        ...corsHeaders(),
      },
    });
  }

  function listRecordings(c: CamcastConfig) {
    const scan = (dir: string): Array<{ name: string; size: number; mtime: number }> => {
      try {
        return readdirSync(dir)
          .filter((f) => /\.(mp4|jpg)$/i.test(f))
          .map((f) => {
            const st = statSync(join(dir, f));
            return { name: f, size: st.size, mtime: Math.round(st.mtimeMs / 1000) };
          })
          .sort((a, b) => b.mtime - a.mtime)
          .slice(0, 100);
      } catch {
        return [];
      }
    };
    return { recordings: scan(c.recordingsDir), shots: scan(c.shotsDir) };
  }

  function serveRecordingFile(c: CamcastConfig, rel: string): Response {
    // rel is like "recordings/rec-001.mp4" or "shots/motion-x.jpg"
    const dirs: Record<string, string> = { recordings: c.recordingsDir, shots: c.shotsDir };
    const slash = rel.indexOf("/");
    const kind = slash < 0 ? rel : rel.slice(0, slash);
    const name = slash < 0 ? "" : rel.slice(slash + 1);
    const dir = dirs[kind];
    if (!dir || !name || name.includes("..") || name.includes("/")) return jsonErr("bad path", 400);
    const full = resolve(join(dir, name));
    if (!full.startsWith(resolve(dir)) || !existsSync(full)) return jsonErr("not found", 404);
    const ext = extname(full);
    const body = readFileSync(full);
    return new Response(body, {
      headers: {
        "Content-Type": MIME[ext] ?? "application/octet-stream",
        "Content-Length": String(body.length),
        "Content-Disposition": `attachment; filename="${name}"`,
        ...corsHeaders(),
      },
    });
  }

  // ---- bind with port fallback ----
  let server: ReturnType<typeof Bun.serve> | null = null;
  let chosenPort = 0;
  for (const port of candidates) {
    try {
      server = Bun.serve({
        hostname: cfg.bind,
        port,
        fetch(req) {
          const url = new URL(req.url);
          return route(req, url).catch((err) => jsonErr(`internal: ${String(err)}`, 500));
        },
        error() { return new Response("camcast internal error", { status: 500 }); },
      });
      // Bun.serve always assigns a concrete port (ephemeral when 0 was requested)
      chosenPort = server.port ?? port;
      break;
    } catch {
      // port busy — try the next candidate
    }
  }
  if (!server) throw new Error(`no free port in ${candidates[0]}..${candidates[candidates.length - 1]}`);

  return {
    port: chosenPort,
    url: `http://${cfg.bind === "0.0.0.0" ? "localhost" : cfg.bind}:${chosenPort}`,
    stop() { server?.stop(true); },
  };
}