import vm from "node:vm";
import { describe, expect, it } from "vitest";
import {
  canTriggerAutoPip,
  DETECT_PLAYING_VIDEO_SCRIPT,
  shouldAutoDockPip,
} from "../electron/main/browser/pipWindow";

describe("Auto-PiP on Video Tab Switch (v1.4.2)", () => {
  it("triggers Auto-PiP only when switching away from an unpinned, non-internal, non-dismissed tab", () => {
    expect(
      canTriggerAutoPip({
        enabled: true,
        prevTabId: "tab-yt",
        nextTabId: "tab-discord",
        isInternal: false,
        isHibernated: false,
        isVisibleInStage: false,
        isDismissed: false,
        currentPipTabId: null,
      }),
    ).toBe(true);

    // Must not trigger in split view where both remain visible, when disabled, when dismissed, or when manual PiP is active
    expect(
      canTriggerAutoPip({
        enabled: true,
        prevTabId: "tab-yt",
        nextTabId: "tab-discord",
        isInternal: false,
        isHibernated: false,
        isVisibleInStage: true,
        isDismissed: false,
        currentPipTabId: null,
      }),
    ).toBe(false);

    expect(
      canTriggerAutoPip({
        enabled: true,
        prevTabId: "tab-yt",
        nextTabId: "tab-discord",
        isInternal: false,
        isHibernated: false,
        isVisibleInStage: false,
        isDismissed: true,
        currentPipTabId: null,
      }),
    ).toBe(false);

    expect(
      canTriggerAutoPip({
        enabled: false,
        prevTabId: "tab-yt",
        nextTabId: "tab-discord",
        isInternal: false,
        isHibernated: false,
        isVisibleInStage: false,
        isDismissed: false,
        currentPipTabId: null,
      }),
    ).toBe(false);

    expect(
      canTriggerAutoPip({
        enabled: true,
        prevTabId: "tab-yt",
        nextTabId: "tab-discord",
        isInternal: false,
        isHibernated: false,
        isVisibleInStage: false,
        isDismissed: false,
        currentPipTabId: "tab-other",
      }),
    ).toBe(false);
  });

  it("auto-docks PiP back only when returning to the Auto-PiP tab", () => {
    expect(
      shouldAutoDockPip({
        nextTabId: "tab-yt",
        autoPipTabId: "tab-yt",
        currentPipTabId: "tab-yt",
      }),
    ).toBe(true);

    // Manual PiP (autoPipTabId === null) must not unexpectedly auto-dock
    expect(
      shouldAutoDockPip({
        nextTabId: "tab-yt",
        autoPipTabId: null,
        currentPipTabId: "tab-yt",
      }),
    ).toBe(false);
  });

  it("detects actively playing visible HTML5 video elements safely", () => {
    const mockVideos = [
      { paused: true, ended: false, readyState: 4, videoWidth: 1920, videoHeight: 1080 },
      { paused: false, ended: false, readyState: 4, videoWidth: 1280, videoHeight: 720 },
    ];
    const ctxPlaying = vm.createContext({
      document: { querySelectorAll: () => mockVideos },
    });
    expect(vm.runInContext(DETECT_PLAYING_VIDEO_SCRIPT, ctxPlaying)).toBe(true);

    const ctxPausedOnly = vm.createContext({
      document: {
        querySelectorAll: () => [
          { paused: true, ended: false, readyState: 4, videoWidth: 1280, videoHeight: 720 },
          { paused: false, ended: false, readyState: 4, videoWidth: 0, videoHeight: 0 },
        ],
      },
    });
    expect(vm.runInContext(DETECT_PLAYING_VIDEO_SCRIPT, ctxPausedOnly)).toBe(false);
  });
});
