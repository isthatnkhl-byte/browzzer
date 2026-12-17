import type { WebContents } from "electron";
import {
  MAX_AUTOMATED_CHALLENGE_RETRIES,
  type ChallengeDetectionResult,
  type ChallengeKind,
} from "../../../shared/browserHandoff";

export interface PageChallengeSignals {
  url: string;
  title?: string;
  httpStatus?: number | null;
  frameUrls?: string[];
  bodyText?: string;
  hasPasswordInput?: boolean;
  hasOtpInput?: boolean;
  hasTurnstileDom?: boolean;
  hasRecaptchaDom?: boolean;
  hasHcaptchaDom?: boolean;
  hasBotBlockDom?: boolean;
}

const CHALLENGE_PROBE_SCRIPT = `(() => {
  try {
    const title = String(document.title || '');
    const bodyText = String(document.body?.innerText || '').slice(0, 4000);
    const frameUrls = [];
    for (const f of document.querySelectorAll('iframe')) {
      if (f.src) frameUrls.push(String(f.src));
      const fTitle = String(f.getAttribute('title') || '');
      if (fTitle) frameUrls.push('title:' + fTitle);
    }
    const isVisible = (el) => {
      if (!el || !el.getBoundingClientRect) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const hasPasswordInput = Array.from(document.querySelectorAll('input[type="password"]')).some(isVisible);
    const hasOtpInput = Array.from(
      document.querySelectorAll('input[autocomplete~="one-time-code"],input[name*="otp" i],input[name*="totp" i],input[name*="mfa" i]')
    ).some(isVisible);
    const hasTurnstileDom = Boolean(
      document.querySelector('.cf-turnstile, #cf-challenge-running, #cf-error-details, input[name="cf-turnstile-response"], iframe[src*="challenges.cloudflare.com"]')
    );
    const hasRecaptchaDom = Boolean(
      document.querySelector('.g-recaptcha, iframe[src*="google.com/recaptcha"], iframe[src*="recaptcha.net"], iframe[title*="reCAPTCHA" i]')
    );
    const hasHcaptchaDom = Boolean(
      document.querySelector('.h-captcha, iframe[src*="hcaptcha.com"], iframe[data-hcaptcha-widget-id]')
    );
    const hasBotBlockDom = Boolean(
      document.querySelector('#px-captcha, .px-captcha, iframe[src*="arkoselabs.com"], iframe[src*="funcaptcha.com"], iframe[src*="datadome.co"], iframe[src*="geo.captcha-delivery.com"], iframe[src*="duosecurity.com"]')
    );
    return {
      url: String(location.href || ''),
      title,
      frameUrls,
      bodyText,
      hasPasswordInput,
      hasOtpInput,
      hasTurnstileDom,
      hasRecaptchaDom,
      hasHcaptchaDom,
      hasBotBlockDom,
    };
  } catch {
    return null;
  }
})()`;

function noneResult(httpStatus?: number | null): ChallengeDetectionResult {
  return {
    detected: false,
    blocking: false,
    kind: "none",
    confidence: "none",
    recommendedPurpose: null,
    reason: "",
    signals: [],
    ...(typeof httpStatus === "number" ? { httpStatus } : {}),
  };
}

function makeResult(
  kind: Exclude<ChallengeKind, "none">,
  opts: {
    blocking: boolean;
    confidence: "high" | "medium";
    recommendedPurpose: "captcha" | "sign-in" | "handoff";
    reason: string;
    signals: string[];
    httpStatus?: number | null;
  },
): ChallengeDetectionResult {
  return {
    detected: true,
    blocking: opts.blocking,
    kind,
    confidence: opts.confidence,
    recommendedPurpose: opts.recommendedPurpose,
    reason: opts.reason,
    signals: opts.signals,
    ...(typeof opts.httpStatus === "number" ? { httpStatus: opts.httpStatus } : {}),
  };
}

/**
 * Classifies anti-bot challenges, CAPTCHAs, MFA/OTP prompts, passkey walls,
 * HTTP 403/429 lockouts, and expired session login walls from page/DOM signals.
 */
