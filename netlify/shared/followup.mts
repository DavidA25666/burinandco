// Follow-up for proofs that haven't been paid for: the dashboard lists them with whether the
// customer opened the email and the proof page, and David writes one note and presses send.
// Nothing here sends on its own. Burin never offers discounts. The only offer (David, 2026-12-15)
// is a printable gift card with their drawing, to give as a gift while the frame is made: it's
// theirs if they approve and pay within OFFER_DAYS of the follow-up.
import { listOrders, saveOrder, log, type Order } from "./store.mts";
import { sign } from "./sign.mts";
import { sendEmail, button, esc } from "./email.mts";
import { customerSubject } from "./catalog.mts";

export const OFFER_DAYS = 3;

export const DEFAULT_SUBJECT = "A quick note about your Burin & Co. proof";
export const DEFAULT_NOTE =
  "I wanted to check in on the drawing of your {subject}. If anything isn't quite right, reply to this email or tap \"Request a change\" on the proof page and the studio will redraw it at no cost.\n\nIf you love it, choose the size and frame on the proof page and we'll print it on cotton rag, frame it by hand and ship it free in the US.\n\nDavid\nBurin & Co.";

/** Waiting on the customer and not paid: the proofs worth a follow-up. */
export function isUnpaidProof(o: Order) {
  return !o.paidAt && o.livemode !== false && !o.testOverride && (o.status === "proof_sent" || o.status === "payment_due") && o.renders.length > 0;
}

/** The gift-card offer, while it's still open on this order. */
export function activeOffer(o: Order, now = Date.now()) {
  const f = o.offer;
  return f && f.kind === "giftcard" && Date.parse(f.until) > now && !o.paidAt ? f : null;
}

/** Called the moment an order is paid: if the offer was open, the gift card is theirs. Saves nothing. */
export function earnGiftCard(o: Order, now = Date.now()) {
  const f = o.offer;
  if (!f || f.kind !== "giftcard" || Date.parse(f.until) <= now || o.giftCard) return false;
  o.giftCard = { earnedAt: new Date(now).toISOString(), emailedAt: null };
  log(o, "Paid while the gift-card offer was open: printable gift card unlocked");
  return true;
}

export const giftCardLink = (origin: string, o: Order) => `${origin}/gift-card.html?o=${o.id}&t=${sign(`gift:${o.id}`)}`;

export function giftCardEmail(origin: string, o: Order) {
  const subj = customerSubject(o.category);
  return {
    to: o.customer.email,
    subject: "Your printable Burin & Co. gift card",
    html: `<p>${esc(o.customer.name.split(" ")[0])},</p><p>Thank you for your order. Here is the printable gift card with the drawing of ${subj ? `your ${esc(subj)}` : "your portrait"}, to give as a gift while the framed print is made and shipped.</p>${button(giftCardLink(origin, o), "Open your gift card")}<p>Add a To and From line on the page, then print it on letter paper and trim along the guide. It's sized to fit a standard 5 × 7 card envelope.</p><p>Burin &amp; Co.</p>`,
  };
}

/** Sends the gift-card email once, after payment. Saves the order. */
export async function deliverGiftCard(origin: string, o: Order) {
  if (!o.giftCard || o.giftCard.emailedAt) return;
  if (await sendEmail(giftCardEmail(origin, o))) {
    o.giftCard.emailedAt = new Date().toISOString();
    log(o, "Gift card emailed to the customer");
  } else log(o, "Gift card email failed to send");
  await saveOrder(o);
}

// "Friday, December 18th" in New York time.
const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th"}`;
const longDay = (iso: string) => {
  const d = new Date(iso);
  const day = Number(d.toLocaleDateString("en-US", { day: "numeric", timeZone: "America/New_York" }));
  return `${d.toLocaleDateString("en-US", { weekday: "long", timeZone: "America/New_York" })}, ${d.toLocaleDateString("en-US", { month: "long", timeZone: "America/New_York" })} ${ordinal(day)}`;
};

export function proofLink(origin: string, o: Order) {
  return `${origin}/proof.html?o=${o.id}&t=${sign(`proof:${o.id}`)}`;
}

export function followupEmail(origin: string, o: Order, opts: { subject?: string | null; note?: string | null; offer?: boolean; until?: string }) {
  const first = esc(o.customer.name.split(" ")[0]);
  const subj = customerSubject(o.category);
  const raw = String(opts.note ?? "").trim().slice(0, 3000) || DEFAULT_NOTE;
  const note = raw.replaceAll("{subject}", subj || "car").replaceAll("{first}", o.customer.name.split(" ")[0]);
  const paras = note.split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, "<br>")}</p>`).join("");
  const token = sign(`proof:${o.id}`);
  const img = `${origin}/api/proof-image?o=${o.id}&t=${encodeURIComponent(token)}&v=${o.renders.length}&c=${encodeURIComponent(o.caption ?? "")}`;
  const offer = opts.offer && opts.until
    ? `<div style="border:1px solid #B8955A;background:#FBF7EF;padding:14px 16px;margin:20px 0;font-family:Arial,sans-serif;font-size:15px;line-height:1.5">
        <strong style="font-size:16px">Giving this as a gift?</strong><br>
        Approve and complete your order by ${esc(longDay(opts.until))}, and we'll email you a printable gift card with your drawing on it to give as a gift while the framed print is made and shipped.</div>`
    : "";
  return {
    to: o.customer.email,
    subject: String(opts.subject ?? "").trim().slice(0, 150) || DEFAULT_SUBJECT,
    html: `<p>${first},</p>${paras}<p style="margin:20px 0"><a href="${proofLink(origin, o)}"><img src="${img}" alt="Your proof" width="480" style="display:block;width:100%;max-width:480px;height:auto;border:1px solid #E4DED3"></a></p>${offer}${button(proofLink(origin, o), o.status === "payment_due" ? "Complete your order" : "See your proof")}`,
  };
}

