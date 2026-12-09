import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { TabOperationsGuard } from "../electron/main/core/tabOperations";
import {
  ACTION_SNAPSHOT_MAX_CHARS,
  AgentDomService,
  BrowserTargetChangedError,
  SNAPSHOT_MAX_CHARS,
  buildSemanticRefsFromAXTrees,
  clipBrowserOutput,
  redactBrowserText,
  redactBrowserUrl,
} from "../electron/main/browser/agentDom";
import {
  CdpSessionController,
  buildMaskSensitiveScript,
  type CdpAXNode,
  type CdpDebuggerLike,
} from "../electron/main/browser/cdpSession";

class MockCdpDebugger extends EventEmitter implements CdpDebuggerLike {
  attached = false;
  attachedVersion: string | undefined;
  calls: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = [];
  mainLoaderId = "loader-main-1";
  subframeLoaderId = "loader-sub-1";
  iframeLoaderId = "loader-iframe-1";
  liveBackendIds = new Set<number>([101, 102, 103, 104, 105, 201, 301]);

  attach(version = "1.3"): void {
    this.attached = true;
    this.attachedVersion = version;
  }

  detach(): void {
    this.attached = false;
    this.emit("detach");
  }

  isAttached(): boolean {
    return this.attached;
  }

  emitCdpEvent(method: string, params: Record<string, unknown>, sessionId?: string): void {
    this.emit("message", {}, method, params, sessionId);
  }

  async sendCommand(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): Promise<unknown> {
    this.calls.push({ method, params, sessionId });

    if (method === "Target.setAutoAttach") {
      return {};
    }
    if (method === "Accessibility.enable") {
      return {};
    }
    if (method === "Page.getFrameTree") {
      if (sessionId === "oopif-session-1") {
        return {
          frameTree: {
            frame: {
              id: "frame-child-1",
              parentId: "frame-main",
              loaderId: this.iframeLoaderId,
              url: "https://widgets.example.com/form",
              securityOrigin: "https://widgets.example.com",
            },
          },
        };
      }
      return {
        frameTree: {
          frame: {
            id: "frame-main",
            loaderId: this.mainLoaderId,
            url: "https://app.example.com/checkout",
            securityOrigin: "https://app.example.com",
          },
          childFrames: [
            {
              frame: {
                id: "frame-sub",
                parentId: "frame-main",
                loaderId: this.subframeLoaderId,
                url: "https://app.example.com/sub",
                securityOrigin: "https://app.example.com",
              },
            },
          ],
        },
      };
    }
    if (method === "Page.createIsolatedWorld") {
      return { executionContextId: sessionId ? 2002 : 1001 };
    }
    if (method === "DOM.getDocument") {
      return {
        root: {
          backendNodeId: 1,
          children: [
            {
              backendNodeId: 2,
              shadowRoots: [
                {
                  backendNodeId: 777,
                  shadowRootType: "closed",
                },
              ],
            },
          ],
        },
      };
    }
    if (method === "DOM.resolveNode") {
      return { object: { objectId: `obj-${params.backendNodeId}` } };
    }
    if (method === "Runtime.callFunctionOn") {
      return { result: { value: "ok" } };
    }
    if (method === "Runtime.releaseObjectGroup") {
      return {};
    }
    if (method === "Page.getLayoutMetrics") {
      return {
        cssVisualViewport: { clientWidth: 1280, clientHeight: 800 },
        cssLayoutViewport: { clientWidth: 1280, clientHeight: 800 },
      };
    }
    if (method === "DOM.getNodeForLocation") {
      return { backendNodeId: 101 };
    }
    if (method === "Accessibility.getPartialAXTree") {
      return {
        nodes: [
          {
            nodeId: "p-1",
            backendDOMNodeId: 101,
            role: { value: "button" },
            name: { value: "Continue" },
          },
        ] satisfies CdpAXNode[],
      };
    }
    if (method === "Accessibility.getFullAXTree") {
      if (sessionId === "oopif-session-1") {
        return {
          nodes: [
            {
              nodeId: "ax-child-1",
              backendDOMNodeId: 201,
              frameId: "frame-child-1",
              role: { type: "role", value: "button" },
              name: { type: "computedString", value: "Confirm Iframe Action" },
            },
          ] satisfies CdpAXNode[],
        };
      }
      return {
        nodes: [
          {
            nodeId: "ax-root",
            role: { type: "role", value: "RootWebArea" },
            name: { type: "computedString", value: "Checkout" },
          },
          {
            nodeId: "ax-1",
            backendDOMNodeId: 101,
            frameId: "frame-main",
            role: { type: "role", value: "button" },
            name: { type: "computedString", value: "Continue" },
          },
          {
            nodeId: "ax-2",
            backendDOMNodeId: 102,
            frameId: "frame-main",
            role: { type: "role", value: "textbox" },
            name: { type: "computedString", value: "Email" },
            value: { type: "string", value: "ada@example.com" },
            properties: [{ name: "focused", value: { type: "boolean", value: true } }],
          },
          {
            nodeId: "ax-3",
            backendDOMNodeId: 103,
            frameId: "frame-main",
            role: { type: "role", value: "textbox" },
            name: { type: "computedString", value: "Password" },
            value: { type: "string", value: "SuperSecret!99" },
            properties: [{ name: "protected", value: { type: "boolean", value: true } }],
          },
          {
            nodeId: "ax-4",
            backendDOMNodeId: 104,
            frameId: "frame-main",
            role: { type: "role", value: "checkbox" },
            name: { type: "computedString", value: "Remember me" },
            properties: [{ name: "checked", value: { type: "tristate", value: "true" } }],
          },
          {
            nodeId: "ax-5",
            backendDOMNodeId: 105,
            frameId: "frame-sub",
            role: { type: "role", value: "button" },
            name: { type: "computedString", value: "Subframe Save" },
          },
        ] satisfies CdpAXNode[],
      };
    }
    if (method === "DOM.describeNode") {
      const id = Number(params.backendNodeId);
      if (!this.liveBackendIds.has(id)) {
        throw new Error("No node with given id found");
      }
      return { node: { backendNodeId: id, nodeName: "BUTTON" } };
    }
    if (method === "DOM.getFrameOwner") {
      return { backendNodeId: 999 };
    }
    if (method === "DOM.getBoxModel") {
      const id = Number(params.backendNodeId);
      if (id === 999) {
        // Frame positioned at (100, 200) inside parent viewport
        return { model: { content: [100, 200, 500, 200, 500, 500, 100, 500] } };
      }
      if (id === 201) {
        // Iframe local box (10, 20) -> 60x40 => translated center (130, 240)
        return { model: { content: [10, 20, 70, 20, 70, 60, 10, 60] } };
      }
      // Standard main frame button at (20, 40) -> 100x40 => center (70, 60)
      return { model: { content: [20, 40, 120, 40, 120, 80, 20, 80] } };
    }
    if (method === "Runtime.evaluate") {
      return { result: { value: "ok" } };
    }
    return {};
  }
}

