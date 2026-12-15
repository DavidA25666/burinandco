import type { Config } from "@netlify/functions";
import sharp from "sharp";
import { getOrder, filesStore } from "../shared/store.mts";
import { verify } from "../shared/sign.mts";
import { customerSubject, styleInfo, SIZES, FRAMES } from "../shared/catalog.mts";

// The printable gift card a customer gets for paying within the follow-up's offer window
// (see shared/followup.mts). The link is signed and only works once the card is earned.
// ?img=1 serves the drawing without a watermark, at card size only (1200 px), never print size.
const CARD_PX = 1200;

export default async (req: Request) => {
  const url = new URL(req.url);
  const id = url.searchParams.get("o") ?? "";
  const token = url.searchParams.get("t");
  const order = verify(`gift:${id}`, token) ? await getOrder(id) : null;
  if (!order || !order.giftCard) return Response.json({ error: "This gift card link isn't valid. Use the link from your email." }, { status: 404 });

  if (url.searchParams.get("img") === "1") {
    const latest = order.renders.at(-1);
    if (!latest) return new Response("Not found", { status: 404 });
    const files = filesStore();
    const key = `gift/${order.id}/${order.renders.length}-${CARD_PX}`;
    let jpg = await files.get(key, { type: "arrayBuffer" });
    if (!jpg) {
      const render = await files.get(latest.key, { type: "arrayBuffer" });
      if (!render) return new Response("Not found", { status: 404 });
      const buf = await sharp(new Uint8Array(render)).resize(CARD_PX, CARD_PX, { fit: "inside" }).flatten({ background: "#ffffff" }).jpeg({ quality: 84 }).toBuffer();
      jpg = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
      await files.set(key, jpg);
    }
    return new Response(jpg, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=86400" } });
  }

  return Response.json({
    firstName: order.customer.name.split(" ")[0],
    subject: customerSubject(order.category),
    style: styleInfo(order.style).name,
    size: SIZES[order.size].name,
    frame: FRAMES[order.frame],
    imageUrl: `${url.origin}/api/gift-card?o=${order.id}&t=${encodeURIComponent(token!)}&img=1`,
  });
};

export const config: Config = { path: "/api/gift-card" };
