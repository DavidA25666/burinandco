import type { Config, Context } from "@netlify/functions";
import { STYLES, SIZES, FRAMES, CATEGORIES, type StyleId, type SizeId, type FrameId, type CategoryId, productName } from "../shared/catalog.mts";
import { filesStore, saveOrder, listOrders, type Order, type Utm } from "../shared/store.mts";
import { createCardSetup, stripeTestMode } from "../shared/stripe.mts";
import { getSettings, aiSpendThisMonth, nyDate, type Settings } from "../shared/ops-store.mts";
import { ownerTestEmails } from "../shared/ops/economics.mts";
import { triggerRender } from "../shared/render-trigger.mts";
import { notifyOwner, esc, button } from "../shared/email.mts";
import { priceCents } from "../shared/pricing.mts";

// UTM parameters the storefront kept from the visitor's landing (first and latest), for HQ's ads reports.
function readUtm(raw: FormDataEntryValue | null): Utm | null {
  try {
    const u = JSON.parse(String(raw ?? ""));
    if (!u || typeof u !== "object") return null;
    const f = (k: string) => (typeof u[k] === "string" && u[k] ? u[k].trim().slice(0, 120) : null);
    const utm: Utm = { source: f("source")?.toLowerCase() ?? null, medium: f("medium"), campaign: f("campaign"), content: f("content"), referrer: f("referrer"), landedAt: f("landedAt") };
    return utm.source || utm.referrer || utm.campaign ? utm : null;
  } catch {
    return null;
  }
}
import { cleanCaption } from "../shared/caption.mts";
import { adContext, sendLead, leadEventId } from "../shared/meta.mts";

const bad = (error: string, status = 400) => Response.json({ error }, { status });

export default async (req: Request, context: Context) => {
  if (req.method !== "POST") return bad("Method not allowed", 405);
  try {
    const settings = await getSettings();
    if (settings.maintenance) return bad("We're not taking new commissions for a short while. Please try again soon.", 503);
    const form = await req.formData();
    if (form.get("flow") === "free_proof") return await freeProof(form, req, context, settings);
    const photo = form.get("photo");
    const name = String(form.get("name") ?? "").trim().slice(0, 120);
    const email = String(form.get("email") ?? "").trim().slice(0, 200);
    const style = String(form.get("style")) as StyleId;
    const size = String(form.get("size")) as SizeId;
    const frame = String(form.get("frame")) as FrameId;
    const category = String(form.get("category")) as CategoryId;
    const ship = (k: string, max = 100) => String(form.get(`ship_${k}`) ?? "").replace(/[\n\r]/g, " ").trim().slice(0, max);
    const shipping = {
      name: ship("name"),
      phone: ship("phone", 30) || null,
      address: { line1: ship("line1"), line2: ship("line2") || null, city: ship("city"), state: ship("state", 2).toUpperCase(), postal_code: ship("zip", 10), country: "US" },
    };
    const notes = String(form.get("notes") ?? "").trim().slice(0, 600);
    const caption = cleanCaption(form.get("caption"));

    if (!(photo instanceof File) || photo.size === 0) return bad("Add a photograph.");
    if (photo.size > 5.5 * 1024 * 1024) return bad("That photo is too large. Use one under 5 MB.");
    if (!/^image\/(jpeg|png|webp)$/.test(photo.type)) return bad("Upload a JPG, PNG or WebP photo.");
    if (!name) return bad("Add your name.");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return bad("Check your email address.");
    if (!shipping.name || !shipping.address.line1 || !shipping.address.city) return bad("Add the shipping name and address.");
    if (!/^[A-Z]{2}$/.test(shipping.address.state)) return bad("Use the two-letter state code, like MA.");
    if (!/^\d{5}(-\d{4})?$/.test(shipping.address.postal_code)) return bad("Check the ZIP code.");
    if (!STYLES[style] || !SIZES[size] || SIZES[size].retired || !FRAMES[frame] || frame === "olive" || !CATEGORIES[category]) return bad("Choose a subject, style, size and frame.");

    const id = crypto.randomUUID();
    const photoKey = `photo/${id}`;
    await filesStore().set(photoKey, await photo.arrayBuffer());

    const order: Order = {
      id, createdAt: new Date().toISOString(), status: "awaiting_card",
      customer: { name, email }, category, style, size, frame, collector: false, shipping,
      price: priceCents(size, settings), notes, plaque: ["", ""], ...(caption ? { caption } : {}),
      photoKey, renders: [], changeRequests: [], history: [{ at: new Date().toISOString(), event: "Order started" }],
      livemode: !stripeTestMode(),
      ads: adContext(req, form),
      utm: { first: readUtm(form.get("utm_first")), last: readUtm(form.get("utm_last")) },
      buyerGeo: context?.geo ? {
        city: context.geo.city ?? null,
        region: context.geo.subdivision?.code ?? null,
        country: context.geo.country?.code ?? null,
        lat: typeof context.geo.latitude === "number" ? Math.round(context.geo.latitude * 100) / 100 : null,
        lng: typeof context.geo.longitude === "number" ? Math.round(context.geo.longitude * 100) / 100 : null,
      } : null,
    };

    const origin = new URL(req.url).origin;
    const session = await createCardSetup({
      orderId: id,
      name,
      email,
      amount: order.price,
      productName: productName(order),
      successUrl: `${origin}/thanks.html?session_id={CHECKOUT_SESSION_ID}`,
      cancelUrl: `${origin}/#commission`,
    });
    order.stripeSessionId = session.id;
    await saveOrder(order);
    return Response.json({ checkoutUrl: session.url });
  } catch (e) {
    console.error(e);
    return bad("Checkout couldn't start. Try again in a moment.", 500);
  }
};

