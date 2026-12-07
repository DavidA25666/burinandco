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

  it("requires a last name", async () => {
    const res = await request("ann@example.com", { last_name: "" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/last name/);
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
