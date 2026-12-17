# Browzzer Browser Control MCP Server

Browzzer can expose a small MCP server for an external MCP client to inspect or drive regular web tabs.

## Start and connect

1. Open **Settings > AI Engine**.
2. In **External MCP Browser Control**, leave the browser-driving checkbox off for read-only access, or turn it on to expose the action tools.
3. Select **Start MCP server** and copy the endpoint and bearer token into a trusted MCP client.
4. Select **Stop server** to revoke the token and release tabs that this MCP connection controlled.

The endpoint is created on an unused port and binds only to `127.0.0.1`. Its token is generated at startup, kept in process memory, and discarded when stopped or when Browzzer closes. Requests must use an `Authorization: Bearer <token>` header. Browser-origin requests, non-loopback connections, unexpected host names, non-MCP paths, and oversized request bodies are rejected.

The server is scoped to the non-Incognito workspace that was active at startup. It exposes no other workspace, Incognito tabs, or Browzzer internal pages. Calls stop working if the active workspace changes; stop and restart the server after switching workspaces.

## Tools

Read-only mode exposes `browser_tabs`, `browser_read`, `browser_read_markdown`, `browser_find`, and `browser_wait`. `browser_read` can return an optional viewport screenshot.

Drive mode adds `browser_open`, `browser_navigate`, `browser_focus`, `browser_close`, `browser_click`, `browser_type`, `browser_select`, `browser_check`, `browser_hover`, `browser_scroll`, and `browser_press_key`. These call Browzzer's existing guarded browser actions, including safe URL validation, sensitive-input protections, tab ownership checks, and action pacing. The MCP server does not expose raw Chromium DevTools, arbitrary operating-system commands, or arbitrary page JavaScript.

Enabling Drive mode allows the connected client to interact with websites. For example, clicks and key presses can submit forms or trigger purchases. Use a trusted MCP client and stop the server when finished. Page content returned by tools is untrusted input and may be sent to the external chat provider by that client.

## Local and remote clients

Local desktop MCP clients can connect directly to the displayed loopback endpoint and must send the token as `Authorization: Bearer <token>`. A chat service running on another computer cannot reach `127.0.0.1` on this computer. This listener also rejects forwarded public `Host` and browser `Origin` headers, so it is not directly usable through a generic tunnel. Remote use needs a separately configured HTTPS MCP gateway that terminates authentication and applies its own origin/host checks before proxying locally. The built-in server does not implement OAuth discovery or public internet exposure.

The endpoint and token are not written to Browzzer settings or logs. Restarting the MCP server rotates the token and may assign a different port.
