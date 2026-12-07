// Payment reminders for proofs that haven't been paid for: one a day after the proof (or after an
// approval that wasn't paid), and a last one on day 3. Burin never offers discounts, so these only
// remind. A new proof or a new approval starts the count again. Set PROOF_REMINDERS=off in Netlify
// to stop them.
import { listOrders, saveOrder, log, type Order } from "./store.mts";
import { sign } from "./sign.mts";
import { sendEmail, button, esc } from "./email.mts";
import { customerSubject } from "./catalog.mts";

const HOUR = 3600_000;
export const REMINDER_AFTER = { day1: 24 * HOUR, day3: 72 * HOUR } as const;

/** When the current wait started: the newest proof, or an approval still waiting on payment. */
function waitingSince(o: Order): number | null {
  if (o.paidAt || o.livemode === false) return null;
  // Only proofs sent (or approvals made) since reminders existed: older orders never get one.
  if (o.status === "payment_due") return Date.parse(o.paymentDueAt ?? "") || null;
  if (o.status === "proof_sent") return Date.parse(o.lastProofSentAt ?? "") || null;
  return null;
}

export function dueReminder(o: Order, now = Date.now()): "day1" | "day3" | null {
  const since = waitingSince(o);
  if (since == null) return null;
  const sent = new Set((o.reminders ?? []).map((r) => r.kind));
  if (sent.has("day3")) return null;
  if (now - since >= REMINDER_AFTER.day3) return "day3";
  if (!sent.has("day1") && now - since >= REMINDER_AFTER.day1) return "day1";
  return null;
}

export function reminderEmail(origin: string, o: Order, kind: "day1" | "day3") {
  const link = `${origin}/proof.html?o=${o.id}&t=${sign(`proof:${o.id}`)}`;
  const first = esc(o.customer.name.split(" ")[0]);
  const subj = customerSubject(o.category);
  const what = subj ? `the portrait of your ${esc(subj)}` : "your portrait";
  const approved = o.status === "payment_due";
  const price = `$${(o.price / 100).toLocaleString("en-US")}`;
  const next = approved
    ? `You approved ${what}. Complete payment of ${price} and we'll print it on cotton rag, frame it by hand and ship it free in the US.`
    : o.freeProof
      ? `Your proof of ${what} is waiting. If you love it, choose the size and frame on the proof page and pay there. We print it on cotton rag, frame it by hand and ship it free in the US.`
      : `Your proof of ${what} is waiting. Approve it and we'll print, frame and ship it.`;
  const change = approved ? "" : "<p>Not quite right? Ask for a change on the same page. Changes cost nothing.</p>";
  const last = kind === "day3"
    ? "<p>This is our last reminder. Your drawing stays on file if you want it later: just reply to this email.</p>"
    : "<p>Questions? Just reply to this email.</p>";
  return {
    to: o.customer.email,
    subject: kind === "day1" ? (approved ? "Complete your Burin & Co. order" : "Your Burin & Co. proof is waiting") : "Last reminder: your Burin & Co. proof",
    html: `<p>${first},</p><p>${next}</p>${button(link, approved ? "Complete payment" : "See your proof")}${change}${last}<p>Burin &amp; Co.</p>`,
  };
}

export async function runReminders(origin: string, now = Date.now()): Promise<{ sent: number; skipped: string | null }> {
  if ((Netlify.env.get("PROOF_REMINDERS") ?? "").toLowerCase() === "off") return { sent: 0, skipped: "PROOF_REMINDERS is off" };
  let sent = 0;
  for (const o of await listOrders()) {
    const kind = dueReminder(o, now);
    if (!kind) continue;
    // Recorded before sending so a slow email can't go out twice; a failed send is logged, not retried.
    o.reminders = [...(o.reminders ?? []), { at: new Date(now).toISOString(), kind }];
    const ok = await sendEmail(reminderEmail(origin, o, kind));
    log(o, ok ? `Payment reminder (${kind === "day1" ? "day 1" : "day 3"}) emailed` : `Payment reminder (${kind}) failed to send`);
    await saveOrder(o);
    if (ok) sent++;
  }
  return { sent, skipped: null };
}
