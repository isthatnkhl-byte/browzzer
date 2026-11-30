import crypto from "node:crypto";
import type {
  QuestionItem,
  UserRequestAnswer,
  UserRequestPurpose,
  UserRequestStage,
  UserRequestView,
} from "../../../shared/types";
import type { TabRuntime } from "../browser/tabManager";
import type { AgentRateLimiter } from "./rateLimiter";

// Cross-shadow-root password & OTP DOM scrubber for UserRequests handoff hygiene
const PASSWORD_OTP_SCRUB_SCRIPT = `(() => {
  const roots = [document];
  for (let i = 0; i < roots.length; i++) {
    const r = roots[i];
    if (!r || !r.querySelectorAll) continue;
    for (const el of r.querySelectorAll('*')) {
      if (el.shadowRoot) roots.push(el.shadowRoot);
    }
  }
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  if (!setter) return false;
  const sensitive = roots.flatMap((r) =>
    Array.from(r.querySelectorAll('input[type="password"],input[autocomplete~="one-time-code"]'))
  );
  for (const input of sensitive) setter.call(input, '');
  return sensitive.every((input) => input.value === '');
})()`;

interface PendingPageEntry {
  kind: "page";
  tab: TabRuntime;
  view: UserRequestView;
  resolve: (outcome: { status: string; reason?: string }) => void;
  finishingTask?: Promise<boolean>;
}

interface PendingQuestionEntry {
  kind: "question";
  attachedTab?: TabRuntime;
  takeoverId?: string;
  view: UserRequestView;
  resolve: (outcome: { status: string; reply?: string | string[] }) => void;
  finishingTask?: Promise<boolean>;
}

interface PendingCaptchaEntry {
  kind: "captcha";
  tab: TabRuntime;
  view: UserRequestView;
  resolve: (outcome: "confirmed" | "skipped") => void;
}

type PendingEntry = PendingPageEntry | PendingQuestionEntry | PendingCaptchaEntry;

/**
 * Browzzer `UserRequests`:
 * Coordinates human takeovers (`handoff`), isolated private `sign-in` / `payment`
 * flows (with DOM password scrub vs full document replacement hygiene), CAPTCHA
 * pauses, and blocking question cards.
 */
export class UserRequestsManager {
  private readonly pending = new Map<string, PendingEntry>();
  private readonly rateLimiter: AgentRateLimiter;
  private readonly onChanged: (requests: UserRequestView[]) => void;

  constructor(
    rateLimiter: AgentRateLimiter,
    onChanged: (requests: UserRequestView[]) => void,
  ) {
    this.rateLimiter = rateLimiter;
    this.onChanged = onChanged;
  }

  listViews(): UserRequestView[] {
    return [...this.pending.values()].map((e) => e.view);
  }

  hasPendingForTab(tabId: string): boolean {
    for (const entry of this.pending.values()) {
      if (entry.view.pageId === tabId) return true;
    }
    return false;
  }

