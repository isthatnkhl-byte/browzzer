import React, { useCallback, useEffect, useMemo, useState } from "react";
import { colIndexToLetters, evaluateSheetCells } from "../../shared/sheetFormulas";
import { extractMarkdownHeadings, MarkdownRichView } from "./MarkdownRichView";
import "./FileReaderPreviewer.css";

interface ParsedSlideView {
  index: number;
  title: string;
  bullets: string[];
  tables?: string[][][];
  notes?: string;
  accentHex?: string;
  backgroundHex?: string;
}

interface ParsedDocxBlock {
  kind: "h1" | "h2" | "h3" | "p" | "li" | "table";
  text?: string;
  runs?: Array<{ text: string; bold?: boolean; italic?: boolean; underline?: boolean; color?: string }>;
  rows?: string[][];
}

interface ParsedSheetTabView {
  name: string;
  rows: string[][];
  formulas?: Record<string, string>;
}

interface ReaderDocumentPayload {
  source: string;
  fileName: string;
  ext: string;
  kind: "markdown" | "docx" | "pptx" | "sheet" | "json" | "text";
  sizeBytes: number;
  isLocalWritable: boolean;
  resolvedLocalPath?: string;
  textContent?: string;
  slides?: ParsedSlideView[];
  docxBlocks?: ParsedDocxBlock[];
  sheets?: ParsedSheetTabView[];
}

interface ReaderRecentEntry {
  source: string;
  fileName: string;
  kind: ReaderDocumentPayload["kind"];
  lastOpenedAt: number;
}

