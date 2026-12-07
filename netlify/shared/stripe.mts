import { createHmac, timingSafeEqual } from "node:crypto";

// Every object we create carries the brand, so the store's records read the same as the other
// Tenfold sites' (Burin also has its own Stripe account, so revenue already splits by account).
export const SITE_KEY = "burinandco";
const tag = (parent?: string) => {
  const k = (name: string) => (parent ? `${parent}[metadata][${name}]` : `metadata[${name}]`);
  return { [k("site")]: SITE_KEY, [k("brand")]: "Burin & Co." };
};

async function stripe<T>(path: string, params?: Record<string, string>, opts: { idempotencyKey?: string } = {}): Promise<T> {
  const key = Netlify.env.get("STRIPE_SECRET_KEY");
  if (!key) throw new Error("STRIPE_SECRET_KEY is not set");
  const res = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: params ? "POST" : "GET",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/x-www-form-urlencoded",
      ...(opts.idempotencyKey ? { "Idempotency-Key": opts.idempotencyKey } : {}),
    },
    body: params ? new URLSearchParams(params) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new StripeError(data?.error?.message ?? `Stripe error ${res.status}`, data?.error?.code ?? null);
  return data as T;
}

export class StripeError extends Error {
  constructor(message: string, public code: string | null) { super(message); }
}

// Step one: save the customer's card (the shipping address comes from our own order form). Nothing is charged until they approve the proof.
// We create the Stripe customer first so the saved card is attached to it and can be charged later.
export async function createCardSetup(opts: { orderId: string; name: string; email: string; amount: number; productName: string; successUrl: string; cancelUrl: string }) {
  const customer = await stripe<{ id: string }>("customers", { email: opts.email, name: opts.name, "metadata[orderId]": opts.orderId, ...tag() });
  const params = {
    mode: "setup",
    currency: "usd",
    customer: customer.id,
    success_url: opts.successUrl,
    cancel_url: opts.cancelUrl,
    client_reference_id: opts.orderId,
    "metadata[orderId]": opts.orderId,
    "setup_intent_data[metadata][orderId]": opts.orderId,
    ...tag(),
    ...tag("setup_intent_data"),
    "setup_intent_data[description]": opts.productName,
    "custom_text[submit][message]": `You won't be charged now. We charge $${(opts.amount / 100).toLocaleString("en-US")} only when you approve your proof.`,
  };
  return stripe<{ id: string; url: string }>("checkout/sessions", params);
}

export function getCheckoutSession(id: string) {
  return stripe<any>(`checkout/sessions/${encodeURIComponent(id)}`);
}

export function getSetupIntent(id: string) {
  return stripe<{ customer: string | null; payment_method: string | null }>(`setup_intents/${encodeURIComponent(id)}`);
}

// Step two: charge the saved card when the customer approves.
export function chargeSavedCard(opts: { orderId: string; customer: string; paymentMethod: string; amount: number; description: string; email: string; attempt: number }) {
  return stripe<{ id: string; status: string; amount: number }>("payment_intents", {
    amount: String(opts.amount),
    currency: "usd",
    customer: opts.customer,
    payment_method: opts.paymentMethod,
    off_session: "true",
    confirm: "true",
    description: opts.description,
    receipt_email: opts.email,
    "metadata[orderId]": opts.orderId,
    ...tag(),
  }, { idempotencyKey: `charge-${opts.orderId}-${opts.attempt}` });
}

