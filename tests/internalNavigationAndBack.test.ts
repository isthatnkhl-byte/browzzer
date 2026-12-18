import { describe, expect, it } from "vitest";
import { isDedicatedInternalRoute, normalizeNavigationInput } from "../electron/main/browser/urlUtils";

describe("Internal Vizzard Pages & Tab Preservation", () => {
  it("classifies dedicated management pages separately from vizzard://newtab", () => {
    for (const route of [
      "vizzard://settings",
      "vizzard://history",
      "vizzard://bookmarks",
      "vizzard://downloads",
      "vizzard://extensions",
      "vizzard://apps",
      "vizzard://browsetime",
      "vizzard://passwords",
    ]) {
      expect(isDedicatedInternalRoute(route)).toBe(true);
      expect(isDedicatedInternalRoute(route.toUpperCase())).toBe(true);
      expect(normalizeNavigationInput(route, "google")).toBe(route);
    }

    expect(isDedicatedInternalRoute("vizzard://newtab")).toBe(false);
    expect(isDedicatedInternalRoute("https://discord.com/channels/@me")).toBe(false);
  });
});
