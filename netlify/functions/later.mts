import type { Config } from "@netlify/functions";
import { createHash } from "node:crypto";
import { opsStore, nyDate } from "../shared/ops-store.mts";
import { sendEmail, notifyOwner, esc, button, SITE_DOMAIN } from "../shared/email.mts";

// "No photo handy? Send it later": emails the visitor a link that brings back their choices.
// The link carries only the choices (never the email). Replies with a photo land in the support inbox.
const ALLOWED: Record<string, string[]> = {
  category: ["automobile", "yacht", "aircraft", "other"],
  style: ["engraved", "studio", "heritage"],
  size: ["12x16", "16x20"],
  frame: ["walnut", "ebony"],
};
const STYLE_NAME: Record<string, string> = { engraved: "Engraved", studio: "Studio", heritage: "Heritage" };
const SIZE_NAME: Record<string, string> = { "12x16": "16 × 12 in", "16x20": "20 × 16 in" };
const FRAME_NAME: Record<string, string> = { walnut: "dark walnut", ebony: "black oak" };

export default async (req: Request) => {
  if (req.method !== "POST") return new Response(null, { status: 405 });
  let body: any;
  try { body = JSON.parse((await req.text()).slice(0, 4000)); } catch { return Response.json({ error: "Bad request" }, { status: 400 }); }
  const email = String(body?.email ?? "").trim().toLowerCase().slice(0, 200);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return Response.json({ error: "Check your email address." }, { status: 400 });

  const choice: Record<string, string> = {};
  for (const [k, values] of Object.entries(ALLOWED)) {
    const v = String(body?.[k] ?? "");
    choice[k] = values.includes(v) ? v : values[0];
  }

  // One email per address per day, so the button can't be used to spam someone.
  const date = nyDate();
  const id = createHash("sha256").update(email).digest("hex").slice(0, 24);
  const key = `later/${date}/${id}`;
  const store = opsStore();
  if (await store.get(key)) return Response.json({ ok: true });
  let utm: unknown = null;
  try { utm = body?.utm ? JSON.parse(String(body.utm).slice(0, 1000)) : null; } catch { /* ignore */ }
  await store.setJSON(key, { at: new Date().toISOString(), email, ...choice, utm });

  const link = `https://${SITE_DOMAIN}/?${new URLSearchParams(choice).toString()}#commission`;
  const summary = `${STYLE_NAME[choice.style]}, ${SIZE_NAME[choice.size]}, framed in ${FRAME_NAME[choice.frame]}`;
  await sendEmail({
    to: email,
    subject: "Your Burin & Co. portrait, whenever you're ready",
    html: `<p>Thanks for stopping by Burin & Co.</p>
<p>Here's your link. It keeps your choices (${esc(summary)}), so when you have a good photo you can pick up where you left off.</p>
${button(link, "Finish my commission")}
<p>Or simply reply to this email with your photo attached and we'll take it from there. A clean side or three-quarter view works best.</p>
<p>You pay only when you approve your proof.</p>
<p>Burin & Co.</p>`,
  });
  await notifyOwner("Burin: someone asked to send their photo later", `<p>${esc(email)} asked for a link to finish later (${esc(summary)}).</p>`);
  return Response.json({ ok: true });
};

export const config: Config = { path: "/api/later" };
