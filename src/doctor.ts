/**
 * `camcast doctor` — verify everything a webcam server needs before blaming
 * the camera: ffmpeg, the device itself, the port, and the output dirs.
 */
import { existsSync, mkdirSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { exposureWarning, isLoopbackBind, type CamcastConfig } from "./config";
import { listDevices, resolveDevice } from "./devices";
import { CapturePipeline } from "./capture";

interface Check {
  name: string;
  ok: boolean;
  critical: boolean;
  detail: string;
  hint?: string;
}

const C = {
  ok: "\x1b[32m✓\x1b[0m",
  fail: "\x1b[31m✗\x1b[0m",
  warn: "\x1b[33m!\x1b[0m",
  dim: "\x1b[2m",
  reset: "\x1b[0m",
};

export async function runDoctor(cfg: CamcastConfig): Promise<number> {
  const checks: Check[] = [];

  // 1. ffmpeg present + version
  {
    const r = spawnSync(cfg.ffmpeg, ["-version"], { encoding: "utf8", timeout: 10_000 });
    const firstLine = (r.stdout ?? "").split("\n")[0] ?? "";
    checks.push({
      name: "ffmpeg",
      ok: r.status === 0,
      critical: true,
      detail: r.status === 0 ? firstLine : `${cfg.ffmpeg} not runnable (exit ${r.status})`,
      hint: r.status !== 0 ? "install ffmpeg: pacman -S ffmpeg / winget install Gyan.FFmpeg / brew install ffmpeg" : undefined,
    });
  }

  // 2. libx264 encoder (HLS + recording need it)
  if (checks[0].ok) {
    const r = spawnSync(cfg.ffmpeg, ["-hide_banner", "-encoders"], { encoding: "utf8", timeout: 10_000 });
    const has = /libx264/.test(r.stdout ?? "");
    checks.push({
      name: "libx264 encoder",
      ok: has,
      critical: false,
      detail: has ? "available" : "missing — HLS and recording outputs will fail (MJPEG/snapshot still work)",
      hint: has ? undefined : "use an ffmpeg build with libx264 (static builds from johnvansickle.com have it)",
    });
  }

  // 3. devices
  const devices = await listDevices(cfg.ffmpeg);
  checks.push({
    name: "capture devices",
    ok: devices.length > 0,
    critical: true,
    detail: devices.length ? devices.map((d) => `${d.id} (${d.name})`).join(", ") : "none found",
    hint: devices.length ? undefined : "plug in a USB camera; on Linux check you're in the `video` group",
  });

  // 4. probe the configured device with a real 1s capture
  const device = await resolveDevice(cfg.device, cfg.ffmpeg);
  if (device && checks[0].ok) {
    const probe = new CapturePipeline({ ...cfg, device: device.id }, device.name);
    const args = [...probe.inputArgs(), "-t", "1", "-f", "null", "-"];
    const r = spawnSync(cfg.ffmpeg, ["-hide_banner", "-loglevel", "error", ...args], {
      encoding: "utf8",
      timeout: 20_000,
    });
    checks.push({
      name: `probe ${device.id}`,
      ok: r.status === 0,
      critical: true,
      detail: r.status === 0 ? `captures OK (${cfg.width}x${cfg.height}@${cfg.fps})` : (r.stderr ?? "").split("\n").slice(-2).join(" ").trim() || `exit ${r.status}`,
      hint: r.status !== 0 && process.platform === "linux"
        ? "another camcast/server may already hold the camera (UVC allows one client); or permissions: sudo usermod -aG video $USER && re-login"
        : undefined,
    });
  }

  // 5. port free (or already ours)
  {
    let ok = false;
    let detail = "";
    try {
      const s = Bun.serve({ hostname: "127.0.0.1", port: cfg.port, fetch: () => new Response("ok") });
      ok = true;
      detail = `port ${cfg.port} is free`;
      s.stop(true);
    } catch {
      detail = `port ${cfg.port} is busy (camcast will auto-increment to the next free port)`;
      ok = true; // not critical: fallback exists
    }
    checks.push({ name: "port", ok, critical: false, detail });
  }

  // 6. output dirs writable
  {
    try {
      mkdirSync(cfg.recordingsDir, { recursive: true });
      const t = join(cfg.recordingsDir, `.camcast-doctor-${process.pid}`);
      writeFileSync(t, "x");
      unlinkSync(t);
      checks.push({ name: "recordings dir", ok: true, critical: false, detail: cfg.recordingsDir });
    } catch (err) {
      checks.push({ name: "recordings dir", ok: false, critical: false, detail: String(err), hint: "pass --recordings-dir <path>" });
    }
  }

  // 7. loopback (if configured)
  if (cfg.loopback) {
    checks.push({
      name: "v4l2loopback",
      ok: existsSync(cfg.loopback),
      critical: false,
      detail: existsSync(cfg.loopback) ? `${cfg.loopback} exists` : `${cfg.loopback} not present`,
      hint: existsSync(cfg.loopback) ? undefined : "sudo modprobe v4l2loopback (Arch: pacman -S v4l2loopback-dkms)",
    });
  }

  // 8. exposure posture (informational — the app can't know your network)
  {
    const warn = exposureWarning(cfg);
    checks.push({
      name: "exposure",
      ok: warn === null,
      critical: false,
      detail: warn === null
        ? (isLoopbackBind(cfg.bind)
            ? `bound to ${cfg.bind} — local clients only`
            : `bound to ${cfg.bind} — access token required`)
        : `bound to ${cfg.bind} with no token — the camera is open to anything that can reach this host`,
      hint: warn === null ? undefined : "set a token (--token <secret> or CAMCAST_TOKEN), or go local-only with --bind 127.0.0.1",
    });
  }

  // report
  let failed = 0;
  console.log("camcast doctor\n");
  for (const c of checks) {
    const mark = c.ok ? C.ok : c.critical ? C.fail : C.warn;
    console.log(`  ${mark} ${c.name.padEnd(18)} ${c.detail}`);
    if (!c.ok) {
      failed++;
      if (c.hint) console.log(`    ${C.dim}hint: ${c.hint}${C.reset}`);
    }
  }
  console.log("");
  if (failed === 0) {
    console.log(`${C.ok} all checks passed — start with: camcast run`);
    return 0;
  }
  const criticalFailed = checks.some((c) => !c.ok && c.critical);
  console.log(criticalFailed
    ? `${C.fail} ${failed} check(s) failed (critical) — fix the hints above`
    : `${C.warn} ${failed} non-critical issue(s)`);
  return criticalFailed ? 1 : 0;
}