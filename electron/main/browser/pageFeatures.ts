import type { NavigationErrorInfo } from "../../../shared/types";

const ZOOM_STEPS = [0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0];

export function nextZoomFactor(current: number, action: "in" | "out" | "reset"): number {
  if (action === "reset") return 1.0;
  if (action === "in") {
    return ZOOM_STEPS.find((z) => z > current + 0.01) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1];
  }
  return [...ZOOM_STEPS].reverse().find((z) => z < current - 0.01) ?? ZOOM_STEPS[0];
}

/**
 * Navigation error document classifier:
 * Converts Chromium net/SSL error strings into helpful recovery cards.
 */
export function describeNavigationError(errorDescription: string, failedUrl: string): NavigationErrorInfo {
  let host = "";
  try {
    host = new URL(failedUrl).hostname;
  } catch {
    host = failedUrl;
  }
  const code = errorDescription || "ERR_FAILED";

  if (code.startsWith("ERR_CERT_")) {
    const certDescriptions: Record<string, string> = {
      ERR_CERT_COMMON_NAME_INVALID: "The certificate is not valid for this domain.",
      ERR_CERT_DATE_INVALID: "The certificate has expired or is not yet valid.",
      ERR_CERT_AUTHORITY_INVALID: "The certificate issuer is not trusted.",
      ERR_CERT_REVOKED: "The certificate has been revoked by its authority.",
      ERR_CERT_INVALID: "The certificate could not be validated.",
      ERR_CERT_WEAK_SIGNATURE_ALGORITHM: "The certificate uses a weak cryptographic signature.",
      ERR_CERT_CONTAINS_ERRORS: "The certificate contains structural errors.",
    };
    return {
      errorCode: code,
      title: "Your connection is not private",
      description:
        certDescriptions[code] ||
        "This site has a TLS certificate issue. Attackers might be trying to intercept traffic.",
      suggestions: ["Verify the site URL and system clock", "Check your network proxy or VPN"],
      failedUrl,
    };
  }

  if (code.startsWith("ERR_SSL_")) {
    return {
      errorCode: code,
      title: "Cannot establish secure connection",
      description: "The site uses outdated or unsupported TLS encryption protocols.",
      suggestions: ["Try reloading or check network TLS inspection settings"],
      failedUrl,
    };
  }

  const subject = host || "This site";
  switch (code) {
    case "ERR_NAME_NOT_RESOLVED":
      return {
        errorCode: code,
        title: `Couldn't find ${subject}`,
        description: "The address might have a typo, DNS could not resolve it, or the site is down.",
        suggestions: ["Check the website spelling", "Check your DNS/internet connection"],
        failedUrl,
      };
    case "ERR_CONNECTION_REFUSED":
      return {
        errorCode: code,
        title: `${subject} refused to connect`,
        description: "Nothing answered at this host and port.",
        suggestions: ["If this is a local server, verify it is running", "Refresh the page"],
        failedUrl,
      };
    case "ERR_TIMED_OUT":
    case "ERR_CONNECTION_TIMED_OUT":
      return {
        errorCode: code,
        title: `${subject} took too long to respond`,
        description: "The connection timed out waiting for the server.",
        suggestions: ["Refresh this page", "Check your internet connection"],
        failedUrl,
      };
    case "ERR_INTERNET_DISCONNECTED":
      return {
        errorCode: code,
        title: "No internet connection",
        description: "Your device appears to be offline.",
        suggestions: ["Reconnect to Wi-Fi or Ethernet", "Try reloading once online"],
        failedUrl,
      };
    default:
      return {
        errorCode: code,
        title: `Unable to load ${subject}`,
        description: `Navigation failed (${code}).`,
        suggestions: ["Try reloading the page", "Check the URL and network connection"],
        failedUrl,
      };
  }
}

/**
 * Text-Fragment highlight link builder (`#:~:text=...`).
 */
export function buildHighlightFragmentUrl(rawUrl: string, selectedText: string): string {
  const clean = selectedText.replace(/\s+/g, " ").trim();
  const base = rawUrl.split("#")[0];
  if (!clean) return rawUrl;
  const words = clean.split(" ");
  if (words.length <= 10) {
    return `${base}#:~:text=${encodeURIComponent(clean)}`;
  }
  const start = encodeURIComponent(words.slice(0, 4).join(" "));
  const end = encodeURIComponent(words.slice(-4).join(" "));
  return `${base}#:~:text=${start},${end}`;
}

/**
 * Clean Reader Markdown extractor script.
 */
export const EXTRACT_MARKDOWN_SCRIPT = `(() => {
  const root = document.querySelector('article, main, [role="main"]') || document.body;
  if (!root) return '';
  const out = [];
  const clean = (s) => String(s || '').replace(/\\s+/g, ' ').trim();
  const walk = (node) => {
    if (!node || node.nodeType !== 1) return;
    const style = getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden') return;
    const tag = node.tagName.toLowerCase();
    if (['script', 'style', 'noscript', 'svg', 'nav', 'footer'].includes(tag)) return;
    if (/^h[1-6]$/.test(tag)) {
      const level = Number(tag[1]);
      const t = clean(node.innerText);
      if (t) out.push('#'.repeat(level) + ' ' + t);
      return;
    }
    if (tag === 'p' || tag === 'blockquote') {
      const t = clean(node.innerText);
      if (t) out.push(tag === 'blockquote' ? '> ' + t : t);
      return;
    }
    if (tag === 'li') {
      const t = clean(node.innerText);
      if (t) out.push('- ' + t);
      return;
    }
    if (tag === 'pre') {
      const code = node.innerText ? node.innerText.trim() : '';
      if (code) out.push('\`\`\`\\n' + code + '\\n\`\`\`');
      return;
    }
    for (const child of node.children) walk(child);
  };
  walk(root);
  const title = document.title ? '# ' + document.title + '\\n\\n' : '';
  return (title + out.join('\\n\\n')).slice(0, 28000);
})()`;
