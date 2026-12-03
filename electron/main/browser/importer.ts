import fs from "node:fs";
import path from "node:path";
import type { DetectedBrowserSource } from "../../../shared/types";

export interface ImportedBookmarkItem {
  url: string;
  title: string;
  folder?: string;
}

export interface ImportedPasswordItem {
  origin: string;
  username: string;
  password: string;
}

interface ChromiumBookmarkNode {
  type?: string;
  name?: string;
  url?: string;
  children?: ChromiumBookmarkNode[];
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/gi, "'");
}

export function parseChromiumBookmarksJson(rawJson: string): ImportedBookmarkItem[] {
  const results: ImportedBookmarkItem[] = [];
  let parsed: { roots?: Record<string, ChromiumBookmarkNode> };
  try {
    parsed = JSON.parse(rawJson) as { roots?: Record<string, ChromiumBookmarkNode> };
  } catch {
    return results;
  }
  const roots = parsed?.roots;
  if (!roots || typeof roots !== "object") return results;

  const walk = (node: ChromiumBookmarkNode, currentFolder?: string) => {
    if (!node || typeof node !== "object") return;
    if (node.type === "url" && typeof node.url === "string") {
      const cleanUrl = node.url.trim();
      if (cleanUrl.startsWith("http://") || cleanUrl.startsWith("https://")) {
        results.push({
          url: cleanUrl,
          title: (node.name || cleanUrl).trim(),
          folder: currentFolder,
        });
      }
      return;
    }
    if (Array.isArray(node.children)) {
      const folderName =
        node.type === "folder" && typeof node.name === "string" && node.name.trim()
          ? node.name.trim()
          : currentFolder;
      for (const child of node.children) {
        walk(child, folderName);
      }
    }
  };

  for (const [rootKey, rootNode] of Object.entries(roots)) {
    if (!rootNode || typeof rootNode !== "object") continue;
    const defaultFolder =
      rootKey === "bookmark_bar"
        ? "Bookmarks Bar"
        : rootKey === "other"
          ? "Other Bookmarks"
          : undefined;
    walk(rootNode, defaultFolder);
  }

  return results;
}

export function parseNetscapeBookmarksHtml(html: string): ImportedBookmarkItem[] {
  const results: ImportedBookmarkItem[] = [];
  const folderStack: string[] = [];
  const lines = html.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const h3Match = line.match(/<H3[^>]*>(.*?)<\/H3>/i);
    if (h3Match) {
      const folder = decodeHtmlEntities(h3Match[1]).trim();
      if (folder) folderStack.push(folder);
      continue;
    }

    if (/<\/DL>/i.test(line) && folderStack.length > 0) {
      folderStack.pop();
      continue;
    }

    const linkMatch = line.match(/<A\s+[^>]*HREF=["']([^"']+)["'][^>]*>(.*?)<\/A>/i);
    if (linkMatch) {
      const url = decodeHtmlEntities(linkMatch[1]).trim();
      const title = decodeHtmlEntities(linkMatch[2]).trim() || url;
      if (url.startsWith("http://") || url.startsWith("https://")) {
        results.push({
          url,
          title,
          folder: folderStack.length > 0 ? folderStack[folderStack.length - 1] : undefined,
        });
      }
    }
  }

  return results;
}

function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      if (row.some((v) => v.length > 0)) rows.push(row);
      row = [];
      cell = "";
    } else if (ch !== "\r") {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    if (row.some((v) => v.length > 0)) rows.push(row);
  }
  return rows;
}

export function parsePasswordsCsv(csvText: string): ImportedPasswordItem[] {
  const rows = parseCsvRows(csvText);
  if (rows.length < 2) return [];

  const header = rows[0].map((h) => h.trim().toLowerCase());
  const urlIdx = header.findIndex((h) => ["url", "origin", "login_uri", "website", "uri"].includes(h));
  const userIdx = header.findIndex((h) =>
    ["username", "user", "login_username", "email"].includes(h),
  );
  const passIdx = header.findIndex((h) => ["password", "pass", "login_password"].includes(h));
  if (urlIdx < 0 || passIdx < 0) return [];

  const results: ImportedPasswordItem[] = [];
  for (let r = 1; r < rows.length; r++) {
    const cols = rows[r];
    const rawUrl = (cols[urlIdx] || "").trim();
    const password = cols[passIdx] || "";
    const username = (userIdx >= 0 ? cols[userIdx] : "")?.trim() || "Account";
    if (!rawUrl || !password) continue;

    let origin = rawUrl;
    try {
      const candidate = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
      const u = new URL(candidate);
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
      origin = u.origin;
    } catch {
      continue;
    }
    results.push({ origin, username, password });
  }
  return results;
}

export function detectInstalledBrowsers(): DetectedBrowserSource[] {
  const localAppData = process.env.LOCALAPPDATA || "";
  if (!localAppData) return [];

  const candidates: Array<{ id: string; name: string; relPath: string }> = [
    { id: "chrome", name: "Google Chrome", relPath: path.join("Google", "Chrome", "User Data", "Default", "Bookmarks") },
    { id: "edge", name: "Microsoft Edge", relPath: path.join("Microsoft", "Edge", "User Data", "Default", "Bookmarks") },
    { id: "brave", name: "Brave", relPath: path.join("BraveSoftware", "Brave-Browser", "User Data", "Default", "Bookmarks") },
    { id: "vivaldi", name: "Vivaldi", relPath: path.join("Vivaldi", "User Data", "Default", "Bookmarks") },
    { id: "opera", name: "Opera", relPath: path.join("Opera Software", "Opera Stable", "Bookmarks") },
  ];

  const found: DetectedBrowserSource[] = [];
  for (const c of candidates) {
    const fullPath = path.join(localAppData, c.relPath);
    if (!fs.existsSync(fullPath)) continue;
    try {
      const raw = fs.readFileSync(fullPath, "utf8");
      const items = parseChromiumBookmarksJson(raw);
      found.push({
        id: c.id,
        name: c.name,
        bookmarkCount: items.length,
        path: fullPath,
      });
    } catch {
      // Skip unreadable profile
    }
  }
  return found;
}
