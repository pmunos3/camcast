import { test, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULTS, sanitizeConfig, captureAffectingChanges,
  saveConfigFile, loadConfigFile, configFilePath,
} from "../src/config";

let tmpHome = "";
let savedXdg = "";

beforeAll(() => {
  tmpHome = mkdtempSync(join(tmpdir(), "camcast-cfg-"));
  savedXdg = process.env.XDG_CONFIG_HOME ?? "";
  process.env.XDG_CONFIG_HOME = tmpHome;
});

afterAll(() => {
  if (savedXdg) process.env.XDG_CONFIG_HOME = savedXdg;
  else delete process.env.XDG_CONFIG_HOME;
  rmSync(tmpHome, { recursive: true, force: true });
});

test("sanitizeConfig fills defaults and clamps nonsense", () => {
  const cfg = sanitizeConfig({
    width: -5,
    height: Number("abc"),
    fps: 9999,
    port: 999999,
    motionThreshold: 42,
    jpegQuality: -7,
    maxClients: -3,
  });
  expect(cfg.width).toBe(64); // -5 clamps up to the 64px floor
  expect(cfg.height).toBe(DEFAULTS.height);
  expect(cfg.fps).toBe(60);
  expect(cfg.port).toBe(65535);
  expect(cfg.motionThreshold).toBe(0.95);
  expect(cfg.jpegQuality).toBe(2);
  expect(cfg.maxClients).toBe(1);
});

test("sanitizeConfig coerces types", () => {
  const cfg = sanitizeConfig({ width: "1280.6" as never, hflip: "yes" as never, fps: "24" as never });
  expect(cfg.width).toBe(1281);
  expect(cfg.hflip).toBe(true);
  expect(cfg.fps).toBe(24);
});

test("captureAffectingChanges only flags capture fields", () => {
  const base = sanitizeConfig({});
  expect(captureAffectingChanges(base, { width: 1920 })).toBe(true);
  expect(captureAffectingChanges(base, { fps: 12 })).toBe(true);
  expect(captureAffectingChanges(base, { device: "/dev/video9" })).toBe(true);
  expect(captureAffectingChanges(base, { motion: false })).toBe(true); // base default is true
  expect(captureAffectingChanges(base, { jpegQuality: 5 })).toBe(false);
  expect(captureAffectingChanges(base, { token: "***" })).toBe(false);
  expect(captureAffectingChanges(base, { maxClients: 8 })).toBe(false);
});

test("config file round-trip", () => {
  const cfg = sanitizeConfig({ width: 800, height: 600, fps: 10 });
  const path = saveConfigFile(cfg);
  expect(path).toBe(configFilePath());
  const loaded = loadConfigFile();
  expect(loaded.width).toBe(800);
  expect(loaded.height).toBe(600);
  expect(loaded.fps).toBe(10);
});

test("loadConfigFile tolerates garbage", () => {
  const { writeFileSync } = require("node:fs");
  writeFileSync(configFilePath(), "{not json!!", "utf8");
  expect(loadConfigFile()).toEqual({});
});