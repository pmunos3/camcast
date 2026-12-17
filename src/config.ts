/**
 * camcast configuration: defaults, config file handling, validation.
 *
 * Precedence (low → high): built-in defaults < config file < CLI flags < env.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface CamcastConfig {
  /** Device path (Linux: /dev/video0) or name (Windows dshow / macOS avfoundation). "" = first capture device. */
  device: string;
  /** Force input pix format on V4L2 ("" = let the driver negotiate). e.g. "mjpeg". */
  inputFormat: string;
  width: number;
  height: number;
  fps: number;
  hflip: boolean;
  vflip: boolean;
  port: number;
  bind: string;
  /** Optional shared token. When set, streams + API require ?token=<your-t…r>` + ` or X-Camcast-Token header. */
  token: string;
  motion: boolean;
  motionThreshold: number;
  /** Save a JPEG snapshot whenever a motion event fires. */
  motionShots: boolean;
  hls: boolean;
  maxClients: number;
  /** ffmpeg MJPEG quality, -q:v scale (2 = best .. 31 = worst). */
  jpegQuality: number;
  recordingsDir: string;
  shotsDir: string;
  /** Linux only: v4l2loopback output device (e.g. /dev/video10) so other apps see camcast as a camera. "" = off. */
  loopback: string;
  /** ffmpeg binary (name or absolute path). */
  ffmpeg: string;
}

export const DEFAULTS: CamcastConfig = {
  device: "",
  inputFormat: "",
  width: 1280,
  height: 720,
  fps: 30,
  hflip: false,
  vflip: false,
  port: 8080,
  bind: "0.0.0.0",
  token: "",
  motion: true,
  motionThreshold: 0.25,
  motionShots: false,
  hls: true,
  maxClients: 8,
  jpegQuality: 5,
  recordingsDir: "",
  shotsDir: "",
  loopback: "",
  ffmpeg: "ffmpeg",
};

export function platformDataDir(): string {
  const home = homedir();
  if (process.platform === "win32") {
    return join(process.env.APPDATA ?? join(home, "AppData", "Roaming"), "camcast");
  }
  if (process.platform === "darwin") {
    return join(home, "Library", "Application Support", "camcast");
  }
  return join(process.env.XDG_CONFIG_HOME ?? join(home, ".config"), "camcast");
}

export function configFilePath(): string {
  return join(platformDataDir(), "config.json");
}

export function defaultRecordingsDir(): string {
  return join(homedir(), "Videos", "camcast");
}

export function loadConfigFile(): Partial<CamcastConfig> {
  try {
    const raw = readFileSync(configFilePath(), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    return {};
  } catch {
    return {};
  }
}

export function saveConfigFile(cfg: CamcastConfig): string {
  const dir = platformDataDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const path = configFilePath();
  writeFileSync(path, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  return path;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Coerce + clamp every field so a bad config file or CLI flag can never crash the pipeline. */
export function sanitizeConfig(input: Partial<CamcastConfig>): CamcastConfig {
  const cfg: CamcastConfig = { ...DEFAULTS, ...input };
  cfg.device = String(cfg.device ?? "").trim();
  cfg.inputFormat = String(cfg.inputFormat ?? "").trim();
  cfg.width = clamp(Math.round(Number(cfg.width) || DEFAULTS.width), 64, 4096);
  cfg.height = clamp(Math.round(Number(cfg.height) || DEFAULTS.height), 64, 4096);
  cfg.fps = clamp(Math.round(Number(cfg.fps) || DEFAULTS.fps), 1, 60);
  cfg.hflip = Boolean(cfg.hflip);
  cfg.vflip = Boolean(cfg.vflip);
  cfg.port = clamp(Math.round(Number(cfg.port) || DEFAULTS.port), 1, 65535);
  cfg.bind = String(cfg.bind || DEFAULTS.bind).trim();
  cfg.token = String(cfg.token ?? "").trim();
  cfg.motion = Boolean(cfg.motion);
  cfg.motionThreshold = clamp(Number(cfg.motionThreshold) || DEFAULTS.motionThreshold, 0.02, 0.95);
  cfg.motionShots = Boolean(cfg.motionShots);
  cfg.hls = Boolean(cfg.hls);
  cfg.maxClients = clamp(Math.round(Number(cfg.maxClients) || DEFAULTS.maxClients), 1, 64);
  cfg.jpegQuality = clamp(Math.round(Number(cfg.jpegQuality) || DEFAULTS.jpegQuality), 2, 31);
  cfg.loopback = String(cfg.loopback ?? "").trim();
  cfg.ffmpeg = String(cfg.ffmpeg || DEFAULTS.ffmpeg).trim();
  cfg.recordingsDir = String(cfg.recordingsDir || defaultRecordingsDir()).trim();
  cfg.shotsDir = String(cfg.shotsDir || join(cfg.recordingsDir, "shots")).trim();
  return cfg;
}

/** Fields that require an ffmpeg pipeline restart when changed. */
export const CAPTURE_FIELDS = new Set<keyof CamcastConfig>([
  "device", "inputFormat", "width", "height", "fps", "hflip", "vflip", "motion", "motionThreshold", "loopback", "ffmpeg",
]);

export function captureAffectingChanges(before: CamcastConfig, after: Partial<CamcastConfig>): boolean {
  for (const key of Object.keys(after) as (keyof CamcastConfig)[]) {
    if (CAPTURE_FIELDS.has(key) && before[key] !== after[key]) return true;
  }
  return false;
}

/** True when the bind address only accepts connections from this machine. */
export function isLoopbackBind(bind: string): boolean {
  const b = bind.trim().toLowerCase();
  return b === "localhost" || b === "::1" || b === "[::1]" || /^127\./.test(b);
}

/**
 * Exposure posture warning: non-null when the server is reachable from
 * outside this machine but no access token is configured. The app cannot
 * know a user's network (home LAN, office, VPS, mesh), so it never blocks
 * startup — it tells them, and doctor reports the same posture.
 */
export function exposureWarning(cfg: Pick<CamcastConfig, "bind" | "token">): string | null {
  if (isLoopbackBind(cfg.bind)) return null;
  if (cfg.token) return null;
  return `bound to ${cfg.bind} with no access token — anyone who can reach this machine can view and control the camera. `
    + `Set a token (--token <secret> or CAMCAST_TOKEN) or go local-only with --bind 127.0.0.1.`;
}