// Fallback when the saved card is declined or needs the bank's confirmation: a normal payment page.
export function createPaymentCheckout(opts: { orderId: string; customer?: string; email: string; amount: number; productName: string; successUrl: string; cancelUrl: string; collectShipping?: boolean }) {
  return stripe<{ id: string; url: string }>("checkout/sessions", {
    mode: "payment",
    success_url: opts.successUrl,
    cancel_url: opts.cancelUrl,
    ...(opts.customer ? { customer: opts.customer } : { customer_email: opts.email }),
    client_reference_id: opts.orderId,
    "metadata[orderId]": opts.orderId,
    "payment_intent_data[metadata][orderId]": opts.orderId,
    ...tag(),
    ...tag("payment_intent_data"),
    // Free-proof orders have no address yet: Stripe collects it (US only) and a phone for delivery.
    ...(opts.collectShipping ? { "shipping_address_collection[allowed_countries][0]": "US", "phone_number_collection[enabled]": "true" } : {}),
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": "usd",
    "line_items[0][price_data][unit_amount]": String(opts.amount),
    "line_items[0][price_data][product_data][name]": opts.productName,
  });
}

/** Closes a payment page that hasn't been paid, so it can't be used any more. Fails if it was already paid or closed. */
export function expireCheckout(id: string) {
  return stripe<{ id: string; status: string }>(`checkout/sessions/${encodeURIComponent(id)}/expire`, {});
}

export function verifyStripeSignature(payload: string, header: string | null, secret: string) {
  if (!header) return false;
  const parts = header.split(",").map((p) => p.split("=") as [string, string]);
  const t = parts.find(([k]) => k === "t")?.[1];
  const sigs = parts.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!t || sigs.length === 0) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(`${t}.${payload}`).digest("hex"));
  return sigs.some((s) => s.length === expected.length && timingSafeEqual(Buffer.from(s), expected));
}

// ---------- Added for Tenfold HQ ----------

/** True when the site runs on Stripe test keys (Deploy Previews), so its orders are test orders. */
export function stripeTestMode() {
  const key = Netlify.env.get("STRIPE_SECRET_KEY") ?? "";
  return /^(sk|rk)_test_/.test(key);
}

export function refundPayment(opts: { paymentIntent: string; amount?: number; reason?: string; orderId: string; requestId: string }) {
  return stripe<{ id: string; status: string; amount: number }>("refunds", {
    payment_intent: opts.paymentIntent,
    ...(opts.amount ? { amount: String(opts.amount) } : {}),
    reason: "requested_by_customer",
    "metadata[orderId]": opts.orderId,
    ...tag(),
    ...(opts.reason ? { "metadata[note]": opts.reason.slice(0, 400) } : {}),
  }, { idempotencyKey: `refund-${opts.orderId}-${opts.requestId}` });
}

/** The charge's real Stripe fee, for orders whose webhook didn't record it. */
export async function paymentFee(paymentIntent: string): Promise<{ chargeId: string | null; feeCents: number | null }> {
  const pi = await stripe<any>(`payment_intents/${encodeURIComponent(paymentIntent)}?expand[]=latest_charge.balance_transaction`);
  const ch = pi?.latest_charge;
  const bt = ch && typeof ch === "object" ? ch.balance_transaction : null;
  return { chargeId: typeof ch === "string" ? ch : ch?.id ?? null, feeCents: bt && typeof bt === "object" && typeof bt.fee === "number" ? bt.fee : null };
}

export function getBalanceTransaction(id: string) {
  return stripe<{ fee: number; net: number; amount: number }>(`balance_transactions/${encodeURIComponent(id)}`);
}

export function getBalance() {
  return stripe<{ available: { amount: number; currency: string }[]; pending: { amount: number; currency: string }[]; livemode: boolean }>("balance");
}

export function listPayouts(limit = 20) {
  return stripe<{ data: { id: string; amount: number; arrival_date: number; status: string; created: number }[] }>(`payouts?limit=${limit}`);
}

export function listStripeDisputes(limit = 50) {
  return stripe<{ data: { id: string; amount: number; status: string; reason: string; created: number; charge: string }[] }>(`disputes?limit=${limit}`);
}

export function getAccountMode() {
  return stripe<{ id: string; charges_enabled: boolean; payouts_enabled: boolean }>("account").catch(() => null);
}