// ---------- Resend: did they open the email? ----------
// Resend keeps each email's newest event (delivered, opened, clicked, bounced). Opens only show
// when open tracking is on for burinandco.com in Resend. The Resend account is shared with other
// Tenfold sites, so only mail from burinandco.com counts.

// Resend writes times like "2026-12-14 22:13:42.674981+00".
const resendTime = (s: string) => Date.parse(s.replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00"));

export interface EmailSeen { event: string; at: string; subject: string }

export async function emailEvents(addresses: string[], since: string): Promise<{ byAddress: Record<string, EmailSeen>; error: string | null }> {
  const key = Netlify.env.get("RESEND_API_KEY");
  const want = new Set(addresses.map((a) => a.toLowerCase()));
  const byAddress: Record<string, EmailSeen> = {};
  if (!key) return { byAddress, error: "RESEND_API_KEY is not set" };
  const rank: Record<string, number> = { clicked: 4, opened: 3, delivered: 2, sent: 1 };
  let after: string | null = null;
  try {
    // Resend allows about 2 calls a second; 12 pages covers the last 1,200 emails across the account.
    for (let page = 0; page < 12; page++) {
      if (page) await new Promise((r) => setTimeout(r, 500));
      const url = `https://api.resend.com/emails?limit=100${after ? `&after=${after}` : ""}`;
      const res = await fetch(url, { headers: { Authorization: `Bearer ${key}` } });
      if (!res.ok) return { byAddress, error: res.status === 429 ? "Resend is rate limiting, try again in a minute" : `Resend ${res.status}` };
      const body = await res.json() as { data?: { id: string; to: string[]; from: string; created_at: string; subject: string; last_event: string }[]; has_more?: boolean };
      const rows = body.data ?? [];
      for (const e of rows) {
        if (!/burinandco\.com/i.test(e.from)) continue;
        const to = (e.to ?? []).map((t) => t.toLowerCase()).find((t) => want.has(t));
        if (!to) continue;
        // Keep the strongest sign of life across their emails: a click beats an open beats a delivery.
        const prev = byAddress[to];
        const ev = e.last_event ?? "sent";
        if (!prev || (rank[ev] ?? 0) > (rank[prev.event] ?? 0) || (ev === "bounced" && !prev)) {
          byAddress[to] = { event: ev, at: e.created_at, subject: e.subject };
        }
      }
      const oldest = rows.at(-1)?.created_at;
      if (!body.has_more || !rows.length || (oldest && resendTime(oldest) < Date.parse(since))) break;
      after = rows.at(-1)!.id;
    }
    return { byAddress, error: null };
  } catch (e) {
    return { byAddress, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function unpaidProofs(origin: string) {
  const orders = (await listOrders()).filter(isUnpaidProof);
  const since = orders.map((o) => o.proofSentAt ?? o.createdAt).sort()[0] ?? new Date().toISOString();
  const { byAddress, error } = orders.length ? await emailEvents(orders.map((o) => o.customer.email), since) : { byAddress: {}, error: null };
  return {
    emailError: error,
    offerDays: OFFER_DAYS,
    proofs: orders.map((o) => ({
      id: o.id,
      name: o.customer.name,
      email: o.customer.email,
      status: o.status,
      subject: customerSubject(o.category),
      freeProof: !!o.freeProof,
      proofSentAt: o.lastProofSentAt ?? o.proofSentAt ?? null,
      versions: o.renders.length,
      reminders: (o.reminders ?? []).map((r) => r.kind),
      proofViews: o.proofViews ?? null,
      emailSeen: byAddress[o.customer.email.toLowerCase()] ?? null,
      followups: o.followups ?? [],
      offer: activeOffer(o),
      imageUrl: `${origin}/api/proof-image?o=${o.id}&t=${encodeURIComponent(sign(`proof:${o.id}`))}&v=${o.renders.length}&c=${encodeURIComponent(o.caption ?? "")}`,
    })),
  };
}

export interface FollowupInput { ids: string[]; subject?: string | null; note?: string | null; offer?: boolean }

/** Sends David's follow-up to each order he ticked. Returns who got it and who didn't. */
export async function sendFollowups(origin: string, input: FollowupInput, now = Date.now()) {
  const until = new Date(now + OFFER_DAYS * 86_400_000).toISOString();
  const all = await listOrders();
  const sent: string[] = [], failed: { id: string; reason: string }[] = [];
  for (const id of input.ids.slice(0, 200)) {
    const o = all.find((x) => x.id === id);
    if (!o || !isUnpaidProof(o)) { failed.push({ id, reason: "Not an unpaid proof any more" }); continue; }
    const offer = !!input.offer;
    const ok = await sendEmail(followupEmail(origin, o, { subject: input.subject, note: input.note, offer, until }));
    if (!ok) { failed.push({ id, reason: "The email didn't send" }); continue; }
    // A newer follow-up with the offer gives them a fresh deadline; one without it leaves an open offer alone.
    if (offer) o.offer = { kind: "giftcard", until, sentAt: new Date(now).toISOString() };
    o.followups = [...(o.followups ?? []), { at: new Date(now).toISOString(), offer: offer ? "giftcard" : null }];
    log(o, `Follow-up emailed from the dashboard${offer ? `, with the printable gift card if they pay by ${until.slice(0, 10)}` : ""}`);
    await saveOrder(o);
    sent.push(id);
  }
  return { sent, failed };
}