export function classifyPageChallenge(input: PageChallengeSignals): ChallengeDetectionResult {
  const url = (input.url || "").toLowerCase();
  if (
    !url ||
    url.startsWith("browzzer://") ||
    url.startsWith("about:") ||
    url.startsWith("chrome-extension://")
  ) {
    return noneResult(input.httpStatus);
  }

  const title = (input.title || "").toLowerCase();
  const body = (input.bodyText || "").slice(0, 4000).toLowerCase();
  const frames = (input.frameUrls ?? []).map((u) => u.toLowerCase());
  const status = typeof input.httpStatus === "number" ? input.httpStatus : null;

  // 1. Cloudflare Turnstile / Interstitial Challenge
  const turnstileSignals: string[] = [];
  if (input.hasTurnstileDom) turnstileSignals.push("dom:cf-turnstile");
  if (url.includes("challenges.cloudflare.com") || url.includes("__cf_chl_")) {
    turnstileSignals.push("url:cloudflare-challenge");
  }
  if (frames.some((f) => f.includes("challenges.cloudflare.com"))) {
    turnstileSignals.push("frame:challenges.cloudflare.com");
  }
  if (
    title.includes("just a moment...") ||
    title.includes("attention required! | cloudflare") ||
    body.includes("checking if the site connection is secure") ||
    body.includes("verify you are human by completing the action below")
  ) {
    turnstileSignals.push("text:cloudflare-interstitial");
  }
  if (turnstileSignals.length > 0) {
    return makeResult("cloudflare_turnstile", {
      blocking: true,
      confidence: "high",
      recommendedPurpose: "captcha",
      reason: "Cloudflare human verification challenge detected. Solve it so Browzzer AI can continue.",
      signals: turnstileSignals,
      httpStatus: status,
    });
  }

  // 2. Google reCAPTCHA
  const recaptchaSignals: string[] = [];
  if (input.hasRecaptchaDom) recaptchaSignals.push("dom:recaptcha");
  if (frames.some((f) => f.includes("google.com/recaptcha") || f.includes("recaptcha.net") || f.includes("title:recaptcha"))) {
    recaptchaSignals.push("frame:recaptcha");
  }
  if (url.includes("/sorry/index") || body.includes("our systems have detected unusual traffic")) {
    recaptchaSignals.push("text:unusual-traffic");
  }
  if (recaptchaSignals.length > 0) {
    return makeResult("recaptcha", {
      blocking: true,
      confidence: "high",
      recommendedPurpose: "captcha",
      reason: "reCAPTCHA verification required. Complete the challenge and hand the tab back to Browzzer AI.",
      signals: recaptchaSignals,
      httpStatus: status,
    });
  }

  // 3. hCaptcha
  const hcaptchaSignals: string[] = [];
  if (input.hasHcaptchaDom) hcaptchaSignals.push("dom:hcaptcha");
  if (frames.some((f) => f.includes("hcaptcha.com"))) {
    hcaptchaSignals.push("frame:hcaptcha");
  }
  if (hcaptchaSignals.length > 0) {
    return makeResult("hcaptcha", {
      blocking: true,
      confidence: "high",
      recommendedPurpose: "captcha",
      reason: "hCaptcha verification detected. Complete the challenge to resume automation.",
      signals: hcaptchaSignals,
      httpStatus: status,
    });
  }

  // 4. Bot / Rate-Limit Lockout (403 / 429 or explicit bot challenge walls)
  const botSignals: string[] = [];
  if (input.hasBotBlockDom) botSignals.push("dom:bot-wall");
  if (
    frames.some(
      (f) =>
        f.includes("arkoselabs.com") ||
        f.includes("funcaptcha.com") ||
        f.includes("datadome.co") ||
        f.includes("geo.captcha-delivery.com"),
    )
  ) {
    botSignals.push("frame:anti-bot-challenge");
  }
  if (status === 403 || status === 429) {
    botSignals.push(`http:${status}`);
  }
  if (
    body.includes("verify you are human") ||
    body.includes("confirm you are human") ||
    body.includes("are you a robot") ||
    body.includes("automated requests") ||
    body.includes("you have been blocked") ||
    body.includes("human security") ||
    title.includes("access denied") ||
    title.includes("too many requests") ||
    title.includes("human verification")
  ) {
    botSignals.push("text:bot-wall");
  }
  if (
    input.hasBotBlockDom ||
    status === 429 ||
    (status === 403 && botSignals.length >= 1) ||
    botSignals.some((s) => s === "text:bot-wall" || s === "frame:anti-bot-challenge")
  ) {
    return makeResult("bot_block", {
      blocking: true,
      confidence: status === 429 || input.hasBotBlockDom || botSignals.length > 1 ? "high" : "medium",
      recommendedPurpose: "captcha",
      reason:
        status === 429
          ? "Site returned HTTP 429 rate limiting / bot check. Take over briefly or wait before continuing."
          : status === 403
            ? "Site blocked access with HTTP 403 challenge. Verify access manually before continuing."
            : "Bot verification wall detected on this page. Complete the check and hand back control.",
      signals: botSignals,
      httpStatus: status,
    });
  }

  // 5. Passkey / WebAuthn sign-in wall
  const passkeySignals: string[] = [];
  if (
    body.includes("sign in with a passkey") ||
    body.includes("use your passkey") ||
    body.includes("verify with a passkey") ||
    body.includes("insert your security key") ||
    body.includes("passkeys are not available")
  ) {
    passkeySignals.push("text:passkey-wall");
  }
  if (passkeySignals.length > 0) {
    return makeResult("passkey_wall", {
      blocking: false,
      confidence: "high",
      recommendedPurpose: "sign-in",
      reason: "Passkey or security-key authentication is requested on this page.",
      signals: passkeySignals,
      httpStatus: status,
    });
  }

  // 6. MFA / OTP challenge
  const mfaSignals: string[] = [];
  if (input.hasOtpInput) mfaSignals.push("dom:otp-input");
  if (frames.some((f) => f.includes("duosecurity.com"))) {
    mfaSignals.push("frame:duo-mfa");
  }
  if (
    body.includes("two-factor authentication") ||
    body.includes("2-step verification") ||
    body.includes("enter verification code") ||
    body.includes("enter the 6-digit code") ||
    body.includes("authenticator app") ||
    body.includes("sent a code to your") ||
    body.includes("approve sign in request") ||
    body.includes("open your microsoft authenticator") ||
    body.includes("duo universal prompt")
  ) {
    mfaSignals.push("text:mfa-prompt");
  }
  if (mfaSignals.length > 0) {
    return makeResult("mfa_otp", {
      blocking: false,
      confidence: input.hasOtpInput ? "high" : "medium",
      recommendedPurpose: "sign-in",
      reason: "Multi-factor or one-time verification code required. Complete verification securely in handoff mode.",
      signals: mfaSignals,
      httpStatus: status,
    });
  }

  // 7. Expired session / Password login wall
  const loginSignals: string[] = [];
  let pathname = "";
  try {
    pathname = new URL(input.url).pathname.toLowerCase();
  } catch {
    pathname = "";
  }
  if (input.hasPasswordInput) {
    if (
      /\/(?:login|signin|sign-in|sso|oauth|auth|session)\b/.test(pathname) ||
      title.includes("sign in") ||
      title.includes("log in") ||
      body.includes("session has expired") ||
      body.includes("session expired") ||
      body.includes("sign in to continue") ||
      body.includes("log in to continue")
    ) {
      loginSignals.push("dom:password-login-wall");
    }
  } else if (body.includes("your session has expired") || body.includes("session timed out")) {
    loginSignals.push("text:session-expired");
  }
  if (loginSignals.length > 0) {
    return makeResult("session_expired", {
      blocking: false,
      confidence: "medium",
      recommendedPurpose: "sign-in",
      reason: "This site requires sign-in before continuing. Hand control to the owner via private sign-in.",
      signals: loginSignals,
      httpStatus: status,
    });
  }

  return noneResult(status);
}

