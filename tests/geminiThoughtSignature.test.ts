import { describe, expect, it } from "vitest";
import {
  buildGeminiContents,
  parseGeminiCandidateParts,
  type GeminiCandidatePart,
} from "../electron/main/agent/aiLoop";
import { sanitizeGeminiParametersSchema } from "../electron/main/agent/models";
import { AGENT_TOOL_DEFINITIONS, EXTERNAL_MCP_TOOL_DEFINITIONS } from "../electron/main/agent/toolExecutor";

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

  it("keeps all tool schemas compliant with Gemini TYPE_STRING enum rules and typed array items", () => {
    const assertGeminiCompliant = (node: unknown, path = "root") => {
      if (Array.isArray(node)) {
        node.forEach((item, idx) => assertGeminiCompliant(item, `${path}[${idx}]`));
        return;
      }
      if (!node || typeof node !== "object") return;
      const obj = node as Record<string, unknown>;
      if (obj.type === "array") {
        expect(obj.items, `Missing array items at ${path}`).toBeTruthy();
        expect(typeof obj.items, `Invalid array items at ${path}`).toBe("object");
        const itemsObj = obj.items as Record<string, unknown>;
        expect(
          Boolean(itemsObj.type || itemsObj.anyOf || itemsObj.oneOf),
          `Array items missing type at ${path}`,
        ).toBe(true);
      }
      if (Array.isArray(obj.enum)) {
        for (const item of obj.enum) {
          expect(typeof item, `Non-string enum value at ${path}`).toBe("string");
        }
      }
      for (const [k, v] of Object.entries(obj)) {
        if (k === "properties" && v && typeof v === "object" && !Array.isArray(v)) {
          for (const [propKey, propVal] of Object.entries(v as Record<string, unknown>)) {
            assertGeminiCompliant(propVal, `${path}.properties.${propKey}`);
          }
        } else {
          assertGeminiCompliant(v, `${path}.${k}`);
        }
      }
    };

    for (const def of [...AGENT_TOOL_DEFINITIONS, ...EXTERNAL_MCP_TOOL_DEFINITIONS]) {
      assertGeminiCompliant(def.parameters, def.name);
      assertGeminiCompliant(sanitizeGeminiParametersSchema(def.parameters), `${def.name}(sanitized)`);
    }

    const sanitized = sanitizeGeminiParametersSchema({
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      additionalProperties: false,
      properties: {
        tags: { type: "array" },
        matrix: { type: "array", items: { type: "array" } },
        nullableStr: { type: ["string", "null"] },
        sections: {
          type: "array",
          items: {
            type: "object",
            properties: {
              level: { type: "integer", enum: [1, 2, 3] },
              mode: { type: "string", enum: ["fast", "full"] },
            },
          },
        },
      },
    });
    assertGeminiCompliant(sanitized, "nested");
    expect(sanitized.$schema).toBeUndefined();
    expect(sanitized.additionalProperties).toBeUndefined();
  });
});
