import { describe, it, expect, beforeEach, vi } from "vitest";
import { blobs, env } from "./setup.ts";
import { seed, readOrder, order as makeOrder } from "./helpers.ts";
import { sign } from "../netlify/shared/sign.mts";

const { default: createOrder } = await import("../netlify/functions/create-order.mts");
const { default: proof } = await import("../netlify/functions/proof.mts");
const { handleCompletedSession } = await import("../netlify/shared/checkout-complete.mts");
const { runOrderAction } = await import("../netlify/shared/order-actions.mts");

const BASE = "https://burinandco.com";
const ctx = { geo: { country: { code: "US" } } } as any;
let calls: { url: string; body: string }[] = [];

function request(email = "ann@example.com", extra: Record<string, string> = {}) {
  const fd = new FormData();
  fd.append("flow", "free_proof");
  fd.append("photo", new File([new Uint8Array([1, 2, 3])], "car.jpg", { type: "image/jpeg" }));
  for (const [k, v] of Object.entries({ first_name: "Ann", last_name: "Lee", email, style: "engraved", category: "automobile", ...extra })) fd.append(k, v);
  return createOrder(new Request(`${BASE}/api/orders`, { method: "POST", body: fd }), ctx);
}

const ordersNow = () => [...(blobs.get("orders")?.entries() ?? [])].filter(([k]) => k.startsWith("order/")).map(([, v]) => JSON.parse(v));

beforeEach(() => {
  env.set("SITE_SECRET", "site-secret-for-tests-only-0123456789");
  env.set("STRIPE_SECRET_KEY", "sk_test_x");
  calls = [];
  vi.stubGlobal("fetch", async (url: string, init: any) => {
    calls.push({ url: String(url), body: init?.body ? String(init.body) : "" });
    if (String(url).includes("render-background")) return new Response(null, { status: 202 });
    if (String(url).includes("api.resend.com")) return Response.json({ id: "em_1" });
    if (String(url).includes("checkout/sessions")) return Response.json({ id: "cs_test_1", url: "https://checkout.stripe.com/c/pay/cs_test_1" });
    return new Response("{}", { status: 503 });
  });
});

