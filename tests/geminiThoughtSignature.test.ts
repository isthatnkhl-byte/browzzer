import { describe, expect, it } from "vitest";
import {
  buildGeminiContents,
  parseGeminiCandidateParts,
  type GeminiCandidatePart,
} from "../electron/main/agent/aiLoop";

describe("Gemini Thought Signature Round-Trip", () => {
  it("preserves thoughtSignature and thought parts verbatim across multi-turn tool calls", () => {
    const rawParts: GeminiCandidatePart[] = [
      { text: "Internal reasoning...", thought: true, thoughtSignature: "sig_thought_abc" },
      {
        functionCall: { name: "tab_read", args: {} },
        thoughtSignature: "sig_fc_12345",
      },
      {
        functionCall: { name: "tab_click", args: { elementId: 7 } },
      },
    ];

    const parsed = parseGeminiCandidateParts(rawParts);
    // Internal thought text must not be shown to the user chat bubble
    expect(parsed.text).toBe("");
    expect(parsed.toolCalls).toHaveLength(2);
    expect(parsed.toolCalls[0].name).toBe("tab_read");
    expect(parsed.toolCalls[0].thoughtSignature).toBe("sig_fc_12345");
    expect(parsed.rawGeminiParts).toEqual(rawParts);

    const contents = buildGeminiContents([
      { role: "user", text: "summarize this page and open the top searched website" },
      {
        role: "assistant",
        text: parsed.text,
        toolCalls: parsed.toolCalls,
        rawGeminiParts: parsed.rawGeminiParts,
      },
      {
        role: "user",
        text: "Tool execution results attached.",
        toolResults: [
          { id: parsed.toolCalls[0].id, name: "tab_read", output: "{\"title\":\"Example\"}" },
          { id: parsed.toolCalls[1].id, name: "tab_click", output: "{\"ok\":true}" },
        ],
      },
    ]);

    expect(contents).toHaveLength(3);
    expect(contents[1].role).toBe("model");
    expect(contents[1].parts).toEqual(rawParts);
    expect((contents[1].parts[1] as GeminiCandidatePart).thoughtSignature).toBe("sig_fc_12345");
    expect(contents[2].role).toBe("user");
    expect(contents[2].parts).toHaveLength(2);
  });

  it("falls back cleanly to thoughtSignature on synthesized toolCalls when rawGeminiParts is absent", () => {
    const contents = buildGeminiContents([
      {
        role: "assistant",
        text: "",
        toolCalls: [
          {
            id: "tc-1",
            name: "tab_read",
            input: {},
            thoughtSignature: "sig_fallback_xyz",
          },
        ],
      },
    ]);
    expect(contents[0].parts).toEqual([
      {
        functionCall: { name: "tab_read", args: {} },
        thoughtSignature: "sig_fallback_xyz",
      },
    ]);
  });
});
