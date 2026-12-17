/**
 * Motion detection.
 *
 * The capture pipeline runs a tiny 160x90@5fps grayscale branch through
 * ffmpeg's scene detector and prints scene scores to a log file
 * (metadata=print). This watcher tails that file, turns notable frames into
 * motion events, and applies a cooldown so one burst of movement is one event.
 */
import { statSync, openSync, readSync, closeSync } from "node:fs";

export interface MotionEvent {
  /** wall-clock ms when camcast saw it */
  t: number;
  /** ffmpeg scene score 0..1 */
  score: number;
}

export interface MotionWatcherOptions {
  cooldownMs?: number;
  maxEvents?: number;
  onEvent?: (e: MotionEvent) => void;
}

const PTS_RE = /pts_time:([\d.]+)/;
const SCORE_RE = /lavfi\.scene_score=([\d.]+)/;

/** Parse metadata=print output (pure, tested). Returns events in order. */
export function parseMotionLog(text: string): MotionEvent[] {
  const events: MotionEvent[] = [];
  let pendingTime: number | null = null;
  for (const line of text.split(/\r?\n/)) {
    const t = line.match(PTS_RE);
    if (t) {
      pendingTime = Number(t[1]);
      continue;
    }
    const s = line.match(SCORE_RE);
    if (s) {
      const score = Number(s[1]);
      if (Number.isFinite(score)) {
        events.push({ t: Date.now(), score });
        void pendingTime; // pts_time kept for future timeline features
      }
      pendingTime = null;
    }
  }
  return events;
}

export class MotionWatcher {
  private fd: number | null = null;
  private offset = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastEventAt = 0;
  readonly events: MotionEvent[] = [];

  constructor(
    private logPath: string,
    private opts: MotionWatcherOptions = {},
  ) {}

  start(): void {
    this.stop();
    try {
      this.fd = openSync(this.logPath, "r");
    } catch {
      this.fd = null; // log not created yet (ffmpeg startup); retry on first tick
    }
    const cooldown = this.opts.cooldownMs ?? 1500;
    const maxEvents = this.opts.maxEvents ?? 100;
    this.timer = setInterval(() => this.tick(cooldown, maxEvents), 500);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.fd !== null) {
      try { closeSync(this.fd); } catch { /* already gone */ }
      this.fd = null;
    }
  }

  /** Drop events (e.g. when the pipeline restarts and the log is truncated). */
  reset(): void {
    this.events.length = 0;
    this.offset = 0;
    this.lastEventAt = 0;
  }

  private tick(cooldownMs: number, maxEvents: number): void {
    // (Re)open if ffmpeg truncated/recreated the log or was slow to create it.
    let size = 0;
    try {
      size = statSync(this.logPath).size;
    } catch {
      return;
    }
    if (this.fd === null) {
      try { this.fd = openSync(this.logPath, "r"); } catch { return; }
      this.offset = 0;
    } else if (size < this.offset) {
      // file was recreated — restart from beginning
      try { closeSync(this.fd); } catch { /* ignore */ }
      this.fd = openSync(this.logPath, "r");
      this.offset = 0;
    }
    if (size === this.offset) return;

    const len = size - this.offset;
    const buf = Buffer.alloc(Math.min(len, 1 << 20));
    let read = 0;
    try {
      read = readSync(this.fd, buf, 0, buf.length, this.offset);
    } catch {
      return;
    }
    this.offset += read;
    if (read <= 0) return;

    const events = parseMotionLog(buf.slice(0, read).toString("utf8"));
    const now = Date.now();
    for (const e of events) {
      if (now - this.lastEventAt < cooldownMs) continue;
      this.lastEventAt = now;
      this.events.push(e);
      if (this.events.length > maxEvents) this.events.splice(0, this.events.length - maxEvents);
      this.opts.onEvent?.(e);
    }
  }
}