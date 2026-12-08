import sharp from "sharp";
import { createHash } from "node:crypto";
import { filesStore, type Order } from "./store.mts";
import { WATERMARK_TILE } from "./watermark-tile.mts";
import { composePrint } from "./print-file.mts";
import { printPixels } from "./catalog.mts";

// The customer's proof: laid out like the print (shape and caption), sharp enough to check every
// detail on screen, but watermarked edge to edge and only 1100 px, so it can't stand in for the print.
// Building it takes several seconds, so it's saved once per version, size and caption, and made ahead
// of time when the proof is emailed (warmProofImage), so the customer never waits.

// Proof size and watermark strength. The watermark tile was drawn for 1600 px proofs, so it's scaled
// down with the image (same size and spacing on screen) and its opacity raised by WATERMARK_STRENGTH.
// Changing any of these makes a new cache key (PROOF_STYLE), so proofs already sent are rebuilt.
const PROOF_PX = 1100;
const JPEG_QUALITY = 68;
const WATERMARK_STRENGTH = 1.4;
const PROOF_STYLE = `w${PROOF_PX}-${WATERMARK_STRENGTH}-${JPEG_QUALITY}`;

let tile: Promise<Buffer> | null = null;
function proofTile() {
  tile ??= (async () => {
    const { data, info } = await sharp(WATERMARK_TILE).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    for (let i = 3; i < data.length; i += 4) data[i] = Math.min(255, Math.round(data[i] * WATERMARK_STRENGTH));
    return sharp(data, { raw: info }).resize(Math.round((info.width * PROOF_PX) / 1600)).png().toBuffer();
  })().catch((e) => { tile = null; throw e; });
  return tile;
}

export function proofImageKey(order: Order) {
  // The layout depends on the size and caption, which can change after the render.
  const layout = createHash("sha1").update(`${order.size}|${order.caption ?? ""}`).digest("hex").slice(0, 10);
  return `proof/${order.id}/${order.renders.length}-${layout}-${PROOF_STYLE}`;
}

export async function getProofImage(order: Order): Promise<ArrayBuffer | null> {
  const latest = order.renders.at(-1);
  if (!latest) return null;
  const files = filesStore();
  const key = proofImageKey(order);
  const cached = await files.get(key, { type: "arrayBuffer" });
  if (cached) return cached;
  const render = await files.get(latest.key, { type: "arrayBuffer" });
  if (!render) return null;
  const print = printPixels(order.size, order.category);
  const scale = PROOF_PX / Math.max(print.width, print.height);
  const laid = await composePrint(new Uint8Array(render), Math.round(print.width * scale), Math.round(print.height * scale), order.caption);
  const small = await laid.png().toBuffer();
  const buf = await sharp(small).composite([{ input: await proofTile(), tile: true }]).jpeg({ quality: JPEG_QUALITY }).toBuffer();
  const jpg = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
  await files.set(key, jpg);
  return jpg;
}

/** Builds and saves the proof image now. Never throws: the page can still build it on first view. */
export async function warmProofImage(order: Order) {
  try { await getProofImage(order); } catch (e) { console.error("proof image", order.id, e); }
}
