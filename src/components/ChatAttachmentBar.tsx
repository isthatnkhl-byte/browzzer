import React, { useCallback, useRef, useState } from "react";
import type { ChatAttachmentSummary } from "../../shared/types";
import {
  IconArchive,
  IconClose,
  IconFileText,
  IconFolder,
  IconImage,
  IconPaperclip,
} from "./Icons";

function formatCompactBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      const idx = result.indexOf(",");
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onerror = () => reject(reader.error || new Error("Could not read dropped image"));
    reader.readAsDataURL(file);
  });
}

export function useChatAttachments() {
  const [attachments, setAttachments] = useState<ChatAttachmentSummary[]>([]);
  const [busy, setBusy] = useState(false);

  const appendUnique = useCallback((incoming: ChatAttachmentSummary[]) => {
    if (!incoming.length) return;
    setAttachments((prev) => {
      const seen = new Set(prev.map((a) => `${a.kind}:${a.path || a.name}:${a.sizeBytes}`));
      const next = [...prev];
      for (const item of incoming) {
        const key = `${item.kind}:${item.path || item.name}:${item.sizeBytes}`;
        if (!seen.has(key) && next.length < 12) {
          seen.add(key);
          next.push(item);
        }
      }
      return next;
    });
  }, []);

  const pickAttachments = useCallback(
    async (mode: "files" | "folder" | "zip") => {
      const api = typeof window !== "undefined" ? window.browzzerAPI : undefined;
      if (!api) return;
      setBusy(true);
      try {
        const picked = (await api.invoke("chat:pick-attachments", { mode })) as
          | ChatAttachmentSummary[]
          | undefined;
        if (Array.isArray(picked)) {
          appendUnique(picked);
        }
      } finally {
        setBusy(false);
      }
    },
    [appendUnique]
  );

  const ingestFileList = useCallback(
    async (fileList: FileList | File[]) => {
      const files = Array.from(fileList);
      if (!files.length) return;
      const api = typeof window !== "undefined" ? window.browzzerAPI : undefined;

      const diskPaths: string[] = [];
      const fallbackFiles: File[] = [];
      for (const file of files) {
        const diskPath = (file as File & { path?: string }).path;
        if (diskPath) {
          diskPaths.push(diskPath);
        } else {
          fallbackFiles.push(file);
        }
      }

      setBusy(true);
      try {
        if (diskPaths.length > 0 && api) {
          const ingested = (await api.invoke("chat:ingest-paths", {
            paths: diskPaths.slice(0, 12),
          })) as ChatAttachmentSummary[] | undefined;
          if (Array.isArray(ingested)) {
            appendUnique(ingested);
          }
        }

        if (fallbackFiles.length > 0) {
          const inlineItems: ChatAttachmentSummary[] = [];
          for (const f of fallbackFiles.slice(0, 6)) {
            if (f.type.startsWith("image/") && f.size <= 8 * 1024 * 1024) {
              const b64 = await readFileAsBase64(f);
              inlineItems.push({
                id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                kind: "image",
                name: f.name || "pasted-image.png",
                sizeBytes: f.size,
                mimeType: f.type,
                summary: formatCompactBytes(f.size),
                imageBase64: b64,
              });
            } else if (f.size <= 256_000) {
              const text = await f.text();
              inlineItems.push({
                id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                kind: f.name.toLowerCase().endsWith(".zip") ? "zip" : "file",
                name: f.name,
                sizeBytes: f.size,
                summary: formatCompactBytes(f.size),
                textContext: `File: ${f.name}\n${text.slice(0, 20_000)}`,
              });
            }
          }
          appendUnique(inlineItems);
        }
      } finally {
        setBusy(false);
      }
    },
    [appendUnique]
  );

  const handlePaste = useCallback(
    (e: React.ClipboardEvent) => {
      const items = e.clipboardData?.files;
      if (items && items.length > 0) {
        e.preventDefault();
        void ingestFileList(items);
      }
    },
    [ingestFileList]
  );

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
        e.preventDefault();
        e.stopPropagation();
        void ingestFileList(e.dataTransfer.files);
      }
    },
    [ingestFileList]
  );

  const removeAttachment = useCallback((id: string) => {
    setAttachments((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const clearAttachments = useCallback(() => {
    setAttachments([]);
  }, []);

  return {
    attachments,
    busy,
    pickAttachments,
    handlePaste,
    handleDrop,
    removeAttachment,
    clearAttachments,
  };
}

export const AttachmentBadgeList: React.FC<{
  attachments?: ChatAttachmentSummary[];
  onRemove?: (id: string) => void;
}> = ({ attachments, onRemove }) => {
  if (!attachments || attachments.length === 0) return null;

  return (
    <div className="chat-attachment-tray">
      {attachments.map((att) => (
        <div key={att.id} className="chat-attachment-chip" title={att.path || att.name}>
          {att.kind === "image" && att.imageBase64 ? (
            <img
              src={`data:${att.mimeType || "image/png"};base64,${att.imageBase64}`}
              alt={att.name}
              className="chat-attachment-thumb"
            />
          ) : (
            <span className="chat-attachment-icon">
              {att.kind === "folder" ? (
                <IconFolder size={13} />
              ) : att.kind === "zip" ? (
                <IconArchive size={13} />
              ) : att.kind === "image" ? (
                <IconImage size={13} />
              ) : (
                <IconFileText size={13} />
              )}
            </span>
          )}
          <div className="chat-attachment-meta">
            <span className="chat-attachment-name">{att.name}</span>
            <span className="chat-attachment-sub">
              {att.summary || formatCompactBytes(att.sizeBytes) || att.kind}
            </span>
          </div>
          {onRemove && (
            <button
              type="button"
              className="chat-attachment-remove"
              aria-label={`Remove ${att.name}`}
              onClick={() => onRemove(att.id)}
            >
              <IconClose size={11} />
            </button>
          )}
        </div>
      ))}
    </div>
  );
};

export const AttachPickerButton: React.FC<{
  busy?: boolean;
  onPick: (mode: "files" | "folder" | "zip") => void;
}> = ({ busy, onPick }) => {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open]);

  return (
    <div className="chat-attach-wrap" ref={wrapRef}>
      <button
        type="button"
        className="chat-attach-trigger"
        disabled={busy}
        title="Attach files, images, folders, or ZIP archives"
        aria-label="Attach files, images, folders, or ZIP archives"
        onClick={() => setOpen((v) => !v)}
      >
        <IconPaperclip size={15} />
      </button>

      {open && (
        <div className="chat-attach-menu" role="menu">
          <button
            type="button"
            className="chat-attach-menu-item"
            onClick={() => {
              setOpen(false);
              onPick("files");
            }}
          >
            <IconImage size={14} />
            <span>Files &amp; images</span>
          </button>
          <button
            type="button"
            className="chat-attach-menu-item"
            onClick={() => {
              setOpen(false);
              onPick("folder");
            }}
          >
            <IconFolder size={14} />
            <span>Folder</span>
          </button>
          <button
            type="button"
            className="chat-attach-menu-item"
            onClick={() => {
              setOpen(false);
              onPick("zip");
            }}
          >
            <IconArchive size={14} />
            <span>ZIP archive</span>
          </button>
        </div>
      )}
    </div>
  );
};
