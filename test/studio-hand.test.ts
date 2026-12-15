import { describe, it, expect } from "vitest";
import { STYLES, LAB_STYLES, buildPrompt } from "../netlify/shared/catalog.mts";

describe("Studio (more hand-drawn) lab candidate", () => {
  it("is available in the lab only, never to customers", () => {
    expect(LAB_STYLES["studio-hand"]).toBeDefined();
    expect((STYLES as Record<string, unknown>)["studio-hand"]).toBeUndefined();
  });
  it("asks for a hand-made drawing, not the photo's reflections", () => {
    const p = buildPrompt("studio-hand", "automobile");
    expect(p).toContain("not a photo with the background removed");
    expect(p).toContain("Do not copy the photo's real reflections");
  });
  it("leaves the live Studio prompt unchanged", () => {
    expect(buildPrompt("studio", "automobile")).toContain("perfectly blended marker gradients");
  });
});

describe("Car renders drop the photo's reflections", () => {
  it("adds the no-reflection line to every customer style for cars", () => {
    for (const id of Object.keys(STYLES)) {
      const p = buildPrompt(id, "automobile");
      expect(p).toContain("Remove every reflection the photo shows on the car's door panels, fenders, hood, trunk, roof and windows");
    }
  });
  it("leaves other subjects alone", () => {
    expect(buildPrompt("studio", "yacht")).not.toContain("Remove every reflection");
  });
});
