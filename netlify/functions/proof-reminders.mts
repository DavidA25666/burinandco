import type { Config } from "@netlify/functions";
import { runReminders } from "../shared/reminders.mts";

// Scheduled (hourly, production only): day 1 and day 3 reminders for proofs that aren't paid yet.
export default async () => {
  const origin = Netlify.env.get("URL") || "https://burinandco.com";
  const r = await runReminders(origin);
  console.log("Proof reminders:", r.skipped ?? `${r.sent} sent`);
};

export const config: Config = { schedule: "17 * * * *" };
