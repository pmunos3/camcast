/**
 * camcast CLI.
 *
 *   camcast [run] [options]        start the webcam server (default)
 *   camcast devices                list capture devices
 *   camcast doctor                 check ffmpeg, device, port, dirs
 *   camcast snapshot [out.jpg]     grab one JPEG and exit (cron/notify friendly)
 *   camcast autostart <install|remove|status>
 *   camcast version | help
 */
import { networkInterfaces } from "node:os";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import {
  DEFAULTS, type CamcastConfig, loadConfigFile, sanitizeConfig, saveConfigFile, configFilePath, exposureWarning,
} from "./config";
import { listDevices, resolveDevice } from "./devices";
import { CapturePipeline, grabSnapshot } from "./capture";
import { startServer } from "./server";
import { runDoctor } from "./doctor";
import { autostart } from "./autostart";

export const VERSION: string = pkg.version;

// ---------------------------------------------------------------- arg parsing

export interface CliArgs {
  cmd: string;
  positional: string[];
  flags: Record<string, string | boolean>;
}

const KEY_MAP: Record<string, keyof CamcastConfig> = {
  port: "port", bind: "bind", device: "device", width: "width", height: "height",
  fps: "fps", token: "token", "input-format": "inputFormat", "motion-threshold": "motionThreshold",
  loopback: "loopback", ffmpeg: "ffmpeg", "recordings-dir": "recordingsDir", "jpeg-quality": "jpegQuality",
  "max-clients": "maxClients",
};

export function parseCliArgs(argv: string[]): CliArgs {
  const out: CliArgs = { cmd: "", positional: [], flags: {} };
  let i = 0;
  // first non-flag = command (unless it's a known default-run invocation)
  const KNOWN_CMDS = new Set(["run", "devices", "doctor", "snapshot", "autostart", "version", "help", "--help", "-h"]);
  while (i < argv.length) {
    const a = argv[i];
    if (a === "--") { out.positional.push(...argv.slice(i + 1)); break; }
    if (a.startsWith("--")) {
      const body = a.slice(2);
      const eq = body.indexOf("=");
      if (eq >= 0) {
        out.flags[body.slice(0, eq)] = body.slice(eq + 1);
      } else if (body.startsWith("no-")) {
        out.flags[body] = true; // keep the full "no-x" name; flagsToConfig reads it
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          out.flags[body] = next;
          i++;
        } else {
          out.flags[body] = true;
        }
      }
      i++;
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      const body = a.slice(1);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        out.flags[body] = next;
        i++;
      } else {
        out.flags[body] = true;
      }
      i++;
      continue;
    }
    if (!out.cmd && KNOWN_CMDS.has(a)) {
      out.cmd = a;
    } else {
      out.positional.push(a);
    }
    i++;
  }
  if (!out.cmd) out.cmd = "run";
  return out;
}

export function flagsToConfig(args: CliArgs): Partial<CamcastConfig> {
  const patch: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args.flags)) {
    const field = KEY_MAP[k];
    if (field) patch[field] = v;
  }
  if (args.flags["no-motion"]) patch.motion = false;
  if (args.flags["no-hls"]) patch.hls = false;
  if (args.flags["motion-shots"]) patch.motionShots = true;
  if (args.flags["hflip"]) patch.hflip = true;
  if (args.flags["vflip"]) patch.vflip = true;
  // coerce numeric fields so callers get real numbers, not CLI strings
  for (const k of ["port", "width", "height", "fps", "motionThreshold", "jpegQuality", "maxClients"] as const) {
    const v = patch[k];
    if (v !== undefined && v !== null && v !== "") patch[k] = Number(v);
  }
  return patch as Partial<CamcastConfig>;
}

