import type { Config, Context } from "@netlify/functions";

// Public IDs the storefront's consent script needs. These are not secrets: a Pixel ID, a GA4
// Measurement ID and a Clarity project ID are visible in any page that loads them. The CAPI token stays server-side.
// "consent" tells the banner which rule applies: US visitors get tracking by default with a clear
// "Don't track me" choice (US opt-out rules); everyone else, or an unknown country, gets opt-in.
// Netlify reports US territories under their own codes (the Virgin Islands as VI, and so on).
const US_RULES = new Set(["US", "PR", "VI", "GU", "AS", "MP", "UM"]);

export default async (_req: Request, context: Context) => {
  const id = (name: string) => Netlify.env.get(name)?.trim() || null;
  return Response.json(
    { metaPixelId: id("META_PIXEL_ID"), ga4MeasurementId: id("GA4_MEASUREMENT_ID"), clarityProjectId: id("CLARITY_PROJECT_ID"), consent: US_RULES.has(context?.geo?.country?.code ?? "") ? "opt-out" : "opt-in" },
    { headers: { "Cache-Control": "private, max-age=300" } },
  );
};

export const config: Config = { path: "/api/site-config" };
