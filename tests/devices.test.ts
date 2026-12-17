import { test, expect } from "bun:test";
import { parseDshowList, parseAvfoundationList } from "../src/devices";

test("parseDshowList extracts video device names", () => {
  const stderr = [
    "[dshow @ 000001f2a] DirectShow video devices",
    '[dshow @ 000001f2a]  "Integrated Camera"',
    '[dshow @ 000001f2a]  "Logitech Brio 100"',
    "[dshow @ 000001f2a] DirectShow audio devices",
    '[dshow @ 000001f2a]  "Microphone (Realtek Audio)"',
    "[dshow @ 000001f2a] Done",
  ].join("\r\n");
  expect(parseDshowList(stderr)).toEqual(["Integrated Camera", "Logitech Brio 100"]);
});

test("parseDshowList handles the 'both video and audio' suffix", () => {
  const stderr = [
    "[dshow @ 000001f2a] DirectShow video devices (some may be both video and audio)",
    '[dshow @ 000001f2a]  "OBS Camera"',
    "[dshow @ 000001f2a] DirectShow audio devices",
    '[dshow @ 000001f2a]  "Desktop Audio"',
  ].join("\n");
  expect(parseDshowList(stderr)).toEqual(["OBS Camera"]);
});

test("parseDshowList skips dummy and dedupes", () => {
  const stderr = [
    "DirectShow video devices",
    ' "dummy"',
    ' "Cam A"',
    ' "Cam A"',
  ].join("\n");
  expect(parseDshowList(stderr)).toEqual(["Cam A"]);
});

test("parseAvfoundationList extracts indexed video devices", () => {
  const stderr = [
    "[AVFoundation input device @ 0x7f9] AVFoundation video devices:",
    '[AVFoundation input device @ 0x7f9] [0] FaceTime HD Camera',
    '[AVFoundation input device @ 0x7f9] [1] Capture screen 0',
    "[AVFoundation input device @ 0x7f9] AVFoundation audio devices:",
    '[AVFoundation input device @ 0x7f9] [0] MacBook Pro Microphone',
  ].join("\n");
  expect(parseAvfoundationList(stderr)).toEqual([
    { index: "0", name: "FaceTime HD Camera" },
    { index: "1", name: "Capture screen 0" },
  ]);
});

test("parsers tolerate empty input", () => {
  expect(parseDshowList("")).toEqual([]);
  expect(parseAvfoundationList("")).toEqual([]);
});