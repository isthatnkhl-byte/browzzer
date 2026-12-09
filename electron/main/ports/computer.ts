export const browserRequestBytes = 16 * 1024 * 1024;

export type BrowserActionErrorCode =
  | "browser_target_changed"
  | "browser_click_intercepted"
  | "browser_script_paused"
  | "browser_script_writes"
  | "browser_card_paused"
  | "browser_card_reload"
  | "browser_download_control"
  | "browser_locked";

const BROWSER_ERROR_MESSAGES: Record<BrowserActionErrorCode, string> = {
  browser_target_changed: "The target element changed before the action could complete.",
  browser_click_intercepted: "Another element intercepted the click on this page.",
  browser_script_paused: "JavaScript execution is paused on this protected page until navigation.",
  browser_script_writes: "Read-only probe stopped because the script attempted to write.",
  browser_card_paused: "Browser actions are paused while private card or credential entry runs.",
  browser_card_reload: "Reload the checkout page before filling payment details.",
  browser_download_control: "Download requires clicking an explicit page control.",
  browser_locked: "Browser session is temporarily locked during a protected operation.",
};

export function browserErrorMessage(code: BrowserActionErrorCode): string {
  return BROWSER_ERROR_MESSAGES[code];
}

export class BrowserActionError extends Error {
  readonly code: BrowserActionErrorCode;
  readonly detail?: string;
  readonly statusCode: number;

  constructor(
    code: BrowserActionErrorCode,
    detail?: string,
    statusCode = code === "browser_locked" || code === "browser_script_paused" ? 423 : 409,
  ) {
    const base = browserErrorMessage(code);
    super(detail ? `${base} The browser said: ${detail}` : base);
    this.name = "BrowserActionError";
    this.code = code;
    this.detail = detail;
    this.statusCode = statusCode;
  }
}

export interface BrowserAction {
  action:
    | "open"
    | "snapshot"
    | "click"
    | "fill"
    | "type"
    | "press"
    | "scroll"
    | "select"
    | "check"
    | "uncheck"
    | "hover"
    | "drag"
    | "back"
    | "forward"
    | "reload"
    | "tab_list"
    | "tab_switch"
    | "evaluate"
    | "wait"
    | "accept_dialog"
    | "dismiss_dialog";
  url?: string;
  script?: string;
  tabId?: string;
  selector?: string;
  targetSelector?: string;
  x?: number;
  y?: number;
  points?: Array<{ x: number; y: number }>;
  durationMs?: number;
  text?: string;
  key?: string;
  load?: "load" | "domcontentloaded" | "networkidle";
  direction?: "up" | "down";
  amount?: number;
  waitMs?: number;
  offset?: number;
  full?: boolean;
  timeZone?: string;
  locale?: string;
  expectOrigin?: string;
  expectUrl?: string;
  expectTarget?: string;
  readOnly?: boolean;
  observe?: boolean;
}

export interface BrowserControl {
  role: string;
  name: string;
}

export interface BrowserObservation {
  url: string;
  title?: string;
  text: string;
  unmet?: true;
  refs?: Record<string, BrowserControl>;
  removedRefs?: string[];
}

export interface BrowserDownloadInput {
  selector?: string;
  url?: string;
  name?: string;
  expectOrigin?: string;
  expectUrl?: string;
  expectTarget?: string;
}

export interface BrowserDownload {
  bytes: Buffer;
  name: string;
  mimeType: string;
}

export interface BrowserUploadInput {
  selector: string;
  name: string;
  bytes: Uint8Array;
  expectOrigin?: string;
  expectUrl?: string;
  expectTarget?: string;
}

export type CredentialKind = "identifier" | "password" | "otp";

export interface BrowserPage {
  origin: string;
  url: string;
  title?: string;
  target?: string;
  controls?: BrowserControl[];
  submits?: { method: string; to: string } | "unknown";
  dropTarget?: BrowserControl[];
  dialog?: string;
}

export interface CredentialInput {
  threadId?: string;
  origin: string;
  savedLoginId?: string;
  kind?: CredentialKind;
  username?: string;
  password?: string;
  code?: string;
  usernameSelector?: string;
  passwordSelector?: string | string[];
  submitSelector?: string;
}

export type CardExpiryField =
  | string
  | { selector: string; format: string; locale?: string };

export interface CardFields {
  number: string;
  expiry?: CardExpiryField;
  expiryMonth?: CardExpiryField;
  expiryYear?: CardExpiryField;
  securityCode?: string;
  name?: string;
}

export interface CardEntry {
  threadId?: string;
  origin: string;
  document: string;
  fields: CardFields;
  destinations: Partial<Record<keyof CardFields, string>>;
  submitSelector?: string;
  card: {
    cardNumber: string;
    expiryMonth: number;
    expiryYear: number;
    cardholder: string;
    securityCode?: string;
  };
}

export interface CredentialSubmission {
  status: "submitted";
}

export interface TypedLogin {
  origin: string;
  username: string;
  password: string;
}

export interface BrowserViewFrame {
  image: Buffer;
  capturedAt: number;
  origin?: string;
}

export interface ComputerPort {
  act(tabId: string, input: BrowserAction, signal?: AbortSignal): Promise<BrowserObservation>;
  download?(
    tabId: string,
    input: BrowserDownloadInput,
    signal?: AbortSignal,
  ): Promise<BrowserDownload>;
  upload?(
    tabId: string,
    input: BrowserUploadInput,
    signal?: AbortSignal,
  ): Promise<BrowserObservation>;
  screenshot(tabId: string, signal?: AbortSignal): Promise<Buffer | null>;
  control?(tabId: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<string | void>;
  view?(tabId: string, signal: AbortSignal): AsyncIterable<BrowserViewFrame>;
  typedLogin?(tabId: string, since: number): Promise<TypedLogin | undefined>;
  screenStatus(tabId: string): {
    state: "live" | "last_known" | "unavailable";
    capturedAt?: string;
  };
  injectCredentials?(
    input: CredentialInput,
    signal?: AbortSignal,
  ): Promise<CredentialSubmission | void>;
  fillCard?(input: CardEntry, signal?: AbortSignal): Promise<void>;
  cardDestinations?(
    tabId: string,
    fields: CardFields,
  ): Promise<{ document: string; destinations: Partial<Record<keyof CardFields, string>> }>;
  checkoutImage?(tabId: string): Promise<Uint8Array>;
  currentPage(tabId: string, step?: BrowserAction): Promise<BrowserPage | null>;
  hold(tabId: string, held: boolean): Promise<void>;
  open?(tabId: string): Promise<void>;
  close(tabId: string): Promise<void>;
  clear(tabId: string): Promise<void>;
  discard(tabId: string): Promise<void>;
  dispose(): Promise<void>;
}
