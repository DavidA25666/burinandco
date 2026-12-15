import type { Config } from "@netlify/functions";
import { getOrder, saveOrder, log } from "../shared/store.mts";
import { verify } from "../shared/sign.mts";
import { chargeSavedCard, createPaymentCheckout, expireCheckout, StripeError } from "../shared/stripe.mts";
import { notifyOwner, button, esc } from "../shared/email.mts";
import { SIZES, FRAMES, styleInfo, customerSubject, RECEIPT_NAME, type SizeId, type FrameId } from "../shared/catalog.mts";
import { getSettings } from "../shared/ops-store.mts";
import { priceCents } from "../shared/pricing.mts";
import { cleanCaption } from "../shared/caption.mts";
import { sendPurchase, purchaseEventId } from "../shared/meta.mts";
import { activeOffer, earnGiftCard, deliverGiftCard, giftCardLink } from "../shared/followup.mts";

const BOT = /bot|crawl|spider|preview|headless|scanner|proofpoint|mimecast|barracuda|safelinks/i;

export default async (req: Request) => {
  const url = new URL(req.url);
  const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
  const id = req.method === "POST" ? body.o : url.searchParams.get("o");
  const token = req.method === "POST" ? body.t : url.searchParams.get("t");

  const order = id && verify(`proof:${id}`, token) ? await getOrder(id) : null;
  if (!order) return Response.json({ error: "This proof link isn't valid. Use the link from your email." }, { status: 404 });

  const origin = url.origin;
  const latest = order.renders.at(-1);

  // Free proof: they choose the size, frame and caption on this page before paying. Someone who
  // approved but left the payment page (or comes back from a reminder) can still change them.
  const choosing = !!order.freeProof && !order.paidAt && (order.status === "proof_sent" || order.status === "payment_due");
  const orderable = Object.entries(SIZES).filter(([, s]) => !s.retired);

  if (req.method === "GET") {
    // Counts the customer opening their proof, for the dashboard's follow-up list. Only while the
    // proof waits on them; link checkers and bots don't count.
    if ((order.status === "proof_sent" || order.status === "payment_due") && !order.paidAt && !BOT.test(req.headers.get("user-agent") ?? "")) {
      const now = new Date().toISOString();
      order.proofViews = { first: order.proofViews?.first ?? now, last: now, count: (order.proofViews?.count ?? 0) + 1 };
      if (order.proofViews.count === 1) log(order, "Customer opened the proof page");
      await saveOrder(order);
    }
    const offer = activeOffer(order);
    const settings = choosing ? await getSettings() : null;
    return Response.json({
      firstName: order.customer.name.split(" ")[0],
      style: styleInfo(order.style).name,
      size: SIZES[order.size].name,
      frame: FRAMES[order.frame],
      subject: customerSubject(order.category),
      plaque: order.plaque,
      caption: order.caption ?? "",
      version: order.renders.length,
      // The customer only hears about versions after asking for changes; earlier studio retries stay internal.
      updatedFromNotes: (order.changeRequests?.length ?? 0) > 0,
      renderUrl: latest ? `${origin}/api/proof-image?o=${order.id}&t=${encodeURIComponent(token)}&v=${order.renders.length}&c=${encodeURIComponent(order.caption ?? "")}` : null,
      price: order.price,
      // Orders from before proof-first payment were paid at checkout.
      prepaid: !order.card && !order.freeProof,
      freeProof: !!order.freeProof,
      choose: choosing,
      sizeId: order.size, frameId: order.frame,
      options: settings ? {
        sizes: orderable.map(([id, s]) => ({ id, name: s.name, price: priceCents(id, settings) })),
        frames: [{ id: "walnut", name: FRAMES.walnut }, { id: "ebony", name: FRAMES.ebony }],
      } : null,
      awaitingResponse: order.status === "proof_sent" || order.status === "payment_due",
      paymentDue: order.status === "payment_due",
      // The follow-up's gift-card offer while it's open, and the card once they've paid in time.
      giftOffer: offer ? { until: offer.until } : null,
      giftCardUrl: order.giftCard ? giftCardLink(origin, order) : null,
      // For the browser Pixel's Purchase event (deduplicated with the server's CAPI event by id).
      purchase: order.paidAt && order.card ? { eventId: purchaseEventId(order), value: order.price / 100, currency: "USD", size: order.size } : null,
    });
  }

  const awaiting = order.status === "proof_sent" || (order.status === "payment_due" && (body.action === "approve" || choosing));
  if (!awaiting) {
    return Response.json({ error: "We already have your response to this proof. We'll email you if we need anything else." }, { status: 409 });
  }
  const admin = button(`${origin}/admin.html#${order.id}`, "Open dashboard");
  const amount = `$${(order.price / 100).toFixed(2)}`;

  if (body.action === "approve") {
    const v = order.renders.length;
    // Free proof: apply what they chose (prices come from the server, never the browser), then send
    // them to a Stripe payment page that also collects the shipping address.
    if (choosing) {
      const c = body.choice ?? {};
      const size = String(c.size) as SizeId, frame = String(c.frame) as FrameId;
      if (!SIZES[size] || SIZES[size].retired || !["walnut", "ebony"].includes(frame)) return Response.json({ error: "Choose a size and frame." }, { status: 400 });
      const caption = cleanCaption(c.caption);
      order.size = size; order.frame = frame; order.price = priceCents(size, await getSettings());
      if (caption) order.caption = caption; else delete order.caption;
      order.status = "payment_due";
      order.paymentDueAt = new Date().toISOString(); order.reminders = [];
      log(order, `Customer approved version ${v}: ${SIZES[size].name}, ${FRAMES[frame].toLowerCase()}${caption ? `, caption "${caption}"` : ""}, $${(order.price / 100).toFixed(2)}; sent to payment`);
    } else if (order.card && order.status === "proof_sent") {
      order.chargeAttempts = (order.chargeAttempts ?? 0) + 1;
      try {
        const pi = await chargeSavedCard({
          orderId: order.id, customer: order.card.customer, paymentMethod: order.card.paymentMethod,
          amount: order.price, description: RECEIPT_NAME, email: order.customer.email, attempt: order.chargeAttempts,
        });
        if (pi.status !== "succeeded") throw new StripeError(`Payment ${pi.status}`, pi.status);
        order.paymentIntentId = pi.id;
        order.paidAt = new Date().toISOString();
        log(order, `Customer approved version ${v}; charged ${amount}`);
        earnGiftCard(order);
      } catch (e) {
        if (!(e instanceof StripeError)) throw e;
        // Declined, or the bank wants the customer to confirm: send them to a normal payment page.
        order.status = "payment_due";
        order.paymentDueAt = new Date().toISOString(); order.reminders = [];
        log(order, `Customer approved version ${v}; saved card not charged (${e.message})`);
      }
    } else if (!order.card) {
      log(order, `Customer approved version ${v}`);
    }

    if (order.status === "payment_due") {
      // Only the newest payment page can be paid, so an old tab can't charge an earlier size or price.
      if (order.checkoutSessionId) await expireCheckout(order.checkoutSessionId).catch(() => {});
      const session = await createPaymentCheckout({
        orderId: order.id, customer: order.card?.customer, email: order.customer.email, amount: order.price,
        productName: RECEIPT_NAME,
        collectShipping: !order.shipping?.address?.line1,
        successUrl: `${origin}/proof.html?o=${order.id}&t=${encodeURIComponent(token)}&session_id={CHECKOUT_SESSION_ID}`,
        cancelUrl: `${origin}/proof.html?o=${order.id}&t=${encodeURIComponent(token)}`,
      });
      order.checkoutSessionId = session.id;
      await saveOrder(order);
      return Response.json({ status: order.status, checkoutUrl: session.url });
    }

    order.status = "customer_approved";
    if (order.paidAt) await sendPurchase(order);
    await saveOrder(order);
    await deliverGiftCard(origin, order);
    await notifyOwner(
      `Approved: ${order.customer.name}'s portrait is ready to print`,
      `<p>${esc(order.customer.name)} approved version ${v}${order.card ? ` and their card was charged ${amount}` : ""}. Make the print file and send it to FinerWorks from your dashboard.</p>${admin}`,
    );
    return Response.json({ status: order.status, giftCardUrl: order.giftCard ? giftCardLink(origin, order) : null, purchase: order.paidAt && order.card ? { eventId: purchaseEventId(order), value: order.price / 100, currency: "USD", size: order.size } : null });
  }

  if (body.action === "changes") {
    const note = String(body.note ?? "").trim().slice(0, 1000);
    if (!note) return Response.json({ error: "Tell us what you'd like changed." }, { status: 400 });
    order.changeRequests.push({ at: new Date().toISOString(), note, version: order.renders.length });
    order.status = "changes_requested";
    log(order, "Customer requested changes");
    await saveOrder(order);
    await notifyOwner(
      `Change request: ${order.customer.name}`,
      `<p>${esc(order.customer.name)} asked for changes to version ${order.renders.length}:</p><blockquote style="border-left:3px solid #A47B2C;margin:0;padding-left:12px">${esc(note)}</blockquote>${admin}`,
    );
    return Response.json({ status: order.status });
  }

  return Response.json({ error: "Unknown action." }, { status: 400 });
};

export const config: Config = { path: "/api/proof" };
