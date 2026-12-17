/**
 * QR code generation (server-side SVG, zero runtime deps beyond the bundled
 * qrcode-generator package). Used for phone pairing: scan → open the stream
 * or the control room on a phone.
 */
import qrcode from "qrcode-generator";

const cache = new Map<string, string>();
const CACHE_MAX = 64;

export function qrSvg(text: string, scale = 4, dark = "#0d1017", light = "#ffffff"): string {
  const key = `${scale}|${dark}|${light}|${text}`;
  const hit = cache.get(key);
  if (hit) return hit;

  const qr = qrcode(0, "M"); // typeNumber 0 = auto-fit
  qr.addData(text);
  qr.make();

  const n = qr.getModuleCount();
  const quiet = 4;
  const dim = (n + quiet * 2) * scale;

  let path = "";
  for (let row = 0; row < n; row++) {
    for (let col = 0; col < n; col++) {
      if (qr.isDark(row, col)) {
        const x = (col + quiet) * scale;
        const y = (row + quiet) * scale;
        path += `M${x} ${y}h${scale}v${scale}h-${scale}z`;
      }
    }
  }

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${dim}" height="${dim}" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges">` +
    `<rect width="100%" height="100%" fill="${light}"/><path d="${path}" fill="${dark}"/></svg>`;

  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, svg);
  return svg;
}