import { describe, it, expect } from "vitest";
import { STYLES, LAB_STYLES, buildPrompt } from "../netlify/shared/catalog.mts";

describe("Studio (subtle hand-drawn) lab candidate", () => {
  it("is available in the lab only, never to customers", () => {
    expect(LAB_STYLES["studio-hand"]).toBeDefined();
    expect((STYLES as Record<string, unknown>)["studio-hand"]).toBeUndefined();
  });
  it("asks for a hand-made drawing, not the photo's reflections", () => {
    const p = buildPrompt("studio-hand", "automobile");
    expect(p).toContain("not a photo with the background removed");
    expect(p).toContain("Do not copy the photo's real reflections");
  });
  it("drops the overdone v1 details David rejected", () => {
    const p = buildPrompt("studio-hand", "automobile");
    expect(p).toContain("No starbursts");
    expect(p).toContain("no red, blue or other colored construction lines");
    expect(p).toContain("do not show the sheet of paper");
    expect(p).not.toContain("light-blue and red");
  });
  it("leaves the live Studio prompt unchanged", () => {
    expect(buildPrompt("studio", "automobile")).toContain("perfectly blended marker gradients");
  });
});
