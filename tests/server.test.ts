import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sanitizeConfig, type CamcastConfig } from "../src/config";
import { CapturePipeline } from "../src/capture";
import { startServer, type ServerHandle } from "../src/server";

/**
 * Integration test: real Bun.serve server, idle pipeline (no camera needed).
 * Exercises routing, JSON API, token gating, QR endpoint, and the UI shell.
 */
let srv: ServerHandle;
let dir = "";
const TOK = "sekrit";

function makeCfg(overrides: Partial<CamcastConfig> = {}): CamcastConfig {
  return sanitizeConfig({
    port: 0, // ephemeral
    bind: "127.0.0.1",
    hls: false,
    motion: false,
    ...overrides,
    recordingsDir: dir,
    shotsDir: dir,
  });
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "camcast-srv-"));
  const cfg = makeCfg();
  const pipeline = new CapturePipeline(cfg, "testcam");
  srv = await startServer({ cfg, pipeline, version: "0.0.0-test", portCandidates: [0] });
});

afterAll(() => {
  srv?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const base = () => srv.url;

test("/api/health responds without auth", async () => {
  const r = await fetch(`${base()}/api/health`);
  expect(r.status).toBe(200);
  const j = await r.json();
  expect(j.ok).toBe(true);
  expect(j.version).toBe("0.0.0-test");
});

test("UI shell is served at /", async () => {
  const r = await fetch(`${base()}/`);
  expect(r.status).toBe(200);
  expect(r.headers.get("content-type")).toContain("text/html");
  const body = await r.text();
  expect(body).toContain("camcast");
  expect(body).toContain("<!DOCTYPE html>");
});

test("favicon served as svg", async () => {
  const r = await fetch(`${base()}/favicon.svg`);
  expect(r.status).toBe(200);
  expect(r.headers.get("content-type")).toContain("image/svg+xml");
});

test("/api/status reports pipeline + version", async () => {
  const r = await fetch(`${base()}/api/status`);
  const j = await r.json();
  expect(j.ok).toBe(true);
  expect(j.state).toBe("idle");
  expect(j.deviceName).toBe("testcam");
  expect(typeof j.viewers).toBe("number");
});

test("CORS preflight works", async () => {
  const r = await fetch(`${base()}/api/config`, { method: "OPTIONS" });
  expect(r.status).toBe(204);
  expect(r.headers.get("access-control-allow-origin")).toBe("*");
});

test("404 for unknown paths", async () => {
  const r = await fetch(`${base()}/api/nope`);
  expect(r.status).toBe(404);
});

test("snapshot 503s when no frames yet", async () => {
  const r = await fetch(`${base()}/snapshot.jpg`);
  expect(r.status).toBe(503);
});

test("QR endpoint renders svg and validates input", async () => {
  const r = await fetch(`${base()}/api/qrcode?text=${encodeURIComponent("hello world")}`);
  expect(r.status).toBe(200);
  expect(r.headers.get("content-type")).toContain("image/svg+xml");
  const body = await r.text();
  expect(body.startsWith("<svg")).toBe(true);

  const bad = await fetch(`${base()}/api/qrcode`);
  expect(bad.status).toBe(400);
});

test("config GET/POST round-trip without restart when idle", async () => {
  const r = await fetch(`${base()}/api/config`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jpegQuality: 9, maxClients: 3 }),
  });
  const j = await r.json();
  expect(j.ok).toBe(true);
  expect(j.restarted).toBe(false);

  const g = await fetch(`${base()}/api/config`);
  const gj = await g.json();
  expect(gj.config.jpegQuality).toBe(9);
  expect(gj.config.maxClients).toBe(3);
  expect(gj.config.tokenSet).toBe(false); // token never leaks in public config
});

// ---- token gating (separate server instance) ----
test("token gating: 401 without, 200 with", async () => {
  const cfg = makeCfg({ token: TOK });
  const pipeline = new CapturePipeline(cfg, "tokencam");
  const tokSrv = await startServer({ cfg, pipeline, version: "t", portCandidates: [0] });
  try {
    const noTok = await fetch(`${tokSrv.url}/api/status`);
    expect(noTok.status).toBe(401);

    const hdr = await fetch(`${tokSrv.url}/api/status`, { headers: { "X-Camcast-Token": TOK } });
    expect(hdr.status).toBe(200);

    const q = await fetch(`${tokSrv.url}/api/status?token=${TOK}`);
    expect(q.status).toBe(200);

    // health + UI stay public
    expect((await fetch(`${tokSrv.url}/api/health`)).status).toBe(200);
    expect((await fetch(`${tokSrv.url}/`)).status).toBe(200);
  } finally {
    tokSrv.stop();
  }
});