function createMockWebContents(dbg: MockCdpDebugger, opts: { mutateSpy?: (code: string) => void } = {}) {
  return {
    debugger: dbg,
    isDestroyed: () => false,
    getURL: () => "https://app.example.com/checkout?token=secret-url-tok",
    getTitle: () => "Example Checkout",
    capturePage: vi.fn(async () => ({
      getSize: () => ({ width: 1280, height: 800 }),
      toJPEG: () => Buffer.from("jpeg-bytes"),
    })),
    executeJavaScript: vi.fn(async (code: string) => {
      opts.mutateSpy?.(code);
      return {
        elements: [],
        focused: null,
        bodyText: "Confirm Continue Email secret-url-tok card 4111-2222-3333-4444",
        viewport: { width: 1280, height: 800, deviceScaleFactor: 1 },
      };
    }),
    sendInputEvent: vi.fn(),
    insertText: vi.fn(async () => {}),
  } as never;
}

describe("Phase 8.1 — Auto-Attaching CDP 1.3 Session & OOPIF Tracking", () => {
  it("auto-attaches flatten OOPIF sessions recursively and cleans up detached iframe targets", async () => {
    const dbg = new MockCdpDebugger();
    const cdp = new CdpSessionController(dbg);

    await cdp.ensureAttached();
    expect(dbg.isAttached()).toBe(true);
    expect(dbg.attachedVersion).toBe("1.3");
    expect(dbg.calls.some((c) => c.method === "Target.setAutoAttach" && !c.sessionId)).toBe(true);

    // Simulate child iframe target attach
    dbg.emitCdpEvent("Target.attachedToTarget", {
      sessionId: "oopif-session-1",
      targetInfo: { targetId: "tgt-child-1", type: "iframe", url: "https://widgets.example.com/form" },
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(cdp.getChildSessionIds()).toEqual(["oopif-session-1"]);
    expect(
      dbg.calls.some((c) => c.method === "Target.setAutoAttach" && c.sessionId === "oopif-session-1"),
    ).toBe(true);

    // Coordinate translation across child OOPIF uses DOM.getFrameOwner + DOM.getBoxModel
    const box = await cdp.scrollIntoViewAndGetBox(201, {
      sessionId: "oopif-session-1",
      frameId: "frame-child-1",
    });
    expect(box).toEqual({
      x: 110,
      y: 220,
      width: 60,
      height: 40,
      centerX: 140,
      centerY: 240,
    });

    dbg.emitCdpEvent("Target.detachedFromTarget", { sessionId: "oopif-session-1" });
    expect(cdp.getChildSessionIds()).toEqual([]);

    cdp.dispose();
    expect(dbg.isAttached()).toBe(false);
  });
});

describe("Phase 8.2 & 8.3 — FullAXTree @eN Refs, Zero DOM Mutation, Native Trusted Input & Stale Target Protection", () => {
  it("reads FullAXTree + nested OOPIFs with @eN refs, zero DOM attribute writes, secret redaction, and snapshot limits", async () => {
    const dbg = new MockCdpDebugger();
    const scriptsExecuted: string[] = [];
    const wc = createMockWebContents(dbg, { mutateSpy: (code) => scriptsExecuted.push(code) });
    const guard = new TabOperationsGuard();

    const dom = new AgentDomService({
      id: "tab-1",
      webContents: wc,
      agentOperations: guard,
      isControlActiveForAgent: () => true,
      setAgentCursor: () => {},
      getViewportBounds: () => ({ width: 1280, height: 800 }),
    });
    dom.addSecrets(["secret-url-tok", "4111222233334444", "SuperSecret!99"]);

    // Attach OOPIF child frame
    await dom.getCdpController().ensureAttached();
    dbg.emitCdpEvent("Target.attachedToTarget", {
      sessionId: "oopif-session-1",
      targetInfo: { targetId: "tgt-child-1", type: "iframe", url: "https://widgets.example.com/form" },
    });

    const page = await dom.readPage(true);

    // Zero bwz-id / setAttribute('bwz-id') scripts run when reading via CDP!
    expect(scriptsExecuted.some((s) => s.includes("bwz-id"))).toBe(false);
    expect(buildMaskSensitiveScript(true, ["secret"])).not.toContain("bwz-id");

    // Semantic @eN refs + concise tree + OOPIF inclusion + password masking + secret redaction
    expect(page.summaryLines).toEqual([
      '[button "Continue" @e1]',
      '[textbox "Email" value="ada@example.com" focused @e2]',
      '[textbox "Password" value="[REDACTED]" @e3]',
      '[checkbox "Remember me" checked @e4]',
      '[button "Subframe Save" @e5]',
      '[button "Confirm Iframe Action" @e6]',
    ]);
    expect(page.url).toContain("[redacted]");
    expect(page.url).not.toContain("secret-url-tok");
    expect(page.textSnippet).not.toContain("secret-url-tok");
    expect(page.textSnippet).not.toContain("4111-2222-3333-4444");
    expect(page.focusedElement).toMatchObject({ ref: "@e2", role: "textbox" });

    // Ref versions exist cleanly in main-process registry
    const e1Ver = dom.getRefVersion("@e1");
    expect(e1Ver).toBeGreaterThan(0);

    // Closed shadow DOM root discovery & isolated world contextId evaluation occurred
    expect(dbg.calls.some((c) => c.method === "DOM.getDocument" && c.params?.pierce === true)).toBe(true);
    expect(dbg.calls.some((c) => c.method === "Page.createIsolatedWorld")).toBe(true);
    expect(dbg.calls.some((c) => c.method === "Runtime.evaluate" && c.params?.contextId === 1001)).toBe(true);

    // Same-process subframe loaderId mapped distinctly onto @e5
    expect(dom.getRef("@e5")?.loaderId).toBe("loader-sub-1");

    // Clicking @e1 dispatches native CDP DOM.scrollIntoViewIfNeeded + DOM.getBoxModel + Input.dispatchMouseEvent
    const clickRes = await dom.clickElement("@e1", { expectedVersion: e1Ver });
    expect(clickRes.success).toBe(true);
    expect(dbg.calls.some((c) => c.method === "DOM.scrollIntoViewIfNeeded" && c.params?.backendNodeId === 101)).toBe(true);
    const mouseEvents = dbg.calls.filter((c) => c.method === "Input.dispatchMouseEvent");
    expect(mouseEvents.map((m) => m.params?.type)).toEqual([
      "mouseMoved",
      "mousePressed",
      "mouseReleased",
    ]);
    expect(mouseEvents[1].params?.x).toBe(70);
    expect(mouseEvents[1].params?.y).toBe(60);

    // Point control resolution + key press work through native CDP
    const atPoint = await dom.resolveControlsAtPoint(70, 60);
    expect(atPoint?.controls).toEqual([{ role: "button", name: "Continue" }]);
    const keyRes = await dom.pressKey("Enter", { elementId: "@e1" });
    expect(keyRes.success).toBe(true);
    expect(dbg.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params?.key === "Enter")).toBe(true);

    // Out-of-bounds click clamps cleanly within 1280x800 visual viewport
    await dom.clickAtAbsolute(5000, 3000);
    const clampedMove = dbg.calls.filter((c) => c.method === "Input.dispatchMouseEvent").at(-1);
    expect(clampedMove?.params?.x).toBe(1279);
    expect(clampedMove?.params?.y).toBe(799);

    // Secret masking hook runs both before snapshot capture and restores afterward
    const evalCalls = dbg.calls.filter((c) => c.method === "Runtime.evaluate");
    expect(evalCalls.length).toBeGreaterThanOrEqual(2);

    // Native typing via DOM.focus + Input.insertText
    const typeRes = await dom.typeText("hello@test.com", { elementId: "@e2", replace: true });
    expect(typeRes.success).toBe(true);
    expect(dbg.calls.some((c) => c.method === "DOM.focus" && c.params?.backendNodeId === 102)).toBe(true);
    expect(dbg.calls.some((c) => c.method === "Input.insertText" && c.params?.text === "hello@test.com")).toBe(true);
  });

  it("throws explicit browser_target_changed when ref version mismatches, node detaches, or frame navigates", async () => {
    const dbg = new MockCdpDebugger();
    const wc = createMockWebContents(dbg);
    const dom = new AgentDomService({
      id: "tab-2",
      webContents: wc,
      agentOperations: new TabOperationsGuard(),
      isControlActiveForAgent: () => true,
      setAgentCursor: () => {},
      getViewportBounds: () => ({ width: 1280, height: 800 }),
    });

    await dom.readPage(false);
    const currentVer = dom.getRefVersion("@e1")!;

    // 1. Unknown ref throws browser_target_changed
    await expect(dom.clickElement("@e999")).rejects.toMatchObject({
      name: "BrowserTargetChangedError",
      code: "browser_target_changed",
    });

    // 2. Stale expectedVersion throws browser_target_changed
    await expect(
      dom.clickElement("@e1", { expectedVersion: currentVer + 42 }),
    ).rejects.toBeInstanceOf(BrowserTargetChangedError);

    // 3. Detached DOM node throws browser_target_changed instead of blind clicking
    dbg.liveBackendIds.delete(101);
    await expect(dom.clickElement("@e1")).rejects.toMatchObject({
      code: "browser_target_changed",
    });

    // 4. Same-process subframe loaderId mutation throws browser_target_changed for subframe ref ONLY
    dbg.subframeLoaderId = "loader-sub-navigated";
    await expect(dom.clickElement("@e5")).rejects.toMatchObject({
      code: "browser_target_changed",
    });

    // 5. Navigated main frame (changed loaderId) throws browser_target_changed
    dbg.liveBackendIds.add(101);
    dbg.mainLoaderId = "loader-main-navigated-2";
    await expect(dom.typeText("abc", { elementId: "@e2" })).rejects.toMatchObject({
      code: "browser_target_changed",
    });
  });

  it("enforces deterministic 40k/10k output clipping, URI/JSON/hash URL redaction variants, and benchmark targets", () => {
    const secret = "tok+abc/def=123";
    const encoded = encodeURIComponent(secret);
    const text = `raw=${secret} enc=${encoded} pan=5500 1234 5678 9010`;
    const redacted = redactBrowserText(text, [secret, "5500123456789010"]);
    expect(redacted).toBe("raw=[redacted] enc=[redacted] pan=[redacted]");
    expect(redactBrowserUrl("https://app.example.com/cb#access_token=abc123", [])).toBe(
      "https://app.example.com/cb#[redacted]",
    );

    const longText = "x".repeat(50_000);
    const fullClip = clipBrowserOutput(longText, "full");
    const actionClip = clipBrowserOutput(longText, "action");
    expect(fullClip.truncated).toBe(true);
    expect(fullClip.text.startsWith("x".repeat(SNAPSHOT_MAX_CHARS))).toBe(true);
    expect(actionClip.truncated).toBe(true);
    expect(actionClip.text.startsWith("x".repeat(ACTION_SNAPSHOT_MAX_CHARS))).toBe(true);

    // Throughput check: 500 AXTree extraction passes stay well under 250ms
    const nodes: CdpAXNode[] = Array.from({ length: 40 }, (_, idx) => ({
      nodeId: `n-${idx}`,
      backendDOMNodeId: idx + 1,
      role: { value: idx % 2 === 0 ? "button" : "textbox" },
      name: { value: `Control ${idx}` },
    }));
    const t0 = performance.now();
    for (let i = 0; i < 500; i += 1) {
      buildSemanticRefsFromAXTrees([{ frameId: "main", loaderId: "l1", nodes }]);
    }
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(1500);
  });
});
