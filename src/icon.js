// Draws the app icon (a leaf-shaped drop on green) as a palette PNG, so no image files are needed.
const PALETTE = [31, 77, 58, 143, 208, 142, 31, 77, 58];
function crc(b) {
  let c = ~0;
  for (const x of b) { c ^= x; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; }
  return ~c >>> 0;
}
function chunk(type, data) {
  const out = new Uint8Array(data.length + 12), v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  v.setUint32(data.length + 8, crc(out.subarray(4, data.length + 8)));
  return out;
}
export async function iconPng(n) {
  const raw = new Uint8Array((n + 1) * n);
  for (let y = 0; y < n; y++) for (let x = n * 0.3 | 0; x < n * 0.7; x++) {
    const u = x / n - 0.5, v = y / n - 0.5;
    const leaf = (u + 0.2) * (u + 0.2) + v * v < 0.1296 && (u - 0.2) * (u - 0.2) + v * v < 0.1296;
    const vein = Math.abs(u) < 0.012 && v > -0.14;
    raw[y * (n + 1) + 1 + x] = leaf ? (vein ? 2 : 1) : 0;
  }
  const z = new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
  const head = new Uint8Array(13), hv = new DataView(head.buffer);
  hv.setUint32(0, n); hv.setUint32(4, n); head[8] = 8; head[9] = 3;
  return new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("PLTE", new Uint8Array(PALETTE)), chunk("IDAT", z), chunk("IEND", new Uint8Array())]);
}