function extractFileParam(url: string): string {
  const qIdx = url.indexOf("?");
  if (qIdx === -1) return "";
  return new URLSearchParams(url.slice(qIdx + 1)).get("file")?.trim() ?? "";
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export const FileReaderPreviewer: React.FC<{
  url: string;
  onNavigate: (targetUrl: string) => void;
}> = ({ url, onNavigate }) => {
  const api = typeof window !== "undefined" ? window.browzzerAPI : undefined;
  const sourceParam = useMemo(() => extractFileParam(url), [url]);

  const [doc, setDoc] = useState<ReaderDocumentPayload | null>(null);
  const [recent, setRecent] = useState<ReaderRecentEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [toast, setToast] = useState("");
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);

  // Markdown controls
  const [mdDraft, setMdDraft] = useState("");
  const [mdSplitEdit, setMdSplitEdit] = useState(false);
  const [mdTheme, setMdTheme] = useState<"dark" | "paper" | "sepia">("dark");
  const [mdFont, setMdFont] = useState<"sans" | "serif" | "mono">("sans");
  const [mdWide, setMdWide] = useState(false);

  // DOCX editable state
  const [docxEditMode, setDocxEditMode] = useState(false);
  const [editableDocxBlocks, setEditableDocxBlocks] = useState<ParsedDocxBlock[]>([]);

  // PPTX editable state
  const [pptEditMode, setPptEditMode] = useState(false);
  const [editableSlides, setEditableSlides] = useState<ParsedSlideView[]>([]);
  const [slideIdx, setSlideIdx] = useState(0);

  // Sheet editable state
  const [editableSheets, setEditableSheets] = useState<ParsedSheetTabView[]>([]);
  const [sheetIdx, setSheetIdx] = useState(0);
  const [sheetFilter, setSheetFilter] = useState("");
  const [selectedCell, setSelectedCell] = useState<{ r: number; c: number }>({ r: 0, c: 0 });
  const [editingCell, setEditingCell] = useState<{ r: number; c: number } | null>(null);
  const [selectedColStats, setSelectedColStats] = useState<{ count: number; sum: number; avg: number; numCount: number } | null>(null);

  // Google Workspace cloud sync state
  const [driveConnected, setDriveConnected] = useState(false);
  const [driveTokenModalOpen, setDriveTokenModalOpen] = useState(false);
  const [driveTokenDraft, setDriveTokenDraft] = useState("");
  const [exportingGoogle, setExportingGoogle] = useState(false);

  // Quick create modal
  const [createOpen, setCreateOpen] = useState(false);
  const [createKind, setCreateKind] = useState<"markdown" | "docx" | "pptx" | "xlsx" | "csv">("markdown");
  const [createName, setCreateName] = useState("");
  const [createTitle, setCreateTitle] = useState("");
  const [createBody, setCreateBody] = useState("");

  const showToast = (msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast(""), 3500);
  };

  const refreshRecent = useCallback(() => {
    if (!api) return;
    void api.invoke("reader:list-recent", {}).then((list) => {
      if (Array.isArray(list)) setRecent(list as ReaderRecentEntry[]);
    });
    void api.invoke("reader:get-google-token-status", {}).then((st) => {
      const rec = st as { connected?: boolean } | undefined;
      if (rec) setDriveConnected(Boolean(rec.connected));
    });
  }, [api]);

  useEffect(() => {
    refreshRecent();
  }, [refreshRecent]);

  useEffect(() => {
    if (!api || !sourceParam) {
      setDoc(null);
      setErrorMsg("");
      setDirty(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setErrorMsg("");
    setDirty(false);
    setSlideIdx(0);
    setSheetIdx(0);
    setSheetFilter("");
    setSelectedColStats(null);
    setDocxEditMode(false);
    setPptEditMode(false);
    setEditingCell(null);

    void api
      .invoke("reader:load", { source: sourceParam })
      .then((res) => {
        if (cancelled) return;
        const loaded = res as ReaderDocumentPayload;
        setDoc(loaded);
        setMdDraft(loaded.textContent ?? "");
        setEditableDocxBlocks(loaded.docxBlocks ?? []);
        setEditableSlides(loaded.slides ?? []);
        setEditableSheets(loaded.sheets ?? []);
        refreshRecent();
      })
      .catch((err) => {
        if (!cancelled) {
          setErrorMsg(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [api, sourceParam, refreshRecent]);

  const headings = useMemo(
    () => (doc?.kind === "markdown" ? extractMarkdownHeadings(mdDraft) : []),
    [doc?.kind, mdDraft],
  );

  const activeSheet = editableSheets[sheetIdx] ?? editableSheets[0];

  const evaluatedSheetRows = useMemo(() => {
    if (!activeSheet) return [];
    return evaluateSheetCells(activeSheet.rows, activeSheet.formulas);
  }, [activeSheet]);

  const filteredSheetRows = useMemo(() => {
    const q = sheetFilter.trim().toLowerCase();
    const mapped = evaluatedSheetRows.map((row, origIndex) => ({ row, origIndex }));
    if (!q) return mapped;
    return mapped.filter(
      ({ row, origIndex }) =>
        origIndex === 0 || row.some((c) => c.toLowerCase().includes(q)),
    );
  }, [evaluatedSheetRows, sheetFilter]);

  const handleOpenPicker = async () => {
    if (!api) return;
    const res = (await api.invoke("reader:pick-file", {})) as {
      canceled?: boolean;
      filePath?: string;
    };
    if (!res?.canceled && res?.filePath) {
      onNavigate(`browzzer://reader?file=${encodeURIComponent(res.filePath)}`);
    }
  };

  const handleSaveCurrentFile = async () => {
    if (!api || !doc?.resolvedLocalPath) return;
    setSaving(true);
    try {
      if (doc.kind === "markdown" || doc.kind === "text" || doc.kind === "json") {
        await api.invoke("reader:save-markdown", {
          filePath: doc.resolvedLocalPath,
          content: mdDraft,
        });
      } else if (doc.kind === "docx") {
        await api.invoke("reader:save-structured", {
          filePath: doc.resolvedLocalPath,
          kind: "docx",
          docxBlocks: editableDocxBlocks.map((b) => ({
            kind: b.kind,
            text: b.text,
            rows: b.rows,
          })),
        });
      } else if (doc.kind === "pptx") {
        await api.invoke("reader:save-structured", {
          filePath: doc.resolvedLocalPath,
          kind: "pptx",
          title: doc.fileName.replace(/\.pptx$/i, ""),
          slides: editableSlides,
        });
      } else if (doc.kind === "sheet") {
        await api.invoke("reader:save-structured", {
          filePath: doc.resolvedLocalPath,
          kind: doc.ext.toLowerCase() === ".csv" ? "csv" : "xlsx",
          sheets: editableSheets,
        });
      }
      setDirty(false);
      showToast(`Saved ${doc.fileName}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Could not save file");
    } finally {
      setSaving(false);
    }
  };

  const handleExportToGoogle = async () => {
    if (!api || !doc) return;
    const target: "sheets" | "docs" | "slides" =
      doc.kind === "sheet" ? "sheets" : doc.kind === "pptx" ? "slides" : "docs";
    setExportingGoogle(true);
    try {
      const res = (await api.invoke("reader:export-google", {
        target,
        filePath: doc.resolvedLocalPath,
        fileName: doc.fileName,
        kind: doc.kind,
        textContent: doc.kind === "markdown" ? mdDraft : doc.textContent,
        docxBlocks: editableDocxBlocks.map((b) => ({
          kind: b.kind,
          text: b.text,
          rows: b.rows,
        })),
        slides: editableSlides,
        sheets: editableSheets,
      })) as { message?: string };
      showToast(res?.message || `Opened in Google ${target}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Google sync failed");
    } finally {
      setExportingGoogle(false);
    }
  };

  const handleSaveDriveToken = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!api) return;
    const res = (await api.invoke("reader:set-google-token", {
      token: driveTokenDraft.trim(),
    })) as { connected?: boolean };
    setDriveConnected(Boolean(res?.connected));
    setDriveTokenModalOpen(false);
    setDriveTokenDraft("");
    showToast(res?.connected ? "Google Drive OAuth token saved cleanly" : "Cleared Drive OAuth token");
  };

  const handleCreateFile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!api) return;
    const fallbackName =
      createName.trim() ||
      `new_${createKind === "markdown" ? "note.md" : `${createKind}.${createKind}`}`;
    try {
      const res = (await api.invoke("reader:create-file", {
        kind: createKind,
        fileName: fallbackName,
        title: createTitle.trim() || undefined,
        content: createBody,
      })) as { previewUrl?: string };
      setCreateOpen(false);
      setCreateName("");
      setCreateTitle("");
      setCreateBody("");
      if (res?.previewUrl) {
        onNavigate(res.previewUrl);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const updateSheetCell = (rowIdx: number, colIdx: number, rawInput: string) => {
    setEditableSheets((prev) =>
      prev.map((sh, idx) => {
        if (idx !== sheetIdx) return sh;
        const rowsCopy = sh.rows.map((r) => [...r]);
        while (rowsCopy.length <= rowIdx) rowsCopy.push([]);
        const row = rowsCopy[rowIdx]!;
        while (row.length <= colIdx) row.push("");
        const refKey = `${colIndexToLetters(colIdx)}${rowIdx + 1}`;
        const nextFormulas = { ...(sh.formulas ?? {}) };
        if (rawInput.trim().startsWith("=")) {
          nextFormulas[refKey] = rawInput.trim();
          row[colIdx] = rawInput.trim();
        } else {
          delete nextFormulas[refKey];
          row[colIdx] = rawInput;
        }
        return { ...sh, rows: rowsCopy, formulas: nextFormulas };
      }),
    );
    setDirty(true);
  };

  const addSheetRow = () => {
    setEditableSheets((prev) =>
      prev.map((sh, idx) => {
        if (idx !== sheetIdx) return sh;
        const colCount = Math.max(2, ...(sh.rows.map((r) => r.length)));
        return { ...sh, rows: [...sh.rows, Array(colCount).fill("")] };
      }),
    );
    setDirty(true);
  };

  const addSheetColumn = () => {
    setEditableSheets((prev) =>
      prev.map((sh, idx) => {
        if (idx !== sheetIdx) return sh;
        const rows = sh.rows.map((r, rIdx) => [...r, rIdx === 0 ? `Col ${r.length + 1}` : ""]);
        return { ...sh, rows };
      }),
    );
    setDirty(true);
  };

  const addSheetTab = () => {
    const nextNum = editableSheets.length + 1;
    setEditableSheets((prev) => [
      ...prev,
      {
        name: `Sheet${nextNum}`,
        rows: [
          ["Column A", "Column B", "Total"],
          ["Item 1", "10", "=B2*2"],
        ],
        formulas: { C2: "=B2*2" },
      },
    ]);
    setSheetIdx(editableSheets.length);
    setDirty(true);
  };

  const computeColStats = (colIndex: number) => {
    if (evaluatedSheetRows.length === 0) return;
    let count = 0;
    let sum = 0;
    let numCount = 0;
    for (let r = 1; r < evaluatedSheetRows.length; r += 1) {
      const val = (evaluatedSheetRows[r]?.[colIndex] ?? "").trim();
      if (val !== "") count += 1;
      const num = Number(val);
      if (val !== "" && !Number.isNaN(num) && Number.isFinite(num)) {
        sum += num;
        numCount += 1;
      }
    }
    setSelectedColStats({
      count,
      sum,
      numCount,
      avg: numCount > 0 ? sum / numCount : 0,
    });
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    const file = e.dataTransfer.files?.[0] as (File & { path?: string }) | undefined;
    if (!file?.path) return;
    if (file.path.toLowerCase().endsWith(".pdf")) {
      onNavigate(`browzzer://tools?file=${encodeURIComponent(file.path)}`);
    } else {
      onNavigate(`browzzer://reader?file=${encodeURIComponent(file.path)}`);
    }
  };

  const activeFormulaBarValue = activeSheet
    ? activeSheet.formulas?.[`${colIndexToLetters(selectedCell.c)}${selectedCell.r + 1}`] ??
      activeSheet.rows[selectedCell.r]?.[selectedCell.c] ??
      ""
    : "";

  const googleTargetLabel =
    doc?.kind === "sheet"
      ? "Sync to Google Sheets"
      : doc?.kind === "pptx"
        ? "Sync to Google Slides"
        : "Sync to Google Docs";

  return (
    <div
      className="reader-shell"
      onDragOver={(e) => e.preventDefault()}
      onDrop={handleDrop}
    >
      <div className="reader-toolbar">
        <div className="reader-toolbar-group">
          <div className="doc-studio-pill-track">
            <button type="button" className="doc-studio-tool-btn active" onClick={() => void handleOpenPicker()}>
              Open File
            </button>
            <button type="button" className="doc-studio-tool-btn" onClick={() => setCreateOpen((v) => !v)}>
              + New File
            </button>
            <button
              type="button"
              className="doc-studio-tool-btn"
              onClick={() => onNavigate("browzzer://tools")}
            >
              PDF Studio
            </button>
          </div>
          {doc && (
            <div className="doc-studio-file-chip" title={doc.fileName}>
              <span className="doc-studio-kind-badge">{doc.kind}</span>
              <span className="doc-studio-filename">
                {doc.fileName}
                {dirty ? " •" : ""}
              </span>
            </div>
          )}
        </div>

        <div className="reader-toolbar-group">
          {doc?.kind === "markdown" && (
            <>
              <div className="doc-studio-pill-track">
                {(["dark", "paper", "sepia"] as const).map((t) => (
                  <button
                    key={t}
                    type="button"
                    className={`doc-studio-tool-btn ${mdTheme === t ? "active" : ""}`}
                    onClick={() => setMdTheme(t)}
                  >
                    {t.charAt(0).toUpperCase() + t.slice(1)}
                  </button>
                ))}
              </div>
              <div className="doc-studio-pill-track">
                {(["sans", "serif", "mono"] as const).map((f) => (
                  <button
                    key={f}
                    type="button"
                    className={`doc-studio-tool-btn ${mdFont === f ? "active" : ""}`}
                    onClick={() => setMdFont(f)}
                  >
                    {f.charAt(0).toUpperCase() + f.slice(1)}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className={`doc-studio-tool-btn ${mdWide ? "active" : ""}`}
                onClick={() => setMdWide((v) => !v)}
              >
                {mdWide ? "Wide" : "Focused"}
              </button>
              <button
                type="button"
                className={`doc-studio-tool-btn ${mdSplitEdit ? "active" : ""}`}
                onClick={() => setMdSplitEdit((v) => !v)}
              >
                Split Edit
              </button>
            </>
          )}

          {doc?.kind === "docx" && (
            <button
              type="button"
              className={`doc-studio-tool-btn ${docxEditMode ? "active" : ""}`}
              onClick={() => setDocxEditMode((v) => !v)}
            >
              {docxEditMode ? "Preview Doc" : "Edit Sections"}
            </button>
          )}

          {doc?.kind === "pptx" && (
            <button
              type="button"
              className={`doc-studio-tool-btn ${pptEditMode ? "active" : ""}`}
              onClick={() => setPptEditMode((v) => !v)}
            >
              {pptEditMode ? "Present View" : "Edit Slides"}
            </button>
          )}

          {doc?.kind === "sheet" && (
            <input
              className="field-input"
              style={{ width: 160, height: 28, fontSize: 12 }}
              placeholder="Filter rows..."
              value={sheetFilter}
              onChange={(e) => setSheetFilter(e.target.value)}
            />
          )}

          {doc?.isLocalWritable && (
            <button
              type="button"
              className={`pill-btn ${dirty ? "primary" : ""}`}
              disabled={saving}
              onClick={() => void handleSaveCurrentFile()}
            >
              {saving ? "Saving..." : dirty ? "Save Changes" : "Save"}
            </button>
          )}

          {doc && (
            <div className="doc-studio-pill-track">
              <button
                type="button"
                className="doc-studio-tool-btn"
                disabled={exportingGoogle}
                onClick={() => void handleExportToGoogle()}
                title={
                  driveConnected
                    ? "Upload directly to Google Workspace via Drive OAuth"
                    : "Open in Google Workspace with instant clipboard copy (or configure Drive OAuth)"
                }
              >
                {exportingGoogle ? "Syncing..." : googleTargetLabel}
              </button>
              <button
                type="button"
                className={`doc-studio-tool-btn ${driveConnected ? "active" : ""}`}
                title="Configure Google Drive OAuth Token for direct 1-click upload"
                onClick={() => setDriveTokenModalOpen((v) => !v)}
              >
                {driveConnected ? "Drive ✓" : "Drive OAuth"}
              </button>
            </div>
          )}

          {doc && (
            <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              {formatBytes(doc.sizeBytes)}
            </span>
          )}
        </div>
      </div>

      {toast && (
        <div style={{ padding: "6px 14px", fontSize: 12, background: "var(--accent-soft)", borderBottom: "1px solid var(--border-subtle)" }}>
          {toast}
        </div>
      )}

      {driveTokenModalOpen && (
        <form
          className="card"
          style={{ margin: "10px 14px 0", display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}
          onSubmit={(e) => void handleSaveDriveToken(e)}
        >
          <strong style={{ fontSize: 12 }}>Google Drive OAuth Access Token:</strong>
          <input
            type="password"
            className="field-input"
            style={{ flex: 1, minWidth: 260 }}
            placeholder="Paste OAuth Bearer token (drive.file scope) for 1-click cloud sync..."
            value={driveTokenDraft}
            onChange={(e) => setDriveTokenDraft(e.target.value)}
          />
          <button type="submit" className="pill-btn primary">
            Save Token
          </button>
          <button type="button" className="pill-btn" onClick={() => setDriveTokenModalOpen(false)}>
            Close
          </button>
        </form>
      )}

      {createOpen && (
        <form
          className="card"
          style={{ margin: 14, display: "flex", flexDirection: "column", gap: 8 }}
          onSubmit={(e) => void handleCreateFile(e)}
        >
          <div className="row-between">
            <strong>Create File in Downloads/Browzzer</strong>
            <div className="doc-studio-pill-track">
              {(
                [
                  { id: "markdown", label: "Markdown (.md)" },
                  { id: "docx", label: "Word (.docx)" },
                  { id: "pptx", label: "Slides (.pptx)" },
                  { id: "xlsx", label: "Sheet (.xlsx)" },
                  { id: "csv", label: "CSV (.csv)" },
                ] as const
              ).map((k) => (
                <button
                  key={k.id}
                  type="button"
                  className={`doc-studio-tool-btn ${createKind === k.id ? "active" : ""}`}
                  onClick={() => setCreateKind(k.id)}
                >
                  {k.label}
                </button>
              ))}
            </div>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            <input
              className="field-input"
              placeholder={`Filename (e.g. report.${createKind === "markdown" ? "md" : createKind})`}
              value={createName}
              onChange={(e) => setCreateName(e.target.value)}
            />
            <input
              className="field-input"
              placeholder="Title (optional)"
              value={createTitle}
              onChange={(e) => setCreateTitle(e.target.value)}
            />
          </div>
          <textarea
            className="skills-textarea"
            placeholder="Initial content (Markdown, slide bullets per line, or CSV rows)..."
            value={createBody}
            onChange={(e) => setCreateBody(e.target.value)}
          />
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
            <button type="button" className="pill-btn" onClick={() => setCreateOpen(false)}>
              Cancel
            </button>
            <button type="submit" className="pill-btn primary">
              Create &amp; Preview
            </button>
          </div>
        </form>
      )}

      <div className="reader-body">
        {doc?.kind === "markdown" && headings.length > 0 && (
          <aside className="reader-sidebar">
            <div className="reader-sidebar-heading">Contents</div>
            {headings.map((h) => (
              <button
                key={h.id}
                type="button"
                className="reader-outline-btn"
                style={{ paddingLeft: 8 + (h.level - 1) * 10 }}
                onClick={() => document.getElementById(h.id)?.scrollIntoView({ behavior: "smooth" })}
              >
                {h.text}
              </button>
            ))}
          </aside>
        )}

        <main className="reader-stage">
          {loading && <div className="card">Loading preview...</div>}
          {errorMsg && (
            <div className="card" style={{ maxWidth: 640, color: "var(--danger, #f43f5e)" }}>
              <strong>Could not open file</strong>
              <div>{errorMsg}</div>
            </div>
          )}

          {!loading && !errorMsg && !doc && (
            <div className="doc-studio-empty">
              <div>
                <h2 style={{ marginBottom: 6 }}>Browzzer File &amp; Markdown Reader</h2>
                <div style={{ fontSize: 13, color: "var(--text-secondary)" }}>
                  Clean previewers &amp; inline editors for <strong>.md</strong>, <strong>.docx</strong>, <strong>.pptx</strong>, and <strong>.xlsx / .csv</strong> Google Sheets workbooks — with live formula evaluation and 1-click Google Workspace Sync.
                </div>
              </div>
              <div style={{ display: "flex", justifyContent: "center", gap: 10, flexWrap: "wrap" }}>
                <button type="button" className="pill-btn primary" onClick={() => void handleOpenPicker()}>
                  Open File (.md, .docx, .pptx, .xlsx)
                </button>
                <button type="button" className="pill-btn" onClick={() => setCreateOpen(true)}>
                  + Create New Document
                </button>
                <button type="button" className="pill-btn" onClick={() => onNavigate("browzzer://tools")}>
                  Switch to PDF Studio
                </button>
              </div>
              {recent.length > 0 && (
                <div>
                  <div style={{ fontSize: 11.5, color: "var(--text-muted)", fontWeight: 600, marginBottom: 8, textAlign: "left" }}>
                    Recent Files
                  </div>
                  <div className="doc-studio-recent-grid">
                    {recent.map((item) => (
                      <button
                        key={item.source}
                        type="button"
                        className="doc-studio-recent-card"
                        onClick={() => onNavigate(`browzzer://reader?file=${encodeURIComponent(item.source)}`)}
                      >
                        <strong style={{ fontSize: 12.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {item.fileName}
                        </strong>
                        <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          {item.kind.toUpperCase()}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {!loading && !errorMsg && doc?.kind === "markdown" && (
            <div
              className={`reader-md-container is-${mdTheme} font-${mdFont}`}
              style={{ maxWidth: mdSplitEdit || mdWide ? 1160 : 860 }}
            >
              <div className={mdSplitEdit ? "reader-md-split" : undefined}>
                {mdSplitEdit && (
                  <textarea
                    className="reader-md-editor"
                    value={mdDraft}
                    onChange={(e) => {
                      setMdDraft(e.target.value);
                      setDirty(true);
                    }}
                  />
                )}
                <div className="reader-md-scroll">
                  <MarkdownRichView source={mdDraft} />
                </div>
              </div>
            </div>
          )}

          {!loading && !errorMsg && doc?.kind === "docx" && (
            <div className="reader-docx-paper">
              {docxEditMode ? (
                <div className="reader-docx-editor">
                  <div className="row-between" style={{ marginBottom: 12 }}>
                    <strong>Inline Document Section Editor</strong>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        className="pill-btn"
                        onClick={() => {
                          setEditableDocxBlocks((prev) => [...prev, { kind: "h2", text: "New Section Heading" }]);
                          setDirty(true);
                        }}
                      >
                        + Heading
                      </button>
                      <button
                        type="button"
                        className="pill-btn"
                        onClick={() => {
                          setEditableDocxBlocks((prev) => [...prev, { kind: "p", text: "New paragraph text..." }]);
                          setDirty(true);
                        }}
                      >
                        + Paragraph
                      </button>
                      <button
                        type="button"
                        className="pill-btn"
                        onClick={() => {
                          setEditableDocxBlocks((prev) => [...prev, { kind: "li", text: "Bullet point..." }]);
                          setDirty(true);
                        }}
                      >
                        + Bullet
                      </button>
                    </div>
                  </div>
                  {editableDocxBlocks.map((b, idx) => (
                    <div key={idx} className="reader-docx-edit-row">
                      <select
                        className="field-select"
                        style={{ width: 92 }}
                        value={b.kind}
                        onChange={(e) => {
                          const nextKind = e.target.value as ParsedDocxBlock["kind"];
                          setEditableDocxBlocks((prev) =>
                            prev.map((item, i) => (i === idx ? { ...item, kind: nextKind } : item)),
                          );
                          setDirty(true);
                        }}
                      >
                        <option value="h1">H1</option>
                        <option value="h2">H2</option>
                        <option value="h3">H3</option>
                        <option value="p">Body</option>
                        <option value="li">Bullet</option>
                      </select>
                      {b.kind === "table" && b.rows ? (
                        <span style={{ flex: 1, fontSize: 12, color: "#475569" }}>
                          Table ({b.rows.length} rows × {b.rows[0]?.length ?? 0} cols)
                        </span>
                      ) : (
                        <input
                          className="field-input"
                          style={{ flex: 1, background: "#f8fafc", color: "#0f172a" }}
                          value={b.text ?? ""}
                          onChange={(e) => {
                            const val = e.target.value;
                            setEditableDocxBlocks((prev) =>
                              prev.map((item, i) => (i === idx ? { ...item, text: val, runs: undefined } : item)),
                            );
                            setDirty(true);
                          }}
                        />
                      )}
                      <button
                        type="button"
                        className="pill-btn"
                        onClick={() => {
                          setEditableDocxBlocks((prev) => prev.filter((_, i) => i !== idx));
                          setDirty(true);
                        }}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                editableDocxBlocks.map((b, idx) => {
                  if (b.kind === "table" && b.rows) {
                    return (
                      <div key={idx} className="md-table-scroll">
                        <table className="md-rich-table">
                          <tbody>
                            {b.rows.map((r, rIdx) => (
                              <tr key={rIdx}>
                                {r.map((cell, cIdx) =>
                                  rIdx === 0 ? <th key={cIdx}>{cell}</th> : <td key={cIdx}>{cell}</td>,
                                )}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    );
                  }
                  const runNodes =
                    b.runs?.map((r, rIdx) => (
                      <span
                        key={rIdx}
                        style={{
                          fontWeight: r.bold ? 700 : undefined,
                          fontStyle: r.italic ? "italic" : undefined,
                          textDecoration: r.underline ? "underline" : undefined,
                          color: r.color,
                        }}
                      >
                        {r.text}
                      </span>
                    )) ?? b.text;

                  if (b.kind === "h1") return <h1 key={idx}>{runNodes}</h1>;
                  if (b.kind === "h2") return <h2 key={idx}>{runNodes}</h2>;
                  if (b.kind === "h3") return <h3 key={idx}>{runNodes}</h3>;
                  if (b.kind === "li") return <li key={idx} style={{ marginLeft: 20 }}>{runNodes}</li>;
                  return <p key={idx}>{runNodes}</p>;
                })
              )}
            </div>
          )}

          {!loading && !errorMsg && doc?.kind === "pptx" && editableSlides.length > 0 && (
            <div className="reader-ppt-layout">
              <div className="reader-ppt-strip">
                {editableSlides.map((sl, idx) => (
                  <button
                    key={`${sl.index}-${idx}`}
                    type="button"
                    className={`reader-ppt-thumb ${slideIdx === idx ? "active" : ""}`}
                    style={sl.backgroundHex ? { background: sl.backgroundHex } : undefined}
                    onClick={() => setSlideIdx(idx)}
                  >
                    <span className="reader-ppt-thumb-num">Slide {idx + 1}</span>
                    <span className="reader-ppt-thumb-title">{sl.title}</span>
                  </button>
                ))}
                {pptEditMode && (
                  <button
                    type="button"
                    className="pill-btn primary"
                    style={{ width: "100%" }}
                    onClick={() => {
                      const nextSlide: ParsedSlideView = {
                        index: editableSlides.length + 1,
                        title: `Slide ${editableSlides.length + 1}`,
                        bullets: ["Key point 1", "Key point 2"],
                        backgroundHex: "#0f172a",
                        accentHex: "#8b5cf6",
                      };
                      setEditableSlides((prev) => [...prev, nextSlide]);
                      setSlideIdx(editableSlides.length);
                      setDirty(true);
                    }}
                  >
                    + Add Slide
                  </button>
                )}
              </div>
              {(() => {
                const sl = editableSlides[slideIdx] ?? editableSlides[0]!;
                return (
                  <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                    {pptEditMode ? (
                      <div className="reader-ppt-editor-card">
                        <div className="row-between">
                          <strong>Edit Slide {slideIdx + 1}</strong>
                          <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                            {["#8b5cf6", "#3b82f6", "#10b981", "#f59e0b", "#f43f5e"].map((hex) => (
                              <button
                                key={hex}
                                type="button"
                                className="doc-studio-swatch"
                                style={{ background: hex }}
                                onClick={() => {
                                  setEditableSlides((prev) =>
                                    prev.map((item, i) => (i === slideIdx ? { ...item, accentHex: hex } : item)),
                                  );
                                  setDirty(true);
                                }}
                              />
                            ))}
                            {editableSlides.length > 1 && (
                              <button
                                type="button"
                                className="pill-btn"
                                onClick={() => {
                                  setEditableSlides((prev) => prev.filter((_, i) => i !== slideIdx));
                                  setSlideIdx((idx) => Math.max(0, idx - 1));
                                  setDirty(true);
                                }}
                              >
                                Delete Slide
                              </button>
                            )}
                          </div>
                        </div>
                        <input
                          className="field-input"
                          placeholder="Slide title"
                          value={sl.title}
                          onChange={(e) => {
                            const val = e.target.value;
                            setEditableSlides((prev) =>
                              prev.map((item, i) => (i === slideIdx ? { ...item, title: val } : item)),
                            );
                            setDirty(true);
                          }}
                        />
                        <textarea
                          className="skills-textarea"
                          rows={6}
                          placeholder="Bullet points (one per line)..."
                          value={sl.bullets.join("\n")}
                          onChange={(e) => {
                            const lines = e.target.value.split("\n");
                            setEditableSlides((prev) =>
                              prev.map((item, i) => (i === slideIdx ? { ...item, bullets: lines } : item)),
                            );
                            setDirty(true);
                          }}
                        />
                        <input
                          className="field-input"
                          placeholder="Speaker notes..."
                          value={sl.notes ?? ""}
                          onChange={(e) => {
                            const val = e.target.value;
                            setEditableSlides((prev) =>
                              prev.map((item, i) => (i === slideIdx ? { ...item, notes: val } : item)),
                            );
                            setDirty(true);
                          }}
                        />
                      </div>
                    ) : (
                      <div
                        className="reader-ppt-stage"
                        style={{ background: sl.backgroundHex || "#0f172a" }}
                      >
                        <div
                          className="reader-ppt-accent"
                          style={{ background: sl.accentHex || "#8b5cf6" }}
                        />
                        <div className="reader-ppt-title">{sl.title}</div>
                        {sl.bullets.filter(Boolean).length > 0 && (
                          <ul className="reader-ppt-bullets">
                            {sl.bullets.filter(Boolean).map((b, i) => (
                              <li key={i}>{b}</li>
                            ))}
                          </ul>
                        )}
                        {sl.tables?.map((tbl, tIdx) => (
                          <div key={tIdx} className="md-table-scroll">
                            <table className="md-rich-table" style={{ color: "#f8fafc" }}>
                              <tbody>
                                {tbl.map((r, rIdx) => (
                                  <tr key={rIdx}>
                                    {r.map((cell, cIdx) =>
                                      rIdx === 0 ? <th key={cIdx}>{cell}</th> : <td key={cIdx}>{cell}</td>,
                                    )}
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        ))}
                      </div>
                    )}
                    <div className="row-between">
                      <div style={{ display: "flex", gap: 8 }}>
                        <button
                          type="button"
                          className="pill-btn"
                          disabled={slideIdx <= 0}
                          onClick={() => setSlideIdx((s) => Math.max(0, s - 1))}
                        >
                          ← Previous
                        </button>
                        <button
                          type="button"
                          className="pill-btn"
                          disabled={slideIdx >= editableSlides.length - 1}
                          onClick={() => setSlideIdx((s) => Math.min(editableSlides.length - 1, s + 1))}
                        >
                          Next →
                        </button>
                      </div>
                      <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                        Slide {slideIdx + 1} of {editableSlides.length}
                      </span>
                    </div>
                    {!pptEditMode && sl.notes && (
                      <div className="reader-ppt-notes">
                        <strong>Speaker Notes: </strong>
                        <span style={{ color: "var(--text-secondary)" }}>{sl.notes}</span>
                      </div>
                    )}
                  </div>
                );
              })()}
            </div>
          )}

          {!loading && !errorMsg && doc?.kind === "sheet" && activeSheet && (
            <div className="reader-sheet-shell">
              <div className="reader-sheet-formulabar">
                <span className="reader-sheet-fx">
                  {colIndexToLetters(selectedCell.c)}{selectedCell.r + 1}
                </span>
                <input
                  className="reader-sheet-formula-input"
                  value={activeFormulaBarValue}
                  placeholder="Enter value or formula (e.g. =SUM(B2:B5))"
                  onChange={(e) => updateSheetCell(selectedCell.r, selectedCell.c, e.target.value)}
                />
                <div style={{ display: "flex", gap: 5 }}>
                  <button type="button" className="pill-btn" onClick={addSheetRow}>
                    + Row
                  </button>
                  <button type="button" className="pill-btn" onClick={addSheetColumn}>
                    + Col
                  </button>
                  <button type="button" className="pill-btn" onClick={addSheetTab}>
                    + Sheet
                  </button>
                </div>
              </div>
              <div className="reader-sheet-grid-wrap">
                <table className="reader-sheet-table">
                  <thead>
                    <tr>
                      <th style={{ width: 42 }}>#</th>
                      {Array.from(
                        { length: Math.max(1, ...(evaluatedSheetRows.map((r) => r.length))) },
                        (_, colIdx) => (
                          <th key={colIdx} onClick={() => computeColStats(colIdx)} title="Click for column Sum / Avg">
                            {colIndexToLetters(colIdx)}
                          </th>
                        ),
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {filteredSheetRows.map(({ row, origIndex }) => {
                      const maxCols = Math.max(1, ...(evaluatedSheetRows.map((r) => r.length)));
                      return (
                        <tr
                          key={origIndex}
                          style={origIndex === 0 ? { fontWeight: 700, background: "rgba(59,130,246,0.08)" } : undefined}
                        >
                          <td style={{ color: "var(--text-muted)", textAlign: "center" }}>{origIndex + 1}</td>
                          {Array.from({ length: maxCols }, (_, cIdx) => {
                            const isSel = selectedCell.r === origIndex && selectedCell.c === cIdx;
                            const isEditing = editingCell?.r === origIndex && editingCell?.c === cIdx;
                            const rawOrFormula =
                              activeSheet.formulas?.[`${colIndexToLetters(cIdx)}${origIndex + 1}`] ??
                              activeSheet.rows[origIndex]?.[cIdx] ??
                              "";
                            return (
                              <td
                                key={cIdx}
                                className={isSel ? "is-selected" : undefined}
                                onClick={() => {
                                  setSelectedCell({ r: origIndex, c: cIdx });
                                  computeColStats(cIdx);
                                }}
                                onDoubleClick={() => {
                                  setSelectedCell({ r: origIndex, c: cIdx });
                                  setEditingCell({ r: origIndex, c: cIdx });
                                }}
                              >
                                {isEditing ? (
                                  <input
                                    className="reader-sheet-cell-input"
                                    value={rawOrFormula}
                                    autoFocus
                                    onChange={(e) => updateSheetCell(origIndex, cIdx, e.target.value)}
                                    onBlur={() => setEditingCell(null)}
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter" || e.key === "Escape") {
                                        setEditingCell(null);
                                      }
                                    }}
                                  />
                                ) : (
                                  row[cIdx] ?? ""
                                )}
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="reader-sheet-footer">
                <div className="reader-sheet-tabs">
                  {editableSheets.map((sh, idx) => (
                    <button
                      key={`${sh.name}-${idx}`}
                      type="button"
                      className={`reader-sheet-tab ${sheetIdx === idx ? "active" : ""}`}
                      onClick={() => {
                        setSheetIdx(idx);
                        setEditingCell(null);
                        setSelectedColStats(null);
                      }}
                    >
                      {sh.name}
                    </button>
                  ))}
                </div>
                {selectedColStats && (
                  <span style={{ color: "var(--text-secondary)" }}>
                    Count: <strong>{selectedColStats.count}</strong>
                    {selectedColStats.numCount > 0 && (
                      <>
                        {" "}· Sum: <strong>{Number(selectedColStats.sum.toFixed(2))}</strong> · Avg:{" "}
                        <strong>{Number(selectedColStats.avg.toFixed(2))}</strong>
                      </>
                    )}
                  </span>
                )}
              </div>
            </div>
          )}

          {!loading && !errorMsg && doc && (doc.kind === "json" || doc.kind === "text") && (
            <div className="reader-md-container is-dark" style={{ maxWidth: 940 }}>
              <pre className="md-code-pre" style={{ padding: 26, whiteSpace: "pre-wrap" }}>
                {(() => {
                  if (doc.kind === "json" && doc.textContent) {
                    try {
                      return JSON.stringify(JSON.parse(doc.textContent), null, 2);
                    } catch {
                      return doc.textContent;
                    }
                  }
                  return doc.textContent ?? "";
                })()}
              </pre>
            </div>
          )}
        </main>
      </div>
    </div>
  );
};
