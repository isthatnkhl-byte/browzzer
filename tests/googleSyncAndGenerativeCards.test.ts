import { describe, expect, it } from "vitest";
import { validateSendMessagePresentation } from "../electron/main/agent/toolExecutor";
import {
  buildClipboardHandoffForGoogle,
  buildMultipartDrivePayload,
  uploadToGoogleDriveWorkspace,
} from "../electron/main/documents/googleWorkspaceSync";
import {
  generateDocxFromBlocks,
  parseDocxBuffer,
} from "../electron/main/documents/officeFormats";
import {
  presentationToMarkdown,
  presentationToSheetRows,
  type GenerativePresentation,
} from "../shared/presentation";
import { evaluateSheetCells } from "../shared/sheetFormulas";

describe("Google Workspace Sync, Live Sheet Formulas & Generative UI Presentation Cards", () => {
  it("evaluates spreadsheet cell references, ranges, SUM/AVERAGE/IF, and detects circular refs safely", () => {
    const rawRows = [
      ["Item", "Price", "Qty", "Total"],
      ["API Plan", "20", "3", "=B2*C2"],
      ["Storage", "10", "5", "=B3*C3"],
      ["Grand Total", "", "", "=SUM(D2:D3)"],
      ["Avg", "", "", "=AVERAGE(D2:D3)"],
      ["Status", "", "", '=IF(D4>100,"High","Low")'],
      ["Cycle", "", "", "=D7+1"],
    ];
    const evaluated = evaluateSheetCells(rawRows);
    expect(evaluated[1]![3]).toBe("60");
    expect(evaluated[2]![3]).toBe("50");
    expect(evaluated[3]![3]).toBe("110");
    expect(evaluated[4]![3]).toBe("55");
    expect(evaluated[5]![3]).toBe("High");
    expect(evaluated[6]![3]).toBe("#CYCLE!");
  });

  it("round-trips inline DOCX block edits cleanly via generateDocxFromBlocks", () => {
    const buf = generateDocxFromBlocks({
      blocks: [
        { kind: "h1", text: "Updated Project Spec" },
        { kind: "p", text: "Edited offline in Browzzer Reader." },
        { kind: "li", text: "Inline editing works cleanly" },
        { kind: "table", rows: [["ColA", "ColB"], ["1", "2"]] },
      ],
    });
    const parsed = parseDocxBuffer(buf);
    expect(parsed.blocks.some((b) => b.kind === "h1" && b.text === "Updated Project Spec")).toBe(true);
    expect(parsed.blocks.some((b) => b.kind === "table" && b.rows?.[1]?.[1] === "2")).toBe(true);
  });

  it("builds Google Drive multipart uploads (Drive OAuth mode) and clipboard/new-sheet handoffs", async () => {
    const multipart = buildMultipartDrivePayload({
      name: "Q4 Metrics",
      target: "sheets",
      sourceMimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      bytes: Buffer.from("PK\x03\x04"),
    });
    const bodyText = multipart.body.toString("utf8");
    expect(bodyText).toContain("application/vnd.google-apps.spreadsheet");
    expect(bodyText).toContain("Q4 Metrics");

    const uploadRes = await uploadToGoogleDriveWorkspace({
      oauthToken: "tok_123",
      target: "sheets",
      name: "Q4 Metrics",
      sourceMimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      bytes: Buffer.from("PK"),
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            id: "sheet_abc",
            name: "Q4 Metrics",
            webViewLink: "https://docs.google.com/spreadsheets/d/sheet_abc/edit",
          }),
          { status: 200 },
        )) as unknown as typeof fetch,
    });
    expect(uploadRes.mode).toBe("drive_api");
    expect(uploadRes.launchUrl).toBe("https://docs.google.com/spreadsheets/d/sheet_abc/edit");

    const handoff = buildClipboardHandoffForGoogle({
      target: "sheets",
      fileName: "budget.xlsx",
      sheets: [{ name: "Sheet1", rows: [["A", "B"], ["1", "2"]] }],
    });
    expect(handoff.mode).toBe("clipboard_handoff");
    expect(handoff.launchUrl).toBe("https://sheets.new");
    expect(handoff.clipboardText).toBe("A\tB\n1\t2");
  });

  it("validates chart & comparison presentations and converts cards cleanly to .md and .xlsx rows", () => {
    const chartCard: GenerativePresentation = {
      version: 1,
      type: "chart",
      title: "Monthly Revenue",
      chartKind: "bar",
      xLabels: ["Jan", "Feb", "Mar"],
      series: [{ name: "MRR", values: [1200, 1550, 2100] }],
      unit: "USD",
    };
    expect(validateSendMessagePresentation(chartCard)).toEqual([]);
    expect(
      validateSendMessagePresentation({ version: 1, type: "chart", title: "Bad", xLabels: [] }),
    ).toEqual(["/presentation/series: xLabels and series arrays required"]);

    const md = presentationToMarkdown(chartCard);
    expect(md).toContain("| Category | MRR |");
    expect(md).toContain("| Mar | 2100 |");

    const sheet = presentationToSheetRows(chartCard);
    expect(sheet.rows).toEqual([
      ["Category", "MRR"],
      ["Jan", 1200],
      ["Feb", 1550],
      ["Mar", 2100],
    ]);
  });
});
