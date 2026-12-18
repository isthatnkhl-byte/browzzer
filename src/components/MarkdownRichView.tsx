import React, { useState } from "react";

export interface MarkdownHeadingItem {
  id: string;
  level: number;
  text: string;
}

export function slugifyHeading(text: string, idx: number): string {
  const base = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return base ? `${base}-${idx}` : `section-${idx}`;
}

export function extractMarkdownHeadings(source: string): MarkdownHeadingItem[] {
  const lines = (source || "").replace(/\r\n/g, "\n").split("\n");
  const out: MarkdownHeadingItem[] = [];
  let inCode = false;
  lines.forEach((line, idx) => {
    if (line.trim().startsWith("```")) {
      inCode = !inCode;
      return;
    }
    if (inCode) return;
    const m = /^(#{1,6})\s+(.+)$/.exec(line.trim());
    if (m) {
      const clean = m[2]!.replace(/\*\*/g, "").replace(/`([^`]+)`/g, "$1").trim();
      out.push({
        id: slugifyHeading(clean, idx),
        level: m[1]!.length,
        text: clean,
      });
    }
  });
  return out;
}

const SAFE_COLOR_RE =
  /^(#[0-9a-fA-F]{3,8}|rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\)|rgba\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*(?:0|1|0?\.\d+)\s*\)|[a-zA-Z]{3,20})$/;

function sanitizeCssColor(raw?: string): string | undefined {
  const clean = (raw || "").trim();
  return clean && SAFE_COLOR_RE.test(clean) ? clean : undefined;
}

function renderInlineRichMarkdown(text: string): React.ReactNode {
  const tokenRe =
    /(`[^`]+`|\*\*\*[^*]+\*\*\*|\*\*[^*]+\*\*|\*[^*]+\*|~~[^~]+~~|==[^=]+==|\[[^\]]+\]\([^)]+\)|<span\s+style=["'][^"']*["']>[\s\S]*?<\/span>|<mark>[\s\S]*?<\/mark>|<font\s+color=["'][^"']+["']>[\s\S]*?<\/font>|\$[^$\n]{1,60}\$|#[0-9a-fA-F]{6}\b)/g;

  const parts = text.split(tokenRe);
  return parts.map((part, i) => {
    if (!part) return null;

    if (part.startsWith("`") && part.endsWith("`")) {
      return (
        <code key={i} className="md-inline-code">
          {part.slice(1, -1)}
        </code>
      );
    }
    if (part.startsWith("***") && part.endsWith("***")) {
      return (
        <strong key={i}>
          <em>{renderInlineRichMarkdown(part.slice(3, -3))}</em>
        </strong>
      );
    }
    if (part.startsWith("**") && part.endsWith("**")) {
      return <strong key={i}>{renderInlineRichMarkdown(part.slice(2, -2))}</strong>;
    }
    if (part.startsWith("*") && part.endsWith("*") && part.length > 2) {
      return <em key={i}>{renderInlineRichMarkdown(part.slice(1, -1))}</em>;
    }
    if (part.startsWith("~~") && part.endsWith("~~")) {
      return <del key={i}>{renderInlineRichMarkdown(part.slice(2, -2))}</del>;
    }
    if (
      (part.startsWith("==") && part.endsWith("==")) ||
      (part.startsWith("<mark>") && part.endsWith("</mark>"))
    ) {
      const inner = part.startsWith("==") ? part.slice(2, -2) : part.slice(6, -7);
      return (
        <mark key={i} className="md-highlight-mark">
          {renderInlineRichMarkdown(inner)}
        </mark>
      );
    }

    const spanMatch = /^<span\s+style=["']([^"']*)["']>([\s\S]*?)<\/span>$/i.exec(part);
    if (spanMatch) {
      const styleText = spanMatch[1] ?? "";
      const fgMatch = /(?:^|;)\s*color\s*:\s*([^;]+)/i.exec(styleText);
      const bgMatch = /(?:^|;)\s*background(?:-color)?\s*:\s*([^;]+)/i.exec(styleText);
      const fwMatch = /(?:^|;)\s*font-weight\s*:\s*(bold|[6-9]00)/i.exec(styleText);
      const ffMatch = /(?:^|;)\s*font-family\s*:\s*([^;]+)/i.exec(styleText);
      const color = sanitizeCssColor(fgMatch?.[1]);
      const backgroundColor = sanitizeCssColor(bgMatch?.[1]);
      return (
        <span
          key={i}
          style={{
            ...(color ? { color } : {}),
            ...(backgroundColor ? { backgroundColor, padding: "1px 4px", borderRadius: 4 } : {}),
            ...(fwMatch ? { fontWeight: 700 } : {}),
            ...(ffMatch?.[1] ? { fontFamily: ffMatch[1].replace(/["']/g, "") } : {}),
          }}
        >
          {renderInlineRichMarkdown(spanMatch[2] ?? "")}
        </span>
      );
    }

    const fontMatch = /^<font\s+color=["']([^"']+)["']>([\s\S]*?)<\/font>$/i.exec(part);
    if (fontMatch) {
      const color = sanitizeCssColor(fontMatch[1]);
      return (
        <span key={i} style={color ? { color } : undefined}>
          {renderInlineRichMarkdown(fontMatch[2] ?? "")}
        </span>
      );
    }

    const linkMatch = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part);
    if (linkMatch) {
      const href = (linkMatch[2] ?? "").trim();
      const safeHref = /^(https?:|mailto:|vizzard:)/i.test(href) ? href : "#";
      return (
        <a key={i} href={safeHref} target="_blank" rel="noreferrer" className="md-rich-link">
          {linkMatch[1]}
        </a>
      );
    }

    if (part.startsWith("$") && part.endsWith("$") && part.length > 2) {
      return (
        <span key={i} className="md-math-pill">
          {part.slice(1, -1)}
        </span>
      );
    }

    if (/^#[0-9a-fA-F]{6}$/.test(part)) {
      return (
        <span key={i} className="md-color-swatch-token">
          <span className="md-color-swatch-dot" style={{ backgroundColor: part }} />
          <code>{part}</code>
        </span>
      );
    }

    return part;
  });
}

const CodeFenceBlock: React.FC<{ language?: string; code: string }> = ({ language, code }) => {
  const [copied, setCopied] = useState(false);
  return (
    <div className="md-code-card">
      <div className="md-code-head">
        <span className="md-code-lang">{language || "code"}</span>
        <button
          type="button"
          className="md-code-copy"
          onClick={() => {
            void navigator.clipboard?.writeText(code).then(() => {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre className="md-code-pre">
        <code>{code}</code>
      </pre>
    </div>
  );
};

function parsePipeRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") && !trimmed.includes("---")) return false;
  const cells = parsePipeRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c));
}

function parseTableAlignments(line: string): Array<"left" | "center" | "right"> {
  return parsePipeRow(line).map((c) => {
    if (c.startsWith(":") && c.endsWith(":")) return "center";
    if (c.endsWith(":")) return "right";
    return "left";
  });
}

export const MarkdownRichView: React.FC<{
  source: string;
  className?: string;
}> = ({ source, className = "" }) => {
  const lines = (source || "").replace(/\r\n/g, "\n").split("\n");
  const elements: React.ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    // Fenced code blocks
    if (trimmed.startsWith("```")) {
      const lang = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith("```")) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      elements.push(
        <CodeFenceBlock key={`code-${i}`} language={lang} code={codeLines.join("\n")} />,
      );
      i += 1;
      continue;
    }

    // Markdown pipe tables
    if (trimmed.includes("|") && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]!)) {
      const headers = parsePipeRow(trimmed);
      const alignments = parseTableAlignments(lines[i + 1]!);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i]!.trim().includes("|") && lines[i]!.trim().length > 0) {
        bodyRows.push(parsePipeRow(lines[i]!));
        i += 1;
      }
      elements.push(
        <div key={`tbl-${i}`} className="md-table-scroll">
          <table className="md-rich-table">
            <thead>
              <tr>
                {headers.map((h, colIdx) => (
                  <th key={colIdx} style={{ textAlign: alignments[colIdx] ?? "left" }}>
                    {renderInlineRichMarkdown(h)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {bodyRows.map((row, rIdx) => (
                <tr key={rIdx}>
                  {headers.map((_, colIdx) => (
                    <td key={colIdx} style={{ textAlign: alignments[colIdx] ?? "left" }}>
                      {renderInlineRichMarkdown(row[colIdx] ?? "")}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Headings H1..H6
    const hMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
    if (hMatch) {
      const level = hMatch[1]!.length;
      const headingText = hMatch[2]!;
      const id = slugifyHeading(headingText.replace(/\*\*/g, ""), i);
      const content = renderInlineRichMarkdown(headingText);
      const Tag = `h${Math.min(6, Math.max(1, level))}` as keyof React.JSX.IntrinsicElements;
      elements.push(
        <Tag key={`h-${i}`} id={id} className={`md-heading md-h${level}`}>
          {content}
        </Tag>,
      );
      i += 1;
      continue;
    }

    // Callout & Blockquotes
    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i]!.trim())) {
        quoteLines.push(lines[i]!.trim().replace(/^>\s?/, ""));
        i += 1;
      }
      const alertMatch = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/i.exec(quoteLines[0] ?? "");
      if (alertMatch) {
        const kind = alertMatch[1]!.toLowerCase();
        elements.push(
          <div key={`alert-${i}`} className={`md-callout is-${kind}`}>
            <div className="md-callout-badge">{alertMatch[1]!.toUpperCase()}</div>
            <div className="md-callout-body">
              {quoteLines.slice(1).map((ql, qIdx) => (
                <p key={qIdx}>{renderInlineRichMarkdown(ql)}</p>
              ))}
            </div>
          </div>,
        );
      } else {
        elements.push(
          <blockquote key={`bq-${i}`} className="md-blockquote">
            {quoteLines.map((ql, qIdx) => (
              <p key={qIdx}>{renderInlineRichMarkdown(ql)}</p>
            ))}
          </blockquote>,
        );
      }
      continue;
    }

    // Unordered & Task Lists
    if (/^[-*+]\s+/.test(trimmed)) {
      const listItems: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i]!.trim())) {
        listItems.push(lines[i]!.trim().replace(/^[-*+]\s+/, ""));
        i += 1;
      }
      elements.push(
        <ul key={`ul-${i}`} className="md-rich-ul">
          {listItems.map((item, idx) => {
            const taskM = /^\[( |x|X)\]\s+([\s\S]+)$/.exec(item);
            if (taskM) {
              const checked = taskM[1]!.toLowerCase() === "x";
              return (
                <li key={idx} className={`md-task-li ${checked ? "is-checked" : ""}`}>
                  <span className="md-task-box" aria-hidden="true">
                    {checked ? (
                      <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M20 6 9 17l-5-5" />
                      </svg>
                    ) : null}
                  </span>
                  <span>{renderInlineRichMarkdown(taskM[2]!)}</span>
                </li>
              );
            }
            return <li key={idx}>{renderInlineRichMarkdown(item)}</li>;
          })}
        </ul>,
      );
      continue;
    }

    // Ordered Lists
    if (/^\d+\.\s+/.test(trimmed)) {
      const listItems: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i]!.trim())) {
        listItems.push(lines[i]!.trim().replace(/^\d+\.\s+/, ""));
        i += 1;
      }
      elements.push(
        <ol key={`ol-${i}`} className="md-rich-ol">
          {listItems.map((item, idx) => (
            <li key={idx}>{renderInlineRichMarkdown(item)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    // Horizontal Rule
    if (/^(---|\*\*\*|___)$/.test(trimmed)) {
      elements.push(<hr key={`hr-${i}`} className="md-rich-hr" />);
      i += 1;
      continue;
    }

    // Image line ![alt](url)
    const imgMatch = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(trimmed);
    if (imgMatch && /^https?:/i.test(imgMatch[2] ?? "")) {
      elements.push(
        <figure key={`img-${i}`} className="md-rich-figure">
          <img src={imgMatch[2]} alt={imgMatch[1]} className="md-rich-img" />
          {imgMatch[1] && <figcaption>{imgMatch[1]}</figcaption>}
        </figure>,
      );
      i += 1;
      continue;
    }

    if (trimmed) {
      elements.push(
        <p key={`p-${i}`} className="md-rich-p">
          {renderInlineRichMarkdown(line)}
        </p>,
      );
    }
    i += 1;
  }

  return <div className={`md-rich-root ${className}`}>{elements}</div>;
};