function envOverrides(): Partial<CamcastConfig> {
  const patch: Record<string, unknown> = {};
  const env = process.env;
  if (env.CAMCAST_PORT) patch.port = Number(env.CAMCAST_PORT);
  if (env.CAMCAST_BIND) patch.bind = env.CAMCAST_BIND;
  if (env.CAMCAST_DEVICE) patch.device = env.CAMCAST_DEVICE;
  if (env.CAMCAST_TOKEN) patch.token = env.CAMCAST_TOKEN;
  if (env.CAMCAST_WIDTH) patch.width = Number(env.CAMCAST_WIDTH);
  if (env.CAMCAST_HEIGHT) patch.height = Number(env.CAMCAST_HEIGHT);
  if (env.CAMCAST_FPS) patch.fps = Number(env.CAMCAST_FPS);
  return patch as Partial<CamcastConfig>;
}

// ---------------------------------------------------------------------- run

function lanUrls(port: number): string[] {
  const urls: string[] = [];
  for (const addrs of Object.values(networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === "IPv4" && !a.internal) urls.push(`http://${a.address}:${port}`);
    }
  }
  return [...new Set(urls)];
}

export async function cmdRun(args: CliArgs): Promise<number> {
  const fileCfg = loadConfigFile();
  const cfg = sanitizeConfig({
    ...DEFAULTS,
    ...fileCfg,
    ...envOverrides(),
    ...flagsToConfig(args),
  } as CamcastConfig);

  const device = await resolveDevice(cfg.device, cfg.ffmpeg);
  if (!device) {
    console.error("camcast: no capture device found. Plug in a USB camera or pass --device, then try `camcast devices`.");
    return 1;
  }
  cfg.device = device.id;

  mkdirSync(cfg.recordingsDir, { recursive: true });
  mkdirSync(cfg.shotsDir, { recursive: true });

  const pipeline = new CapturePipeline(cfg, device.name);
  pipeline.on("state", (s: string) => {
    if (s === "error") console.error(`[camcast] pipeline error: ${pipeline.lastError}`);
    if (s === "restarting") console.warn("[camcast] camera pipeline restarting…");
  });
  pipeline.on("motionShot", (p: string) => console.log(`[camcast] motion snapshot saved: ${p}`));

  console.log(`camcast v${VERSION} — starting pipeline on ${device.id} (${device.name}) ${cfg.width}x${cfg.height}@${cfg.fps}`);
  await pipeline.start();

  const server = await startServer({ cfg, pipeline, version: VERSION });

  console.log("");
  console.log(`  camcast is live`);
  console.log(`  ─────────────────────────────────────────────`);
  console.log(`  control room   ${server.url}`);
  for (const u of lanUrls(server.port)) {
    if (!server.url.includes(u.split(":")[1] + "/") || u !== `http://localhost:${server.port}`) {
      console.log(`  on your network  ${u}`);
    }
  }
  console.log(`  mjpeg stream   ${server.url}/stream.mjpg`);
  console.log(`  hls stream     ${server.url}/hls/index.m3u8`);
  console.log(`  snapshot       ${server.url}/snapshot.jpg`);
  if (cfg.token) {
    console.log(`  token required — append ?token=YOURTOKEN to URLs`);
  }
  const exposure = exposureWarning(cfg);
  if (exposure) {
    console.log(``);
    console.log(`  [!] SECURITY: ${exposure}`);
  }
  console.log(`  recordings     ${cfg.recordingsDir}`);
  console.log(`  config file    ${configFilePath()}${""}`);
  console.log("");
  console.log("  press Ctrl+C to stop");

  if (args.flags.open || args.flags.o) {
    const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
    const cmdArgs = process.platform === "win32" ? ["/c", "start", "", server.url] : [server.url];
    try { spawn(opener, cmdArgs, { stdio: "ignore", detached: true }).unref(); } catch { /* headless */ }
  }

  await new Promise<void>((resolve) => {
    const shutdown = (sig: string) => {
      console.log(`\n[camcast] ${sig} received, shutting down…`);
      resolve();
    };
    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));
  });

  server.stop();
  await pipeline.stop();
  return 0;
}

// ------------------------------------------------------------------ subcommands