describe("free proof first", () => {
  it("takes a photo, name and email, starts the render and asks for no card", async () => {
    const res = await request();
    expect(res.status).toBe(200);
    expect((await res.json()).next).toBe("/proof-requested.html");
    const [o] = ordersNow();
    expect(o.freeProof).toBe(true);
    expect(o.customer.name).toBe("Ann Lee");
    expect(o.card).toBeUndefined();
    expect(o.shipping).toBeNull();
    expect(o.size).toBe("16x20");
    expect(calls.some((c) => c.url.includes("render-background"))).toBe(true);
    expect(calls.some((c) => c.url.includes("stripe"))).toBe(false);
  });

  it("needs only a first name", async () => {
    const res = await request("ann@example.com", { last_name: "" });
    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe(true);
  });

  it("still requires a first name", async () => {
    const res = await request("ann@example.com", { first_name: "" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/first name/);
  });

  it("allows one free proof per email", async () => {
    expect((await request("Ann@Example.com")).status).toBe(200);
    expect((await request("ann@example.com")).status).toBe(409);
  });

  it("stops at the daily cap", async () => {
    env.set("FREE_PROOF_DAILY_CAP", "1");
    expect((await request("a@example.com")).status).toBe(200);
    expect((await request("b@example.com")).status).toBe(429);
  });

  it("on approval applies the chosen size, frame and caption at the server's price, and collects the address", async () => {
    const o = makeOrder({ status: "proof_sent", freeProof: true, card: null, paidAt: undefined, paymentIntentId: undefined, shipping: null, size: "16x20", price: 39500 });
    seed(o);
    const t = sign(`proof:${o.id}`);
    const res = await proof(new Request(`${BASE}/api/proof`, { method: "POST", body: JSON.stringify({ o: o.id, t, action: "approve", choice: { size: "12x16", frame: "ebony", caption: "1963 Sting Ray", price: 1 } }) }));
    const body = await res.json();
    expect(body.checkoutUrl).toContain("checkout.stripe.com");
    const saved = readOrder(o.id);
    expect(saved).toMatchObject({ size: "12x16", frame: "ebony", price: 29500, status: "payment_due" });
    expect(saved.caption?.toUpperCase()).toBe("1963 STING RAY");
    const stripe = calls.find((c) => c.url.includes("checkout/sessions"))!;
    expect(stripe.body).toContain("shipping_address_collection");
    expect(stripe.body).toContain("unit_amount%5D=29500");
  });

  it("lets someone who approved but didn't pay change their choice, and closes the old payment page", async () => {
    const o = makeOrder({ status: "payment_due", freeProof: true, card: null, paidAt: undefined, shipping: null, size: "16x20", frame: "walnut", price: 39500, checkoutSessionId: "cs_old" } as any);
    seed(o);
    const t = sign(`proof:${o.id}`);
    const got = await (await proof(new Request(`${BASE}/api/proof?o=${o.id}&t=${encodeURIComponent(t)}`))).json();
    expect(got.choose).toBe(true);
    expect(got.options.sizes.length).toBeGreaterThan(1);
    const res = await proof(new Request(`${BASE}/api/proof`, { method: "POST", body: JSON.stringify({ o: o.id, t, action: "approve", choice: { size: "12x16", frame: "ebony" } }) }));
    expect((await res.json()).checkoutUrl).toContain("checkout.stripe.com");
    expect(readOrder(o.id)).toMatchObject({ size: "12x16", frame: "ebony", price: 29500, status: "payment_due", checkoutSessionId: "cs_test_1" });
    expect(calls.some((c) => c.url.endsWith("checkout/sessions/cs_old/expire"))).toBe(true);
  });

  it("rejects a frame that isn't offered", async () => {
    const o = makeOrder({ status: "proof_sent", freeProof: true, card: null, paidAt: undefined, shipping: null });
    seed(o);
    const res = await proof(new Request(`${BASE}/api/proof`, { method: "POST", body: JSON.stringify({ o: o.id, t: sign(`proof:${o.id}`), action: "approve", choice: { size: "16x20", frame: "olive" } }) }));
    expect(res.status).toBe(400);
  });

  it("saves the shipping address from the payment page", async () => {
    const o = makeOrder({ status: "payment_due", freeProof: true, card: null, paidAt: undefined, shipping: null });
    seed(o);
    await handleCompletedSession(BASE, {
      status: "complete", mode: "payment", metadata: { orderId: o.id }, payment_intent: "pi_1", amount_total: 39500,
      collected_information: { shipping_details: { name: "Ann Lee", address: { line1: "1 Elm St", city: "Salem", state: "MA", postal_code: "01970", country: "US" } } },
      customer_details: { phone: "+16175550100" },
    });
    const saved = readOrder(o.id);
    expect(saved.status).toBe("customer_approved");
    expect(saved.shipping?.address.line1).toBe("1 Elm St");
    expect(saved.shipping?.phone).toBe("+16175550100");
  });

  it("renders a free proof from the dashboard for someone who left at the card page", async () => {
    const o = makeOrder({ status: "awaiting_card", card: null, paidAt: undefined, renders: [] });
    seed(o);
    const r = await runOrderAction(BASE, "regenerate", readOrder(o.id));
    expect(r.order.status).toBe("rendering");
    expect(readOrder(o.id).freeProof).toBe(true);
    expect(calls.some((c) => c.url.includes("render-background"))).toBe(true);
  });

  it("puts a personal note in place of the standard opening of the proof email", async () => {
    env.set("RESEND_API_KEY", "re_test"); env.set("FROM_EMAIL", "studio@burinandco.com");
    const o = makeOrder({ status: "needs_review", freeProof: true, card: null, paidAt: undefined });
    seed(o);
    await runOrderAction(BASE, "send_proof", readOrder(o.id), { note: "Sorry we missed you.\n\nHere is your drawing <3" });
    const mail = JSON.parse(calls.find((c) => c.url.includes("api.resend.com"))!.body);
    expect(mail.html).toContain("<p>Sorry we missed you.</p><p>Here is your drawing &lt;3</p>");
    expect(mail.html).not.toContain("is ready for your review");
    expect(mail.html).toContain("you choose the size, the frame");
  });
});

describe("payment reminders (no discounts)", async () => {
  const { dueReminder, runReminders } = await import("../netlify/shared/reminders.mts");
  const H = 3600_000, now = Date.parse("2026-12-10T15:00:00Z");
  const at = (h: number) => new Date(now - h * H).toISOString();

  it("sends day 1, then day 3, then stops", () => {
    const o = makeOrder({ status: "proof_sent", freeProof: true, card: null, paidAt: undefined, lastProofSentAt: at(25) });
    expect(dueReminder(o, now)).toBe("day1");
    o.reminders = [{ at: at(1), kind: "day1" }];
    expect(dueReminder(o, now)).toBeNull();
    o.lastProofSentAt = at(73);
    expect(dueReminder(o, now)).toBe("day3");
    o.reminders.push({ at: at(0), kind: "day3" });
    expect(dueReminder(o, now)).toBeNull();
  });

  it("skips paid orders, orders from before reminders existed, and requests for changes", () => {
    expect(dueReminder(makeOrder({ status: "proof_sent", lastProofSentAt: at(30) }), now)).toBeNull(); // paid
    expect(dueReminder(makeOrder({ status: "proof_sent", paidAt: undefined, proofSentAt: at(100) }), now)).toBeNull();
    expect(dueReminder(makeOrder({ status: "changes_requested", paidAt: undefined, lastProofSentAt: at(30) }), now)).toBeNull();
  });

  it("emails an approved-but-unpaid customer with no discount", async () => {
    env.set("RESEND_API_KEY", "re_test"); env.set("FROM_EMAIL", "studio@burinandco.com");
    const o = makeOrder({ status: "payment_due", freeProof: true, card: null, paidAt: undefined, paymentDueAt: at(26), price: 29500 });
    seed(o);
    expect((await runReminders(BASE, now)).sent).toBe(1);
    const mail = JSON.parse(calls.find((c) => c.url.includes("api.resend.com"))!.body);
    expect(mail.subject).toBe("Complete your Burin & Co. order");
    expect(mail.html).toContain("$295");
    expect(mail.html).not.toMatch(/%|discount|off/i);
    expect(readOrder(o.id).reminders).toHaveLength(1);
    expect((await runReminders(BASE, now)).sent).toBe(0);
  });
});

describe("free-proof Lead for the ads", () => {
  it("sends one CAPI Lead with the same event id the browser gets, only with consent", async () => {
    env.set("META_PIXEL_ID", "123"); env.set("META_CAPI_ACCESS_TOKEN", "tok");
    env.set("STRIPE_SECRET_KEY", "sk_live_x"); // test-mode orders never reach Meta
    const res = await request("lead@example.com", { ad_consent: "granted" });
    const body = await res.json();
    const [o] = ordersNow().filter((x) => x.customer.email === "lead@example.com");
    expect(body.leadEventId).toBe(`lead-${o.id}`);
    const capi = calls.filter((c) => c.url.includes("graph.facebook.com"));
    expect(capi).toHaveLength(1);
    const ev = JSON.parse(capi[0].body).data[0];
    expect(ev).toMatchObject({ event_name: "Lead", event_id: `lead-${o.id}` });
    await request("nolead@example.com");
    expect(calls.filter((c) => c.url.includes("graph.facebook.com"))).toHaveLength(1);
  });
});