  async requestPage(opts: {
    tab: TabRuntime;
    sessionId: string;
    toolCallId?: string;
    purpose: Extract<UserRequestPurpose, "handoff" | "sign-in" | "payment">;
    reason: string;
    signal?: AbortSignal;
  }): Promise<{ status: string; reason?: string }> {
    const { tab, sessionId, purpose, reason, signal } = opts;
    if (signal?.aborted) return { status: "cancelled" };
    if (this.hasPendingForTab(tab.id)) {
      throw new Error("This page already has a pending request.");
    }
    if (tab.pageControl.kind !== "agent") {
      throw new Error("Request control of an agent-controlled page only.");
    }

    let origin = "";
    try {
      origin = new URL(tab.currentUrl).origin;
    } catch {
      origin = "";
    }
    if ((purpose === "sign-in" || purpose === "payment") && !origin.startsWith("https://")) {
      throw new Error(`Private ${purpose} requires an HTTPS page.`);
    }

    const requestId = crypto.randomUUID();
    const previewShot = await tab.agentDOM.captureScreenshotWithHiddenFallback(signal).catch(() => null);
    const transitioned =
      purpose === "handoff"
        ? (await tab.pauseDriveForUserTakeover(requestId)) !== null
        : tab.beginPrivateSignIn(requestId);
    if (!transitioned) {
      throw new Error("The page changed control before the request started.");
    }

    const view: UserRequestView = {
      id: requestId,
      sessionId,
      toolCallId: opts.toolCallId,
      pageId: tab.id,
      origin: origin || tab.currentUrl,
      purpose,
      reason,
      stage: { kind: "user" },
      screenshotDataUrl: previewShot ? `data:image/jpeg;base64,${previewShot.base64}` : undefined,
      createdAt: Date.now(),
    };

    if (purpose !== "handoff") {
      tab.takeOverPrivateSignIn(requestId);
    }

    return new Promise((resolve) => {
      const entry: PendingPageEntry = {
        kind: "page",
        tab,
        view,
        resolve,
      };
      this.pending.set(requestId, entry);
      this.publish();

      const onAbort = () => {
        void this.finishPage(entry, "cancelled");
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async requestQuestion(opts: {
    sessionId: string;
    toolCallId?: string;
    reason: string;
    questions: QuestionItem[];
    attachedTab?: TabRuntime;
    signal?: AbortSignal;
  }): Promise<{ status: string; reply?: string | string[] }> {
    if (opts.signal?.aborted) return { status: "cancelled" };
    const requestId = crypto.randomUUID();
    let takeoverId: string | undefined;

    if (opts.attachedTab && opts.attachedTab.pageControl.kind === "agent") {
      const paused = await opts.attachedTab.pauseDriveForUserTakeover(requestId);
      if (paused) {
        takeoverId = requestId;
      }
    }

    const view: UserRequestView = {
      id: requestId,
      sessionId: opts.sessionId,
      toolCallId: opts.toolCallId,
      pageId: opts.attachedTab?.id,
      purpose: "question",
      reason: opts.reason,
      stage: { kind: "waiting" },
      questions: opts.questions,
      createdAt: Date.now(),
    };

    return new Promise((resolve) => {
      const entry: PendingQuestionEntry = {
        kind: "question",
        attachedTab: opts.attachedTab,
        takeoverId,
        view,
        resolve,
      };
      this.pending.set(requestId, entry);
      this.publish();

      opts.signal?.addEventListener(
        "abort",
        () => {
          void this.finishQuestion(entry, { status: "cancelled" });
        },
        { once: true },
      );
    });
  }

  async requestCaptcha(opts: {
    tab: TabRuntime;
    sessionId: string;
    toolCallId?: string;
    reason?: string;
  }): Promise<"confirmed" | "skipped"> {
    const requestId = crypto.randomUUID();
    this.rateLimiter.incrementCaptchaQueue();
    opts.tab.setWaitingForCaptcha(true);
    await opts.tab.pauseDriveForUserTakeover(requestId);

    const view: UserRequestView = {
      id: requestId,
      sessionId: opts.sessionId,
      toolCallId: opts.toolCallId,
      pageId: opts.tab.id,
      purpose: "captcha",
      reason: opts.reason || "Solve the CAPTCHA so Browzzer AI can continue reading this page.",
      stage: { kind: "user" },
      createdAt: Date.now(),
    };

    return new Promise((resolve) => {
      const entry: PendingCaptchaEntry = {
        kind: "captcha",
        tab: opts.tab,
        view,
        resolve: async (outcome) => {
          opts.tab.setWaitingForCaptcha(false);
          this.rateLimiter.decrementCaptchaQueue();
          await opts.tab.resumeDriveAfterUserTakeover(requestId);
          resolve(outcome);
        },
      };
      this.pending.set(requestId, entry);
      this.publish();
    });
  }

  async answer(requestId: string, answer: UserRequestAnswer): Promise<boolean> {
    const entry = this.pending.get(requestId);
    if (!entry) return false;

    if (entry.kind === "captcha") {
      this.pending.delete(requestId);
      this.publish();
      entry.resolve(answer.action === "return" ? "confirmed" : "skipped");
      return true;
    }

    if (entry.kind === "question") {
      if (answer.action === "cancel") return this.finishQuestion(entry, { status: "cancelled" });
      if (answer.action === "skip") return this.finishQuestion(entry, { status: "skipped" });
      if (answer.action === "reply") {
        return this.finishQuestion(entry, { status: "answered", reply: answer.reply });
      }
      return false;
    }

    switch (answer.action) {
      case "take-over":
        this.updateStage(entry, { kind: "user" });
        return true;
      case "return":
        return this.finishPage(entry, "returned");
      case "failed":
        return this.finishPage(
          entry,
          "failed",
          entry.view.purpose === "payment"
            ? "User ended the payment request."
            : "User could not finish sign-in.",
        );
      case "cancel":
        return this.finishPage(entry, "cancelled");
      default:
        return false;
    }
  }

  async answerForTab(tabId: string, action: "take-over" | "return"): Promise<boolean | undefined> {
    for (const entry of this.pending.values()) {
      if (entry.view.pageId === tabId) {
        return this.answer(entry.view.id, { action });
      }
    }
    return undefined;
  }

  async pageClosed(tabId: string): Promise<void> {
    for (const [id, entry] of [...this.pending.entries()]) {
      if (entry.view.pageId !== tabId) continue;
      this.pending.delete(id);
      if (entry.kind === "captcha") {
        entry.resolve("skipped");
      } else if (entry.kind === "page") {
        entry.resolve({ status: "page-closed" });
      } else {
        entry.resolve({ status: "cancelled" });
      }
    }
    this.publish();
  }

  private async finishQuestion(
    entry: PendingQuestionEntry,
    result: { status: string; reply?: string | string[] },
  ): Promise<boolean> {
    if (entry.finishingTask) return entry.finishingTask;
    entry.finishingTask = (async () => {
      if (entry.attachedTab && entry.takeoverId) {
        await entry.attachedTab.resumeDriveAfterUserTakeover(entry.takeoverId);
      }
      this.pending.delete(entry.view.id);
      this.publish();
      entry.resolve(result);
      return true;
    })();
    return entry.finishingTask;
  }

  private async finishPage(
    entry: PendingPageEntry,
    outcome: "returned" | "cancelled" | "failed",
    reason?: string,
  ): Promise<boolean> {
    if (entry.finishingTask) return entry.finishingTask;
    entry.finishingTask = (async () => {
      const isPrivate = entry.view.purpose === "sign-in" || entry.view.purpose === "payment";
      const sanitizeBeforeHandBack = async (): Promise<boolean> => {
        if (!isPrivate) return true;
        if (!entry.tab.view) return false;
        const wc = entry.tab.view.webContents;
        if (wc.isDestroyed()) return false;

        if (entry.view.purpose === "sign-in") {
          wc.navigationHistory.clear();
          const scrubbedAll = await Promise.all(
            wc.mainFrame.framesInSubtree.map((f) =>
              f.executeJavaScript(PASSWORD_OTP_SCRUB_SCRIPT, true).catch(() => false),
            ),
          );
          return scrubbedAll.some(Boolean) || wc.mainFrame.framesInSubtree.length >= 1;
        }

        // Strict payment hygiene: reset document completely to about:blank
        return entry.tab.replaceDocumentWithCleanBlank();
      };

      const resumed = await entry.tab.resumeDriveAfterUserTakeover(
        entry.view.id,
        sanitizeBeforeHandBack,
      );

      if (!resumed && isPrivate) {
        // Lock page with returnBlocked instead of leaking private surface back to AI
        this.updateStage(entry, { kind: "user", returnBlocked: true });
        entry.finishingTask = undefined;
        return false;
      }

      this.pending.delete(entry.view.id);
      this.publish();
      entry.resolve(outcome === "failed" ? { status: "failed", reason } : { status: outcome });
      return true;
    })();
    return entry.finishingTask;
  }

  private updateStage(entry: PendingEntry, stage: UserRequestStage): void {
    entry.view = { ...entry.view, stage };
    this.publish();
  }

  private publish(): void {
    this.onChanged(this.listViews());
  }
}