export async function cmdDevices(): Promise<number> {
  const devices = await listDevices();
  if (!devices.length) {
    console.log("no capture devices found");
    return 1;
  }
  for (const d of devices) {
    console.log(`${d.id}\t${d.name}\t(${d.platform})`);
  }
  return 0;
}

export async function cmdSnapshot(args: CliArgs): Promise<number> {
  const fileCfg = loadConfigFile();
  const cfg = sanitizeConfig({ ...DEFAULTS, ...fileCfg, ...envOverrides(), ...flagsToConfig(args) } as CamcastConfig);
  const device = await resolveDevice(cfg.device, cfg.ffmpeg);
  if (!device) {
    console.error("camcast: no capture device found");
    return 1;
  }
  const out = args.positional[0] ?? `camcast-${new Date().toISOString().replace(/[:.]/g, "-")}.jpg`;
  await grabSnapshot(cfg, device.id, out);
  console.log(out);
  return 0;
}

export async function cmdDoctor(args: CliArgs): Promise<number> {
  const fileCfg = loadConfigFile();
  const cfg = sanitizeConfig({ ...DEFAULTS, ...fileCfg, ...envOverrides(), ...flagsToConfig(args) } as CamcastConfig);
  return runDoctor(cfg);
}

export async function cmdAutostart(args: CliArgs): Promise<number> {
  const action = args.positional[0] ?? args.flags.action ?? "status";
  return autostart(String(action));
}

export function help(): string {
  return `camcast v${VERSION} — turn any USB camera into an IP webcam

usage:
  camcast [run] [options]              start the server (default command)
  camcast devices                      list capture devices
  camcast doctor                       verify ffmpeg, camera, port, dirs
  camcast snapshot [out.jpg]           grab a single JPEG and exit
  camcast autostart <install|remove|status>
  camcast version
  camcast help

options:
  --port <n>            HTTP port (default ${DEFAULTS.port}; auto-increments if busy)
  --bind <addr>         bind address (default ${DEFAULTS.bind})
  --device <id>         /dev/videoN, DirectShow name, or AVFoundation index (default: first camera)
  --width <n> --height <n>   capture size (default ${DEFAULTS.width}x${DEFAULTS.height})
  --fps <n>             frame rate (default ${DEFAULTS.fps})
  --input-format <fmt>  force V4L2 input format (e.g. mjpeg)
  --token <token>       require a shared token for all access
  --ffmpeg <path>       ffmpeg binary (default: ffmpeg on PATH)
  --motion-threshold <f>  scene sensitivity 0.02..0.95 (default ${DEFAULTS.motionThreshold})
  --motion-shots        save a JPEG on every motion event
  --no-motion           disable motion detection branch
  --no-hls              disable the HLS output
  --loopback <dev>      Linux: also output to a v4l2loopback device (/dev/videoN)
  --recordings-dir <d>  where recordings & motion shots go
  --open                open the control room in a browser when ready
  --persist             (run) write the current config to the config file

config file: ${configFilePath()} (JSON; env CAMCAST_PORT/CAMCAST_DEVICE/CAMCAST_TOKEN/… also work)
`;
}

// ----------------------------------------------------------------------- main

async function main(): Promise<number> {
  const args = parseCliArgs(process.argv.slice(2));
  switch (args.cmd) {
    case "run": return cmdRun(args);
    case "devices": return cmdDevices();
    case "doctor": return cmdDoctor(args);
    case "snapshot": return cmdSnapshot(args);
    case "autostart": return cmdAutostart(args);
    case "version": case "--version": console.log(VERSION); return 0;
    case "help": case "--help": case "-h": console.log(help()); return 0;
    default:
      console.error(`camcast: unknown command "${args.cmd}"\n\n${help()}`);
      return 2;
  }
}

const isMain = import.meta.main;
if (isMain) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error("camcast fatal:", err);
      process.exit(1);
    });
}

// keep writeFileSync import used for future config write path (re-exported helper)
export { writeFileSync };