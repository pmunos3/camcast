/**
 * Camera device enumeration across Linux (V4L2 sysfs), Windows (DirectShow)
 * and macOS (AVFoundation) — all by asking ffmpeg itself, so the same code
 * path stays truthful about what capture can actually open.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface CameraDevice {
  /** What to pass back as --device: /dev/videoN (linux), dshow name (windows), index (mac). */
  id: string;
  name: string;
  platform: string;
}

/** Parse `ffmpeg -f dshow -list_devices true -i dummy` stderr into video device names.
 *
 * Two output formats exist across ffmpeg versions:
 *  - legacy: a "DirectShow video devices" banner, then bare "Name" lines per section;
 *  - modern (observed on ffmpeg 9.1 / Windows): no banners at all — every device
 *    line ends with "(video)", "(audio)" or "(none)", e.g.
 *    [in#0 @ 0x..] "OBSBOT Meet 2 StreamCamera" (video)
 * The modern form is detected per line and wins when it matches; the legacy
 * banner logic remains for older builds.
 */
export function parseDshowList(stderr: string): string[] {
  const out: string[] = [];
  const modern = /"([^"]+)"\s*\((video|audio|none)\)\s*$/;
  let inVideo = false;
  for (const raw of stderr.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(modern);
    if (m) {
      if (m[2] === "video" && !/^dummy$/i.test(m[1])) out.push(m[1]);
      continue;
    }
    if (/DirectShow (video|input) devices/i.test(line)) {
      inVideo = /video/i.test(line);
      continue;
    }
    if (/DirectShow (audio|output) devices/i.test(line)) {
      inVideo = false;
      continue;
    }
    if (inVideo) {
      const q = line.match(/"([^"]+)"/);
      if (q && !/^dummy$/i.test(q[1])) out.push(q[1]);
    }
  }
  return [...new Set(out)];
}

/** Parse `ffmpeg -f avfoundation -list_devices true -i ""` stderr into [{index, name}]. */
export function parseAvfoundationList(stderr: string): Array<{ index: string; name: string }> {
  const out: Array<{ index: string; name: string }> = [];
  let inVideo = false;
  for (const raw of stderr.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/AVFoundation video devices/i.test(line)) { inVideo = true; continue; }
    if (/AVFoundation audio devices/i.test(line)) { inVideo = false; continue; }
    if (inVideo) {
      const m = line.match(/\[(\d+)\]\s+"?([^"]+?)"?\s*$/);
      if (m) out.push({ index: m[1], name: m[2] });
    }
  }
  return out;
}

const V4L2_CAP_VIDEO_CAPTURE = 0x01;

/** List /dev/videoN nodes that expose video capture, via sysfs (no subprocess). */
export function listLinuxDevices(): CameraDevice[] {
  const out: CameraDevice[] = [];
  let nodes: string[];
  try {
    nodes = readdirSync("/dev").filter((n) => /^video\d+$/.test(n)).sort();
  } catch {
    return out;
  }
  for (const node of nodes) {
    const sysBase = join("/sys/class/video4linux", node);
    let name = node;
    try {
      name = readFileSync(join(sysBase, "name"), "utf8").trim() || node;
    } catch { /* keep node name */ }
    let include = true;
    try {
      const capsText = readFileSync(join(sysBase, "capabilities"), "utf8").trim();
      const caps = parseInt(capsText, 16);
      if (Number.isFinite(caps)) include = (caps & V4L2_CAP_VIDEO_CAPTURE) !== 0;
    } catch { /* unknown caps: include, user picks */ }
    if (include) out.push({ id: `/dev/${node}`, name, platform: "v4l2" });
  }
  return out;
}

async function runFfmpegCapture(ffmpeg: string, args: string[]): Promise<{ code: number; stderr: string }> {
  const proc = Bun.spawn([ffmpeg, ...args], { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const stderr = await new Response(proc.stderr).text();
  const code = await proc.exited;
  return { code, stderr };
}

export async function listDevices(ffmpeg = "ffmpeg"): Promise<CameraDevice[]> {
  if (process.platform === "linux") return listLinuxDevices();
  if (process.platform === "win32") {
    // dshow listing exits non-zero; stderr is the payload.
    const { stderr } = await runFfmpegCapture(ffmpeg, [
      "-hide_banner", "-loglevel", "info", "-f", "dshow", "-list_devices", "true", "-i", "dummy",
    ]);
    return parseDshowList(stderr).map((name) => ({ id: name, name, platform: "dshow" }));
  }
  if (process.platform === "darwin") {
    const { stderr } = await runFfmpegCapture(ffmpeg, [
      "-hide_banner", "-loglevel", "info", "-f", "avfoundation", "-list_devices", "true", "-i", "",
    ]);
    return parseAvfoundationList(stderr).map((d) => ({ id: d.index, name: d.name, platform: "avfoundation" }));
  }
  return [];
}

/** Resolve "" / "auto" to the first detected device. Returns null when none found. */
export async function resolveDevice(cfgDevice: string, ffmpeg = "ffmpeg"): Promise<CameraDevice | null> {
  if (cfgDevice && cfgDevice !== "auto") {
    if (process.platform === "linux") {
      const dev = listLinuxDevices().find((d) => d.id === cfgDevice);
      return dev ?? { id: cfgDevice, name: cfgDevice, platform: "v4l2" };
    }
    // Windows/macOS: user passed a name/index explicitly — trust it.
    return { id: cfgDevice, name: cfgDevice, platform: process.platform };
  }
  const devices = await listDevices(ffmpeg);
  return devices[0] ?? null;
}

export { existsSync };