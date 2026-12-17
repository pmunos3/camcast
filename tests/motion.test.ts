import { test, expect } from "bun:test";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseMotionLog, MotionWatcher } from "../src/motion";

const SAMPLE_LOG = [
  "frame:0    pts:0       pts_time:0.000000",
  "lavfi.scene_score=0.012",
  "frame:1    pts:3003    pts_time:0.100100",
  "lavfi.scene_score=0.917",
  "frame:2    pts:6006    pts_time:0.200200",
  "lavfi.scene_score=0.881",
  "garbage line without score",
].join("\n");

test("parseMotionLog extracts pts_time + scene_score pairs", () => {
  const events = parseMotionLog(SAMPLE_LOG);
  expect(events.length).toBe(3);
  expect(events[0].score).toBeCloseTo(0.012);
  expect(events[1].score).toBeCloseTo(0.917);
  expect(events[2].score).toBeCloseTo(0.881);
});

test("parseMotionLog ignores non-numeric scores", () => {
  expect(parseMotionLog("lavfi.scene_score=NaN\n")).toEqual([]);
});

test("parseMotionLog tolerates empty input", () => {
  expect(parseMotionLog("")).toEqual([]);
});

test("MotionWatcher tails a log file and respects cooldown", async () => {
  const dir = mkdtempSync(join(tmpdir(), "camcast-motion-"));
  const logPath = join(dir, "motion.log");
  writeFileSync(logPath, "", "utf8");

  const watcher = new MotionWatcher(logPath, { cooldownMs: 0, maxEvents: 10 });
  watcher.start();
  try {
    writeFileSync(logPath, SAMPLE_LOG, "utf8");
    // watcher ticks every 500ms; give it room
    const deadline = Date.now() + 3000;
    while (watcher.events.length < 3 && Date.now() < deadline) {
      await Bun.sleep(100);
    }
    expect(watcher.events.length).toBe(3);
    expect(watcher.events[1].score).toBeCloseTo(0.917);
  } finally {
    watcher.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MotionWatcher cooldown suppresses rapid duplicates", async () => {
  const dir = mkdtempSync(join(tmpdir(), "camcast-motion-cd-"));
  const logPath = join(dir, "motion.log");
  writeFileSync(logPath, "", "utf8");

  const watcher = new MotionWatcher(logPath, { cooldownMs: 60_000, maxEvents: 10 });
  watcher.start();
  try {
    writeFileSync(logPath, SAMPLE_LOG, "utf8");
    await Bun.sleep(1300);
    // first event passes; the other two are inside the cooldown window
    expect(watcher.events.length).toBe(1);
  } finally {
    watcher.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MotionWatcher recovers from a missing/recreated log", async () => {
  const dir = mkdtempSync(join(tmpdir(), "camcast-motion-rc-"));
  const logPath = join(dir, "motion.log"); // never created

  const watcher = new MotionWatcher(logPath, { cooldownMs: 0, maxEvents: 10 });
  watcher.start();
  try {
    await Bun.sleep(700); // ticks while file is missing — must not throw
    writeFileSync(logPath, SAMPLE_LOG, "utf8"); // ffmpeg creates it later
    const deadline = Date.now() + 3000;
    while (watcher.events.length < 3 && Date.now() < deadline) {
      await Bun.sleep(100);
    }
    expect(watcher.events.length).toBe(3);
  } finally {
    watcher.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});