import { test, expect } from "bun:test";
import { qrSvg } from "../src/qrcode";

test("qrSvg produces a valid square SVG", () => {
  const svg = qrSvg("http://localhost:8787", 4);
  expect(svg.startsWith("<svg")).toBe(true);
  expect(svg.endsWith("</svg>")).toBe(true);
  const m = svg.match(/width="(\d+)" height="(\d+)"/);
  expect(m).not.toBeNull();
  expect(m![1]).toBe(m![2]); // square
  expect(svg).toContain('shape-rendering="crispEdges"');
});

test("qrSvg respects scale and quiet zone", () => {
  const a = qrSvg("hello", 2);
  const b = qrSvg("hello", 4);
  const wa = Number(a.match(/width="(\d+)"/)![1]);
  const wb = Number(b.match(/width="(\d+)"/)![1]);
  expect(wb).toBe(wa * 2);
});

test("qrSvg is deterministic and cached", () => {
  const a = qrSvg("camcast-test", 3);
  const b = qrSvg("camcast-test", 3);
  expect(a).toBe(b);
});

test("qrSvg different payloads differ", () => {
  const a = qrSvg("http://a.example", 3);
  const b = qrSvg("http://b.example", 3);
  expect(a).not.toBe(b);
});