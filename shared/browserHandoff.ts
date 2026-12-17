import { z } from "zod";

const fraction = z.number().min(0).max(1);

export const SAVABLE_LOGIN_TTL_MS = 10 * 60_000;
export const MAX_AUTOMATED_CHALLENGE_RETRIES = 3;

export const browserHandoffInput = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("mouse"),
      event: z.enum(["move", "down", "up"]),
      x: fraction,
      y: fraction,
      button: z.enum(["left", "middle", "right"]).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("wheel"),
      deltaX: z.number().int(),
      deltaY: z.number().int(),
    })
    .strict(),
  z.object({ type: z.literal("text"), text: z.string().min(1).max(4000) }).strict(),
  z.object({ type: z.literal("copy") }).strict(),
  z
    .object({
      type: z.literal("key"),
      key: z.string().regex(/^[A-Za-z0-9+]+$/),
    })
    .strict(),
]);

export const browserHandoffInputs = z.array(browserHandoffInput).min(1).max(200);

export type BrowserHandoffInput = z.infer<typeof browserHandoffInput>;

export type ChallengeKind =
  | "none"
  | "cloudflare_turnstile"
  | "recaptcha"
  | "hcaptcha"
  | "bot_block"
  | "mfa_otp"
  | "passkey_wall"
  | "session_expired";

export interface ChallengeDetectionResult {
  detected: boolean;
  blocking: boolean;
  kind: ChallengeKind;
  confidence: "high" | "medium" | "none";
  recommendedPurpose: "captcha" | "sign-in" | "handoff" | null;
  reason: string;
  signals: string[];
  httpStatus?: number;
}

export interface HandoffFramePacket {
  requestId: string;
  viewId: string;
  seq: number;
  dataUrl: string;
  origin?: string;
  width: number;
  height: number;
  locked?: boolean;
  closed?: boolean;
  error?: string;
}

export interface SavableLoginSummary {
  host: string;
}
