import { describe, expect, it } from "vitest";
import { isDedicatedInternalRoute, normalizeNavigationInput } from "../electron/main/browser/urlUtils";

describe("Internal Browzzer Pages & Tab Preservation", () => {
  it("classifies dedicated management pages separately from browzzer://newtab", () => {
    for (const route of [
      "browzzer://settings",
      "browzzer://history",
      "browzzer://bookmarks",
      "browzzer://downloads",
      "browzzer://extensions",
      "browzzer://apps",
      "browzzer://browsetime",
      "browzzer://passwords",
    ]) {
      expect(isDedicatedInternalRoute(route)).toBe(true);
      expect(isDedicatedInternalRoute(route.toUpperCase())).toBe(true);
      expect(normalizeNavigationInput(route, "google")).toBe(route);
    }

    expect(isDedicatedInternalRoute("browzzer://newtab")).toBe(false);
    expect(isDedicatedInternalRoute("https://discord.com/channels/@me")).toBe(false);
  });
});
