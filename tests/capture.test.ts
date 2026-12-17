import { test, expect } from "bun:test";
import { MjpegParser, escFilterPath, CapturePipeline } from "../src/capture";
import { DEFAULTS } from "../src/config";
import type { CamcastConfig } from "../src/config";

/** Minimal pipeline for pure-arg tests (hls off → no fs side effects). */
function argPipeline(over: Partial<CamcastConfig> = {}): CapturePipeline {
  return new CapturePipeline({ ...DEFAULTS, hls: false, ...over } as CamcastConfig, "testcam");
}

test("win32 input args request resolution and framerate explicitly", () => {
  const args = argPipeline({ width: 1280, height: 720, fps: 60 }).inputArgs("win32");
  expect(args).toContain("-video_size");
  expect(args[args.indexOf("-video_size") + 1]).toBe("1280x720");
  expect(args).toContain("-framerate");
  expect(args[args.indexOf("-framerate") + 1]).toBe("60");
  // mode options must precede -i
  expect(args.indexOf("-framerate")).toBeLessThan(args.indexOf("-i"));
});

test("linux input args keep v4l2 mode request", () => {
  const args = argPipeline({ fps: 30 }).inputArgs("linux");
  expect(args[0]).toBe("-f");
  expect(args[1]).toBe("v4l2");
  expect(args).toContain("-framerate");
});

/** Build a fake JPEG: SOI + payload (with 0xff fill bytes) + EOI. */
function fakeJpeg(payloadLen: number): Buffer {
  const body = Buffer.alloc(payloadLen, 0x42);
  // sprinkle 0xff fill bytes like a real encoder stream
  for (let i = 8; i < body.length - 8; i += 37) body[i] = 0xff;
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    body,
    Buffer.from([0xff, 0xd9]),
  ]);
}

test("MjpegParser splits frames pushed in one chunk", () => {
  const parser = new MjpegParser();
  const frames: Buffer[] = [];
  parser.push(Buffer.concat([fakeJpeg(50), fakeJpeg(60)]), (f) => frames.push(f));
  expect(frames.length).toBe(2);
  expect(frames[0][0]).toBe(0xff);
  expect(frames[0][1]).toBe(0xd8);
  expect(frames[1][frames[1].length - 2]).toBe(0xff);
  expect(frames[1][frames[1].length - 1]).toBe(0xd9);
});

test("MjpegParser reassembles frames split across chunks", () => {
  const parser = new MjpegParser();
  const frame = fakeJpeg(120);
  const frames: Buffer[] = [];
  // feed one byte at a time — the parser must buffer until EOI
  for (let i = 0; i < frame.length; i++) {
    parser.push(frame.subarray(i, i + 1), (f) => frames.push(f));
  }
  expect(frames.length).toBe(1);
  expect(Buffer.compare(frames[0], frame)).toBe(0);
});

test("MjpegParser handles 0xff stuffing without false EOI", () => {
  const parser = new MjpegParser();
  // 0xff followed by non-0xd9 must not terminate the frame
  const tricky = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xff, 0x00, 0x42, 0xff, 0xd9]),
  ]);
  const frames: Buffer[] = [];
  parser.push(tricky, (f) => frames.push(f));
  expect(frames.length).toBe(1);
  expect(frames[0].length).toBe(tricky.length);
});

test("MjpegParser ignores leading garbage", () => {
  const parser = new MjpegParser();
  const frames: Buffer[] = [];
  const data = Buffer.concat([Buffer.from([0x00, 0x11, 0x22]), fakeJpeg(20)]);
  parser.push(data, (f) => frames.push(f));
  expect(frames.length).toBe(1);
});

test("escFilterPath quotes and escapes", () => {
  expect(escFilterPath("/tmp/a b/motion.log")).toBe("'/tmp/a b/motion.log'");
  expect(escFilterPath("/tmp/it's.log")).toBe("'/tmp/it\\'s.log'");
  // Windows drive-letter colon must be backslash-escaped: ffmpeg's option
  // parser splits file= values on ':' and ignores the surrounding quotes.
  expect(escFilterPath("C:\\Users\\x\\log.txt")).toBe("'C\\:/Users/x/log.txt'");
});