/**
 * Safely collects DOM, frame-URL, title, and HTTP status signals from an open Electron `WebContents`
 * with a strict 1.2s timeout so page hangs never block navigation tools.
 */
export async function inspectTabForChallenge(
  wc: WebContents | undefined | null,
  opts: { lastHttpStatus?: number | null; frameUrls?: string[] } = {},
): Promise<ChallengeDetectionResult> {
  if (!wc || wc.isDestroyed()) {
    return noneResult(opts.lastHttpStatus);
  }
  const currentUrl = typeof wc.getURL === "function" ? wc.getURL() : "";
  if (!currentUrl || currentUrl.startsWith("browzzer://") || currentUrl.startsWith("about:")) {
    return noneResult(opts.lastHttpStatus);
  }

  let probed: Partial<PageChallengeSignals> | null = null;
  if (typeof wc.executeJavaScript === "function") {
    try {
      probed = (await Promise.race([
        wc.executeJavaScript(CHALLENGE_PROBE_SCRIPT, true),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_200)),
      ])) as Partial<PageChallengeSignals> | null;
    } catch {
      probed = null;
    }
  }

  const subtreeFrameUrls = (() => {
    try {
      const subframes = wc.mainFrame?.framesInSubtree;
      if (!Array.isArray(subframes)) return [];
      return subframes
        .map((f) => (typeof f?.url === "string" ? f.url : ""))
        .filter((u) => u.length > 0 && u !== currentUrl);
    } catch {
      return [];
    }
  })();

  const mergedFrames = [
    ...(opts.frameUrls ?? []),
    ...subtreeFrameUrls,
    ...(Array.isArray(probed?.frameUrls) ? probed!.frameUrls : []),
  ];

  return classifyPageChallenge({
    url: probed?.url || currentUrl,
    title: probed?.title || wc.getTitle?.() || "",
    httpStatus: opts.lastHttpStatus,
    frameUrls: mergedFrames,
    bodyText: probed?.bodyText,
    hasPasswordInput: probed?.hasPasswordInput,
    hasOtpInput: probed?.hasOtpInput,
    hasTurnstileDom: probed?.hasTurnstileDom,
    hasRecaptchaDom: probed?.hasRecaptchaDom,
    hasHcaptchaDom: probed?.hasHcaptchaDom,
    hasBotBlockDom: probed?.hasBotBlockDom,
  });
}