// Free proof first: just the photo, subject, style, name and email. We start drawing right away, a
// person checks the proof before it goes out, and size, frame, caption and payment come on the proof page.
const FREE_DEFAULT = { size: "16x20" as SizeId, frame: "walnut" as FrameId };
const dailyCap = () => Math.max(0, Number(Netlify.env.get("FREE_PROOF_DAILY_CAP") ?? 25) || 0);

async function freeProof(form: FormData, req: Request, context: Context, settings: Settings) {
  const photo = form.get("photo");
  const clean = (k: string, max: number) => String(form.get(k) ?? "").replace(/[\n\r]/g, " ").trim().slice(0, max);
  const first = clean("first_name", 60), last = clean("last_name", 60);
  const email = clean("email", 200);
  const style = String(form.get("style")) as StyleId;
  const category = String(form.get("category")) as CategoryId;
  const notes = String(form.get("notes") ?? "").trim().slice(0, 600);

  if (!(photo instanceof File) || photo.size === 0) return bad("Add a photograph.");
  if (photo.size > 5.5 * 1024 * 1024) return bad("That photo is too large. Use one under 5 MB.");
  if (!/^image\/(jpeg|png|webp)$/.test(photo.type)) return bad("Upload a JPG, PNG or WebP photo.");
  if (!first) return bad("Add your first name.");
  if (!last) return bad("Add your last name.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return bad("Check your email address.");
  if (!STYLES[style] || !CATEGORIES[category]) return bad("Choose a subject and a style.");

  // Guardrails: one free proof per email, a daily limit, and the monthly AI budget.
  const lower = email.toLowerCase();
  const tester = ownerTestEmails(settings).includes(lower);
  const orders = await listOrders();
  if (!tester && orders.some((o) => o.freeProof && o.status !== "archived" && o.customer.email.trim().toLowerCase() === lower)) {
    return bad("We already have a free proof on the way for this email. Check your inbox (and spam folder), or write to support@burinandco.com.", 409);
  }
  const today = nyDate();
  if (!tester && orders.filter((o) => o.freeProof && nyDate(o.createdAt) === today).length >= dailyCap()) {
    return bad("We've reached today's limit of free proofs. Please try again tomorrow.", 429);
  }
  if ((await aiSpendThisMonth()) >= settings.aiMonthlyCapCents) return bad("We can't take new photographs right now. Please try again in a few days.", 503);

  const id = crypto.randomUUID();
  const photoKey = `photo/${id}`;
  await filesStore().set(photoKey, await photo.arrayBuffer());
  const name = `${first} ${last}`;
  const order: Order = {
    id, createdAt: new Date().toISOString(), status: "rendering", freeProof: true,
    customer: { name, email }, category, style, ...FREE_DEFAULT, collector: false, shipping: null,
    price: priceCents(FREE_DEFAULT.size, settings), notes, plaque: ["", ""],
    photoKey, renders: [], changeRequests: [], history: [{ at: new Date().toISOString(), event: "Free proof requested (no card)" }],
    livemode: !stripeTestMode(),
    ads: adContext(req, form),
    utm: { first: readUtm(form.get("utm_first")), last: readUtm(form.get("utm_last")) },
    buyerGeo: context?.geo ? {
      city: context.geo.city ?? null,
      region: context.geo.subdivision?.code ?? null,
      country: context.geo.country?.code ?? null,
      lat: typeof context.geo.latitude === "number" ? Math.round(context.geo.latitude * 100) / 100 : null,
      lng: typeof context.geo.longitude === "number" ? Math.round(context.geo.longitude * 100) / 100 : null,
    } : null,
  };
  await sendLead(order);
  await saveOrder(order);
  const origin = new URL(req.url).origin;
  await triggerRender(origin, id, null);
  await notifyOwner(
    `Free proof request: ${name}`,
    `<p>${esc(name)} asked for a free proof of their ${esc(CATEGORIES[category].name.toLowerCase())} (${esc(STYLES[style]!.name)}). No card yet: they choose size and frame and pay when they approve. It's rendering now, and you'll get another email when it's ready to review.</p>${button(`${origin}/admin.html#${id}`, "Open dashboard")}`,
  ).catch((e) => console.error("notify", e));
  return Response.json({ ok: true, next: "/proof-requested.html", leadEventId: leadEventId(order), value: order.price / 100 });
}

export const config: Config = { path: "/api/orders" };
