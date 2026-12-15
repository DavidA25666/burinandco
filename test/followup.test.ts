import { describe, it, expect, beforeEach, vi } from "vitest";
import { env } from "./setup.ts";
import { seed, readOrder, order as makeOrder } from "./helpers.ts";
import { sign } from "../netlify/shared/sign.mts";

const { default: admin } = await import("../netlify/functions/admin.mts");
const { default: proof } = await import("../netlify/functions/proof.mts");
const { default: giftCard } = await import("../netlify/functions/gift-card.mts");
const { handleCompletedSession } = await import("../netlify/shared/checkout-complete.mts");

const BASE = "https://burinandco.com";
let sent: any[] = [];
const ago = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
const unpaid = (over: any = {}) => makeOrder({ status: "proof_sent", freeProof: true, card: null, paidAt: undefined, shipping: null, lastProofSentAt: ago(30), proofSentAt: ago(30), ...over });

const call = (method: "GET" | "POST", body?: unknown, q = "") =>
  admin(new Request(`${BASE}/api/admin${q}`, { method, headers: { "x-admin-password": "pw", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) }));

beforeEach(() => {
  env.set("ADMIN_PASSWORD", "pw");
  env.set("SITE_SECRET", "site-secret-for-tests-only-0123456789");
  env.set("RESEND_API_KEY", "re_x");
  env.set("FROM_EMAIL", "Burin & Co. <studio@burinandco.com>");
  env.set("STRIPE_SECRET_KEY", "sk_test_x");
  sent = [];
  vi.stubGlobal("fetch", async (url: string, init: any) => {
    const u = String(url);
    if (u.startsWith("https://api.resend.com/emails?")) {
      return Response.json({ object: "list", has_more: false, data: [
        { id: "e1", to: ["opened@example.com"], from: "studio@burinandco.com", created_at: ago(20), subject: "Your Burin & Co. proof is ready", last_event: "opened" },
        { id: "e2", to: ["opened@example.com"], from: "hello@namesakeportraits.com", created_at: ago(20), subject: "Other site", last_event: "clicked" },
        { id: "e3", to: ["quiet@example.com"], from: "studio@burinandco.com", created_at: ago(20), subject: "Your Burin & Co. proof is ready", last_event: "delivered" },
      ] });
    }
    if (u.includes("api.resend.com/emails")) { sent.push(JSON.parse(init.body)); return Response.json({ id: "em_1" }); }
    return new Response("{}", { status: 503 });
  });
});

