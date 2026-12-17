import crypto from "node:crypto";

export type GoogleWorkspaceTarget = "sheets" | "docs" | "slides";

const GOOGLE_MIME_MAP: Record<GoogleWorkspaceTarget, string> = {
  sheets: "application/vnd.google-apps.spreadsheet",
  docs: "application/vnd.google-apps.document",
  slides: "application/vnd.google-apps.presentation",
};

export const GOOGLE_NEW_URLS: Record<GoogleWorkspaceTarget, string> = {
  sheets: "https://sheets.new",
  docs: "https://docs.new",
  slides: "https://slides.new",
};

export interface DriveUploadResult {
  mode: "drive_api" | "clipboard_handoff";
  target: GoogleWorkspaceTarget;
  launchUrl: string;
  fileId?: string;
  clipboardText?: string;
  clipboardHtml?: string;
  message: string;
}

export function buildMultipartDrivePayload(opts: {
  name: string;
  target: GoogleWorkspaceTarget;
  sourceMimeType: string;
  bytes: Buffer;
}): { boundary: string; body: Buffer; contentType: string } {
  const boundary = `browzzer_${crypto.randomUUID().replace(/-/g, "")}`;
  const metadataJson = JSON.stringify({
    name: opts.name,
    mimeType: GOOGLE_MIME_MAP[opts.target],
  });

  const headPart = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadataJson}\r\n` +
      `--${boundary}\r\nContent-Type: ${opts.sourceMimeType}\r\n\r\n`,
    "utf8",
  );
  const tailPart = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return {
    boundary,
    contentType: `multipart/related; boundary=${boundary}`,
    body: Buffer.concat([headPart, opts.bytes, tailPart]),
  };
}

export async function uploadToGoogleDriveWorkspace(opts: {
  oauthToken: string;
  target: GoogleWorkspaceTarget;
  name: string;
  sourceMimeType: string;
  bytes: Buffer;
  fetchFn?: typeof fetch;
}): Promise<DriveUploadResult> {
  const fetcher = opts.fetchFn ?? fetch;
  const multipart = buildMultipartDrivePayload({
    name: opts.name,
    target: opts.target,
    sourceMimeType: opts.sourceMimeType,
    bytes: opts.bytes,
  });

  const res = await fetcher(
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${opts.oauthToken.trim()}`,
        "Content-Type": multipart.contentType,
      },
      body: new Uint8Array(multipart.body),
    },
  );

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(
      `Google Drive sync failed (${res.status}): ${errText.slice(0, 220) || res.statusText}`,
    );
  }

  const parsed = (await res.json()) as { id?: string; webViewLink?: string; name?: string };
  const launchUrl =
    parsed.webViewLink ||
    (opts.target === "sheets"
      ? `https://docs.google.com/spreadsheets/d/${parsed.id}/edit`
      : opts.target === "slides"
        ? `https://docs.google.com/presentation/d/${parsed.id}/edit`
        : `https://docs.google.com/document/d/${parsed.id}/edit`);

  return {
    mode: "drive_api",
    target: opts.target,
    fileId: parsed.id,
    launchUrl,
    message: `Synced "${parsed.name || opts.name}" directly to Google ${opts.target.charAt(0).toUpperCase() + opts.target.slice(1)}.`,
  };
}

export function buildClipboardHandoffForGoogle(opts: {
  target: GoogleWorkspaceTarget;
  fileName: string;
  textContent?: string;
  docxBlocks?: Array<{ kind: string; text?: string; rows?: string[][] }>;
  slides?: Array<{ title: string; bullets: string[]; notes?: string }>;
  sheets?: Array<{ name: string; rows: string[][]; formulas?: Record<string, string> }>;
}): DriveUploadResult {
  const launchUrl = GOOGLE_NEW_URLS[opts.target];

  if (opts.target === "sheets") {
    const first = opts.sheets?.[0];
    const tsv = (first?.rows ?? [])
      .map((row) => row.map((cell) => String(cell ?? "").replace(/\t|\r?\n/g, " ")).join("\t"))
      .join("\n");
    return {
      mode: "clipboard_handoff",
      target: "sheets",
      launchUrl,
      clipboardText: tsv || opts.textContent || "",
      message: `Sheet rows copied to clipboard — press Ctrl+V in your new Google Sheet tab to paste instantly (or connect a Google Drive OAuth token for 1-click upload).`,
    };
  }

  if (opts.target === "slides") {
    const outline = (opts.slides ?? [])
      .map(
        (sl, idx) =>
          `Slide ${idx + 1}: ${sl.title}\n${sl.bullets.map((b) => `• ${b}`).join("\n")}`,
      )
      .join("\n\n");
    return {
      mode: "clipboard_handoff",
      target: "slides",
      launchUrl,
      clipboardText: outline || opts.textContent || opts.fileName,
      message: `Slide outline copied & opened Google Slides — use File → Import slides (${opts.fileName}) or paste outline directly.`,
    };
  }

  // Docs HTML + plain text handoff
  const htmlParts: string[] = [];
  const textParts: string[] = [];
  if (opts.docxBlocks?.length) {
    for (const b of opts.docxBlocks) {
      if (b.kind === "table" && b.rows?.length) {
        const rowsHtml = b.rows
          .map(
            (r, idx) =>
              `<tr>${r.map((c) => (idx === 0 ? `<th>${c}</th>` : `<td>${c}</td>`)).join("")}</tr>`,
          )
          .join("");
        htmlParts.push(`<table border="1" cellpadding="6">${rowsHtml}</table>`);
        textParts.push(b.rows.map((r) => r.join("\t")).join("\n"));
      } else if (b.text) {
        const tag = b.kind === "h1" || b.kind === "h2" || b.kind === "h3" ? b.kind : b.kind === "li" ? "li" : "p";
        htmlParts.push(`<${tag}>${b.text}</${tag}>`);
        textParts.push(b.kind === "li" ? `• ${b.text}` : b.text);
      }
    }
  } else {
    const raw = (opts.textContent || "").trim();
    textParts.push(raw);
    htmlParts.push(
      raw
        .split(/\r?\n\r?\n/)
        .map((blk) => `<p>${blk.replace(/\n/g, "<br/>")}</p>`)
        .join(""),
    );
  }

  return {
    mode: "clipboard_handoff",
    target: "docs",
    launchUrl,
    clipboardHtml: `<div>${htmlParts.join("\n")}</div>`,
    clipboardText: textParts.join("\n\n"),
    message: `Formatted document copied to clipboard — press Ctrl+V in Google Docs (or add a Google Drive OAuth token for direct 1-click cloud upload).`,
  };
}
