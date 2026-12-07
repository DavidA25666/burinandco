import type { Config } from "@netlify/functions";
import { getOrder } from "../shared/store.mts";
import { verify } from "../shared/sign.mts";
import { getProofImage } from "../shared/proof-image.mts";

// Serves the watermarked proof (see shared/proof-image.mts). The URL carries the version and caption,
// so a browser copy is safe to keep for a day.
export default async (req: Request) => {
  const url = new URL(req.url);
  const id = url.searchParams.get("o") ?? "";
  const order = verify(`proof:${id}`, url.searchParams.get("t")) ? await getOrder(id) : null;
  const jpg = order ? await getProofImage(order) : null;
  if (!jpg) return new Response("Not found", { status: 404 });
  return new Response(jpg, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=86400" } });
};

export const config: Config = { path: "/api/proof-image" };