describe("follow-up on unpaid proofs", () => {
  it("lists only unpaid proofs, with email opens from Burin mail and proof page views", async () => {
    const a = unpaid({ customer: { name: "Ann Lee", email: "opened@example.com" }, proofViews: { first: ago(10), last: ago(5), count: 2 } });
    const b = unpaid({ customer: { name: "Bo Quiet", email: "quiet@example.com" } });
    const paid = makeOrder({ status: "customer_approved" });
    const test = unpaid({ livemode: false });
    seed(a, b, paid, test);
    const r = await (await call("GET", null, "?followup=1")).json();
    expect(r.proofs.map((p: any) => p.id).sort()).toEqual([a.id, b.id].sort());
    const pa = r.proofs.find((p: any) => p.id === a.id), pb = r.proofs.find((p: any) => p.id === b.id);
    expect(pa.emailSeen.event).toBe("opened"); // the Namesake click doesn't count
    expect(pa.proofViews.count).toBe(2);
    expect(pb.emailSeen.event).toBe("delivered");
    expect(pb.proofViews).toBeNull();
    expect(sent).toHaveLength(0);
  });

  it("previews without sending", async () => {
    const a = unpaid();
    seed(a);
    const r = await (await call("POST", { action: "followup_preview", id: a.id, note: "Hi there.\n\nDavid", offer: true })).json();
    expect(r.html).toContain("Maya,");
    expect(r.html).toContain("Hi there.");
    expect(r.html).toContain("printable gift card");
    expect(r.html).not.toMatch(/\$|% off|discount/i);
    expect(sent).toHaveLength(0);
  });

  it("sends only to the ticked proofs, records the follow-up and opens the gift-card offer", async () => {
    const a = unpaid(), b = unpaid({ customer: { name: "Bo Quiet", email: "quiet@example.com" } });
    seed(a, b);
    const r = await (await call("POST", { action: "send_followups", ids: [a.id], subject: "Checking in", note: "Hello", offer: true })).json();
    expect(r.sent).toEqual([a.id]);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toEqual(["maya@example.com"]);
    expect(sent[0].subject).toBe("Checking in");
    const saved = readOrder(a.id);
    expect(saved.offer?.kind).toBe("giftcard");
    expect(Date.parse(saved.offer!.until) - Date.now()).toBeGreaterThan(2.9 * 86_400_000);
    expect(saved.followups).toHaveLength(1);
    expect(saved.reminders ?? []).toEqual(a.reminders ?? []); // the automatic reminders aren't reset
    expect(readOrder(b.id).followups).toBeUndefined();
  });

  it("doesn't send to a proof that was paid in the meantime", async () => {
    const a = makeOrder({ status: "customer_approved" });
    seed(a);
    const r = await (await call("POST", { action: "send_followups", ids: [a.id], note: "Hello" })).json();
    expect(r.sent).toEqual([]);
    expect(sent).toHaveLength(0);
  });

  it("counts the customer opening the proof page", async () => {
    const a = unpaid();
    seed(a);
    const get = (ua: string) => proof(new Request(`${BASE}/api/proof?o=${a.id}&t=${sign(`proof:${a.id}`)}`, { headers: { "user-agent": ua } }));
    await get("Mozilla/5.0 (iPhone)");
    await get("Mozilla/5.0 (iPhone)");
    await get("Proofpoint URL scanner bot");
    expect(readOrder(a.id).proofViews?.count).toBe(2);
  });
});

describe("gift card", () => {
  const pay = (id: string) => handleCompletedSession(BASE, { status: "complete", mode: "payment", metadata: { orderId: id }, payment_intent: "pi_1", amount_total: 39500,
    collected_information: { shipping_details: { name: "Maya Rivers", address: { line1: "1 Elm St", city: "Salem", state: "MA", postal_code: "01970", country: "US" } } } });

  it("is emailed when they pay while the offer is open", async () => {
    const a = unpaid({ status: "payment_due", offer: { kind: "giftcard", until: new Date(Date.now() + 86_400_000).toISOString(), sentAt: ago(1) } });
    seed(a);
    await pay(a.id);
    const saved = readOrder(a.id);
    expect(saved.giftCard?.emailedAt).toBeTruthy();
    expect(sent.some((m) => m.subject === "Your printable Burin & Co. gift card" && m.to[0] === "maya@example.com")).toBe(true);
    const res = await giftCard(new Request(`${BASE}/api/gift-card?o=${a.id}&t=${sign(`gift:${a.id}`)}`));
    expect(res.status).toBe(200);
    expect((await res.json()).imageUrl).toContain("img=1");
  });

  it("isn't given after the offer ran out, and its link needs the card to be earned", async () => {
    const a = unpaid({ status: "payment_due", offer: { kind: "giftcard", until: ago(1), sentAt: ago(80) } });
    seed(a);
    await pay(a.id);
    expect(readOrder(a.id).giftCard).toBeUndefined();
    expect(sent.some((m) => /gift card/.test(m.subject))).toBe(false);
    expect((await giftCard(new Request(`${BASE}/api/gift-card?o=${a.id}&t=${sign(`gift:${a.id}`)}`))).status).toBe(404);
    expect((await giftCard(new Request(`${BASE}/api/gift-card?o=${a.id}&t=${sign(`proof:${a.id}`)}`))).status).toBe(404);
  });
});