/**
 * Tracks consecutive automated challenge encounters per session/origin so AI loops
 * hand control over to the user cleanly without burning >3 automated CAPTCHA retries.
 */
export class ChallengeAttemptTracker {
  private readonly counts = new Map<string, number>();

  private key(sessionId: string, url: string, kind: ChallengeKind): string {
    let origin = url;
    try {
      origin = new URL(url).origin;
    } catch {
      // Fallback to raw url
    }
    return `${sessionId}::${origin}::${kind}`;
  }

  record(
    sessionId: string,
    url: string,
    challenge: ChallengeDetectionResult,
  ): { attempts: number; exceededLimit: boolean } {
    if (!challenge.detected || challenge.kind === "none") {
      return { attempts: 0, exceededLimit: false };
    }
    const k = this.key(sessionId, url, challenge.kind);
    const next = (this.counts.get(k) ?? 0) + 1;
    this.counts.set(k, next);
    return {
      attempts: next,
      exceededLimit: next >= MAX_AUTOMATED_CHALLENGE_RETRIES,
    };
  }

  clearOrigin(sessionId: string, url: string): void {
    let origin = url;
    try {
      origin = new URL(url).origin;
    } catch {
      // Fallback
    }
    const prefix = `${sessionId}::${origin}::`;
    for (const k of [...this.counts.keys()]) {
      if (k.startsWith(prefix)) this.counts.delete(k);
    }
  }

  resetSession(sessionId: string): void {
    const prefix = `${sessionId}::`;
    for (const k of [...this.counts.keys()]) {
      if (k.startsWith(prefix)) this.counts.delete(k);
    }
  }
}
