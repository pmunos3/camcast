import { test, expect } from "bun:test";
import { parseCliArgs, flagsToConfig } from "../src/cli";

test("defaults to run command", () => {
  const args = parseCliArgs([]);
  expect(args.cmd).toBe("run");
});

test("recognizes subcommands", () => {
  expect(parseCliArgs(["devices"]).cmd).toBe("devices");
  expect(parseCliArgs(["doctor"]).cmd).toBe("doctor");
  expect(parseCliArgs(["snapshot", "out.jpg"]).cmd).toBe("snapshot");
  expect(parseCliArgs(["snapshot", "out.jpg"]).positional).toEqual(["out.jpg"]);
  expect(parseCliArgs(["autostart", "install"]).positional).toEqual(["install"]);
});

test("parses --flag value and --flag=value forms", () => {
  const a = parseCliArgs(["run", "--port", "8080", "--bind=0.0.0.0", "--device", "/dev/video2"]);
  expect(a.flags.port).toBe("8080");
  expect(a.flags.bind).toBe("0.0.0.0");
  expect(a.flags.device).toBe("/dev/video2");
});

test("parses boolean negations and shorts", () => {
  const a = parseCliArgs(["run", "--no-motion", "--no-hls", "-o"]);
  expect(a.flags["no-motion"]).toBe(true);
  expect(a.flags["no-hls"]).toBe(true);
  expect(a.flags.o).toBe(true);
});

test("flagsToConfig maps CLI flags to config fields", () => {
  const args = parseCliArgs([
    "run", "--port", "9000", "--width", "1920", "--height", "1080", "--fps", "24",
    "--motion-threshold", "0.5", "--input-format", "mjpeg", "--jpeg-quality", "4",
    "--no-motion", "--motion-shots", "--token", "sekrit",
  ]);
  const cfg = flagsToConfig(args);
  expect(cfg.port).toBe(9000);
  expect(cfg.width).toBe(1920);
  expect(cfg.height).toBe(1080);
  expect(cfg.fps).toBe(24);
  expect(cfg.motionThreshold).toBe(0.5);
  expect(cfg.inputFormat).toBe("mjpeg");
  expect(cfg.jpegQuality).toBe(4);
  expect(cfg.motion).toBe(false);
  expect(cfg.motionShots).toBe(true);
  expect(cfg.token).toBe("sekrit");
});

test("unknown flags are ignored by flagsToConfig", () => {
  const args = parseCliArgs(["run", "--banana", "42"]);
  expect(Object.keys(flagsToConfig(args))).toEqual([]);
});