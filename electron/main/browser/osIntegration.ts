import path from "node:path";
import { pathToFileURL } from "node:url";
import { buildStudioUrl, isStudioSupportedDocument } from "./documentStudio";
import { buildReaderUrl, isReaderSupportedDocument } from "../documents/filePreview";

const SUPPORTED_LOCAL_EXTS = new Set([
  ".html",
  ".htm",
  ".pdf",
  ".svg",
  ".txt",
  ".md",
  ".markdown",
  ".mdx",
  ".pptx",
  ".docx",
  ".xlsx",
  ".csv",
  ".tsv",
  ".json",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
]);

/**
 * Extracts a launch URL or supported local file target from OS CLI arguments
 * (cold start or Windows `second-instance` handoff).
 */
export function extractDeepLinkTargetFromArgv(argv: string[]): string | null {
  if (!Array.isArray(argv)) return null;

  for (let i = 1; i < argv.length; i += 1) {
    const raw = (argv[i] || "").trim().replace(/^"(.*)"$/, "$1");
    if (!raw || raw.startsWith("-") || raw.startsWith("--")) continue;
    // Skip electron main script entrypoint passed in dev mode
    if (/electron/i.test(path.basename(raw)) || /[\\/]dist-electron[\\/]/i.test(raw) || raw === ".") {
      continue;
    }
    if (/^(https?:\/\/|file:\/\/)/i.test(raw)) {
      return raw;
    }
    const ext = path.extname(raw).toLowerCase();
    if (SUPPORTED_LOCAL_EXTS.has(ext)) {
      try {
        const resolved = path.resolve(raw);
        if (isStudioSupportedDocument(resolved)) {
          return buildStudioUrl(resolved);
        }
        if (isReaderSupportedDocument(resolved)) {
          return buildReaderUrl(resolved);
        }
        return pathToFileURL(resolved).href;
      } catch {
        // Ignore unresolvable path
      }
    }
  }
  return null;
}

export function normalizeNeverSleepHost(rawOrUrl: string): string | null {
  const trimmed = (rawOrUrl || "").trim().toLowerCase();
  if (!trimmed) return null;
  try {
    const parsed = /^https?:\/\//i.test(trimmed)
      ? new URL(trimmed)
      : new URL(`https://${trimmed}`);
    return parsed.hostname || null;
  } catch {
    return null;
  }
}

export function buildIncognitoSpawnSpec(opts: {
  isPackaged: boolean;
  execPath: string;
  appPath: string;
}): { command: string; args: string[] } {
  if (opts.isPackaged) {
    return {
      command: opts.execPath,
      args: ["--incognito"],
    };
  }
  return {
    command: opts.execPath,
    args: [opts.appPath, "--incognito"],
  };
}
