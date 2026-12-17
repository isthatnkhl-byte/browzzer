import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { BrowserControlMcpServer } from "../electron/main/mcp/browserControlServer";
import type { TabPoolManager } from "../electron/main/browser/tabManager";
import type { ToolExecutorPort } from "../electron/main/ports/agent";
import type { McpIntegrationPort } from "../electron/main/ports/integrations";

const runningServers: BrowserControlMcpServer[] = [];

afterEach(async () => {
  await Promise.all(runningServers.splice(0).map((server) => server.stop()));
});

describe("Browzzer inbound MCP server", () => {
  it("supports independent Streamable HTTP client sessions and rejects browser origins", async () => {
    const server = new BrowserControlMcpServer({
      port: 0,
      tabPool: {
        listTabs: () => [],
        getActiveTabId: () => null,
      } as unknown as TabPoolManager,
      toolExecutor: { execute: async () => ({ output: "ok" }) } as unknown as ToolExecutorPort,
      getActiveWorkspaceId: () => "ws-default",
      getWorkspaces: () => [{ id: "ws-default", name: "Default" } as never],
    });
    runningServers.push(server);
    const status = await server.start({ allowActions: false });
    expect(status.enabled).toBe(true);
    expect(status.localEndpoint).toBe(status.endpoint);

    const url = new URL(status.localEndpoint!);
    const noToken = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(noToken.status).toBe(401);

    const browserOrigin = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${status.token}`,
        Origin: "http://127.0.0.1:5173",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(browserOrigin.status).toBe(403);

    const makeClient = async () => {
      const client = new Client({ name: "test-agent", version: "1.0.0" });
      const transport = new StreamableHTTPClientTransport(url, {
        requestInit: { headers: { Authorization: `Bearer ${status.token}` } },
      });
      await client.connect(transport);
      return client;
    };
    const [first, second] = await Promise.all([makeClient(), makeClient()]);
    try {
      const [firstTools, secondTools] = await Promise.all([first.listTools(), second.listTools()]);
      expect(firstTools.tools.some((tool) => tool.name === "browser_tabs")).toBe(true);
      expect(secondTools.tools.some((tool) => tool.name === "browser_read")).toBe(true);
      const tabs = await first.callTool({ name: "browser_tabs", arguments: {} });
      expect(JSON.stringify(tabs)).toContain("0 web tab(s)");
      await first.close();
      const secondStillWorks = await second.callTool({ name: "browser_tabs", arguments: {} });
      expect(JSON.stringify(secondStillWorks)).toContain("0 web tab(s)");
    } finally {
      await Promise.all([first.close().catch(() => {}), second.close().catch(() => {})]);
    }
  }, 15_000);

  it("exposes drive action tools and gates mutating external_mcp_call via confirmExternalTool", async () => {
    const executedCalls: Array<{ name: string; input: Record<string, unknown> }> = [];
    const externalServerId = "11111111-1111-4111-8111-111111111111";
    const remoteCalls: Array<{ serverId: string; toolName: string; args: Record<string, unknown> }> = [];
    let allowWrite = false;

    const integrations: McpIntegrationPort = {
      listConnectedServers: async () => [{ slug: externalServerId, name: "GitHub", status: "connected" }],
      listConnections: async () => [
        {
          id: externalServerId,
          name: "GitHub",
          endpoint: "https://mcp.example.test/mcp",
          authType: "oauth",
          status: "connected",
          toolCount: 2,
        },
      ],
      listTools: async () => [
        { name: "list_issues", description: "Read issues", inputSchema: {}, readOnly: true },
        { name: "create_issue", description: "Write issue", inputSchema: {}, readOnly: false },
      ],
      refreshTools: async () => [
        { name: "list_issues", description: "Read issues", inputSchema: {}, readOnly: true },
        { name: "create_issue", description: "Write issue", inputSchema: {}, readOnly: false },
      ],
      callTool: async (serverId, toolName, args) => {
        remoteCalls.push({ serverId, toolName, args });
        return { ok: true, toolName };
      },
      close: async () => {},
    };

    const server = new BrowserControlMcpServer({
      port: 0,
      tabPool: {
        listTabs: () => [],
        getActiveTabId: () => null,
      } as unknown as TabPoolManager,
      toolExecutor: {
        execute: async (opts: { name: string; input: Record<string, unknown> }) => {
          executedCalls.push({ name: opts.name, input: opts.input });
          return { output: `ran:${opts.name}` };
        },
      } as unknown as ToolExecutorPort,
      integrations,
      getActiveWorkspaceId: () => "ws-default",
      getWorkspaces: () => [{ id: "ws-default", name: "Default" } as never],
      confirmExternalTool: async () => allowWrite,
    });
    runningServers.push(server);
    const status = await server.start({ allowActions: true, allowExternalActions: true });

    const client = new Client({ name: "action-client", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(status.localEndpoint!), {
        requestInit: { headers: { Authorization: `Bearer ${status.token}` } },
      }),
    );
    try {
      const toolList = await client.listTools();
      const names = toolList.tools.map((t) => t.name);
      expect(names).toEqual(
        expect.arrayContaining([
          "browser_open",
          "browser_drag",
          "browser_accept_dialog",
          "browser_dismiss_dialog",
          "browser_download",
          "external_mcp_servers",
          "external_mcp_tools",
          "external_mcp_call",
        ]),
      );

      const opened = await client.callTool({
        name: "browser_open",
        arguments: { url: "https://example.com" },
      });
      expect(JSON.stringify(opened)).toContain("ran:tab_open");
      expect(executedCalls.some((c) => c.name === "tab_open")).toBe(true);

      // Read-only external call bypasses confirmation prompt cleanly
      const readRes = await client.callTool({
        name: "external_mcp_call",
        arguments: { serverId: externalServerId, toolName: "list_issues", arguments: {} },
      });
      expect(JSON.stringify(readRes)).toContain("list_issues");

      // Write external call is blocked when confirmExternalTool rejects
      const deniedRes = await client.callTool({
        name: "external_mcp_call",
        arguments: { serverId: externalServerId, toolName: "create_issue", arguments: { title: "Bug" } },
      });
      expect(deniedRes.isError).toBe(true);
      expect(JSON.stringify(deniedRes)).toContain("declined");
      expect(remoteCalls).toHaveLength(1);

      // Approved external write succeeds cleanly
      allowWrite = true;
      const allowedRes = await client.callTool({
        name: "external_mcp_call",
        arguments: { serverId: externalServerId, toolName: "create_issue", arguments: { title: "Bug" } },
      });
      expect(allowedRes.isError).not.toBe(true);
      expect(remoteCalls).toHaveLength(2);
    } finally {
      await client.close().catch(() => {});
    }
  }, 15_000);
});

