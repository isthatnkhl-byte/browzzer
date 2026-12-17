<div align="center">

# Browzzer

### Autonomous AI Desktop Browser Built on Electron, Chromium `WebContentsView`, CDP AgentDOM, WebMCP & Local-First Security

[![Version](https://img.shields.io/badge/release-v1.5.1-8b5cf6?style=for-the-badge)](https://github.com/isthatnkhl-byte/browzzer/releases)
[![Electron](https://img.shields.io/badge/Electron-45-47848F?style=for-the-badge&logo=electron&logoColor=white)](https://www.electronjs.org/)
[![React](https://img.shields.io/badge/React-19-61DAFB?style=for-the-badge&logo=react&logoColor=black)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![WebMCP](https://img.shields.io/badge/WebMCP-W3C%20Bridge-10b981?style=for-the-badge)](#webmcp-and-model-context-protocol-mcp)
[![Tests](https://img.shields.io/badge/Vitest-58%20Suites%20%7C%20297%20Tests-22c55e?style=for-the-badge)](#testing-and-verification)

[**Download Installer (`BrowzzerSetup.exe`)**](https://github.com/isthatnkhl-byte/browzzer/releases/latest) · [**MCP Server Guide**](docs/browser-mcp.md) · [**Quick Start**](#quick-start)

</div>

---

Browzzer combines a Chromium multi-workspace desktop browser (`WebContentsView`), a sandboxed multi-provider AI agent runtime, rigged **Three.js 3D companions**, native **W3C WebMCP** (`document.modelContext` + declarative `<form toolname>`), bidirectional **MCP integrations**, built-in **Document & Reader Studio**, **encrypted Vault**, and **fail-closed VPN / WARP / Tor privacy tunnels**. All profiles, credentials, history, and agent state remain strictly local in SQLite WAL storage and OS-backed encryption.

---

## Highlights in `v1.5.1`

- **Full W3C / Chrome WebMCP Support**: Automatic main-world `document.modelContext` / `navigator.modelContext` API injection (across main frames and nested iframes) plus declarative HTML `<form toolname>` parsing, `SubmitEvent.agentInvoked` / `respondWith()`, `tab_webmcp_list`, and `tab_webmcp_call`.
- **Fast Ordered UI Batching**: Same-tab multi-step UI tool arrays (`tab_click -> tab_type -> tab_select -> tab_click`) execute sequentially inside per-tab lanes without single-turn ping-pong, skipping intermediate screenshot stalls and tuning CDP click/cursor latency.
- **Preset Model Catalogs & Inline Effort Picker**: Direct model preset selection (`gemini-3.5-flash-lite`, `gemini-4-hydrogen`, Claude 4.5, GPT-5, OpenRouter, Groq, Ollama, and CLI bots) in Settings, Side Chat, and Chat Studio, plus a composer reasoning effort selector (`off` to `max`).
- **Companion Avatar & Composer Polish**: Portal-isolated 3D companion Character Profile modal with WebGL error boundaries, responsive composer controls, and live animated AI cursor overlays.
- **Hardened Gemini Schema & Thinking Config**: Zero-argument declaration cleanup, nested object schema sanitization, model-family `thinkingConfig` clamping, and automatic 400 fallback handling.

---

## Table of Contents

1. [Architecture Overview](#architecture-overview)
2. [AI Companion & Autonomous Runtime](#ai-companion--autonomous-runtime)
3. [WebMCP & Model Context Protocol (MCP)](#webmcp-and-model-context-protocol-mcp)
4. [Security, Trust Gate & Interactive Handoff](#security-trust-gate--interactive-handoff)
5. [Privacy Network, Adblocking & Vault](#privacy-network-adblocking--vault)
6. [Browsing Workspace, Document Studio & Readers](#browsing-workspace-document-studio--readers)
7. [Internal `browzzer://` Pages](#internal-browzzer-pages)
8. [Quick Start & Packaging](#quick-start--packaging)
9. [Testing & Verification](#testing--verification)

---

## Architecture Overview

```mermaid
flowchart TB
    subgraph UI["Renderer UI (React 19 + Three.js)"]
        Shell["App Shell & Tab Strip"]
        Chat["AiSidebar & Full Chat Studio (browzzer://chat)"]
        Comp["SharedCompanionRendererPool (WebGL)"]
        Studio["PDF Studio & Office File Reader"]
        Handoff["Live Canvas Handoff (BrowserHandoff)"]
    end

    subgraph IPC["IPC & State Layer"]
        Gate["IpcGatekeeper & DriveController"]
        Store["AppStore + SQLite WAL + FTS5 Search"]
        Vault["Encrypted VaultStore (AES-256-GCM + TOTP)"]
    end

    subgraph Runtime["Agent & Browser Runtime (Electron Main)"]
        Loop["AiAgentLoop (Per-Tab Lanes + Caching + Subagents)"]
        Models["Multi-Provider Router (Gemini / Anthropic / OpenAI / CLI Bots)"]
        Exec["ToolExecutor + TrustGate + StepAdmissions"]
        VM["isolated tab_run Node VM + DownloadQuarantine (MOTW)"]
        Dom["AgentDOM + CDP Session + LCS PageDiffer"]
        WebMCP["WebMCP Cross-Frame Bridge (document.modelContext)"]
        MCP["MCP Client Manager & Loopback Browser MCP Server"]
    end

    subgraph Net["Network & Privacy Plane"]
        SSRF["DNS-Time SSRF & Keep-Out Guard"]
        VPN["WireGuard / Cloudflare WARP / Tor + Fail-Closed KillSwitch"]
        Adblock["@ghostery/adblocker + Anti-Fingerprinting Shield"]
    end

    UI <--> IPC
    IPC <--> Runtime
    Exec --> Dom
    Exec --> WebMCP
    Exec --> VM
    Exec --> MCP
    Dom --> Net
    MCP --> Net
```

---

## AI Companion & Autonomous Runtime

### 1. Multi-Provider Engine & Local CLI Bots
| Mode | Supported Backends | Capabilities |
| :--- | :--- | :--- |
| **Cloud & Local APIs** | Google Gemini, Anthropic Messages, OpenAI Responses/Chat, OpenRouter, Groq, Ollama Local, OpenAI-Compatible | Native SSE streaming, thought/reasoning tokens, automatic fallback chains on rate limits/timeouts, Gemini `thoughtSignature` round-trip, portable cross-provider tool IDs |
| **Local CLI Agent Bots** | Antigravity CLI (`agy`), Claude Code CLI (`claude`), OpenAI Codex (`codex`), Google Gemini CLI (`gemini`), OpenCode CLI (`opencode`), Custom CLI | Non-interactive stdin/JSONL streaming bridged with Browzzer MCP browser control & external apps |
| **Reasoning Effort & Caching** | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` + fast background model | 3-layer prompt caching (`applyStableRequestCache`), session crash checkpointing, quantized image pruning, SQLite FTS5 conversation search |

### 2. Rigged 3D Companions (`Three.js` Shared Renderer Pool)
- **7 Selectable Companion Presets**: **Mira** (Adaptive pilot), **Orin** (Deep strategist), **Koda** (Web detective), **Rhea** (Page reader), **Byte** (Code & forms), **Vex** (Fast executor), and **Luma** (Workspace mate).
- **Task-Synced Rig Animations**: Automatically switches props and poses by active tool execution—magnifying glass sweep (`searching`), open book with turning pages (`reading`), mechanical keyboard typing (`typing`), chin ponder + idea sparkle (`thinking`), `greet`, `waiting`, and completion `celebrate`.
- **Smooth Performance**: Uses a single shared `WebGLRenderer` + 360px scissor FBO blit with `IntersectionObserver` pausing, 20fps idle throttling, and React Error Boundaries—never spawning extra WebGL contexts.
- **Synced AI Cursor Overlay**: Fluid viewport-animated cursor tinted to the active companion color, showing live micro-avatar activity directly on the page during `tab_click`, `tab_type`, and `tab_scroll`.

### 3. Speed, Subagents & Reusable Workflows
- **Ordered Per-Tab Execution Lanes**: Tool batches on the same tab run sequentially in exact emitted order while independent background lookups (`web_search`, `fetch_content`, distinct tabs, MCP tools) execute concurrently.
- **LCS Incremental Page Diffs (`tab_diff`)**: Computes prefix/suffix-trimmed bounded `Uint32Array` diffs with automatic size cutoffs, slashing token usage on multi-step DOM updates without ever emitting a diff larger than the full snapshot.
- **Sandboxed `tab_run` VM & Reusable Scripts**: Executes up to 20 multi-step actions inside an eval/Wasm/network-locked Node VM (`codeGeneration: { strings: false, wasm: false }`) and saves recurring sequences via `save_workflow_script` / `run_workflow_script`.
- **Parallel Isolated Subagents (`delegate_subagents`)**: Spawns up to 4 parallel subagent workers on dedicated background tabs with hierarchical UI trees, live screenshot previews, and consolidated reporting.
- **`/ Commands` & `@ Apps`**: Composer popups for custom `/commands` (saved prompt strategies) and `@app` references for connected external services, plus drag-and-drop ingestion of **files, images, folders, and ZIP archives**.

---

## WebMCP and Model Context Protocol (MCP)

### Native W3C / Chrome WebMCP Runtime ([`webMcp.ts`](electron/main/browser/webMcp.ts))
Browzzer injects a lightweight, zero-privilege main-world WebMCP bridge into web tabs and nested iframes (`tabPreload.ts` + `webMcpFramePreload.ts`):
- **Imperative Tool API**: Full support for `document.modelContext` (current spec) and `navigator.modelContext` (legacy compatibility): `registerTool(def, { signal })` with `AbortSignal` cleanup, `unregisterTool()`, `provideContext()`, `clearContext()`, `EventTarget` lifecycle events (`toolactivated`, `toolcancel`), and `ModelContextClient.requestUserInteraction()`.
- **Declarative HTML Forms**: Parses `<form toolname tooldescription toolautosubmit>` and controls (`toolparamdescription`, `min`/`max`, `required`, checkboxes, radios, `<select>` options) into JSON Schema automatically. Dispatches `SubmitEvent` with `agentInvoked = true` and `respondWith(promise)`.
- **Schema Validation & Auth Gating**: Validates inputs client-side before invoking page callbacks, surfaces available page tools automatically in `tab_read`, and enforces permission/Trust checks before mutating state.
- **Agent & MCP Tools**: Exposes `tab_webmcp_list` / `tab_webmcp_call` internally and `browser_webmcp_list` / `browser_webmcp_call` externally over MCP.

### Bidirectional MCP Integrations
| Direction | Features |
| :--- | :--- |
| **External Apps Hub (`browzzer://external-apps`)** | Connect remote **Streamable HTTP / SSE MCP servers** (with automatic OAuth / PKCE discovery + dynamic client registration) and **local Stdio MCP commands**, inspect tools/annotations, upload configs, and invoke `external_mcp_*` / `mcp__<server>__<tool>` cleanly under Trust approval. |
| **Built-in Browser Control Server** | Opt-in loopback-only (`127.0.0.1`) MCP server (`browzzer://settings`) protected by ephemeral in-memory bearer tokens, strict origin/host header checks, workspace isolation, read-only vs. drive modes, and safe URL/secret guards. See [docs/browser-mcp.md](docs/browser-mcp.md). |

---

## Security, Trust Gate & Interactive Handoff

| Layer | Protection Mechanism |
| :--- | :--- |
| **Permission Modes** | Instant shield picker in chat composer: **Ask Before Action**, **Ask Necessary** (Trust-assisted), or **Autopilot**, paired with a 5-minute long-task continue prompt to prevent runaway loops. |
| **Trust Gate & Anti-TOCTOU** | Evaluates mutating browser/MCP actions (`tab_click`, `tab_type` submits, `tab_evaluate` side-effect probes via CDP `throwOnSideEffect: true`, `tab_download`, `external_mcp_call`) with ancestor `<form>` target inspection and secret redaction. |
| **SSRF & Keep-Out Firewall** | `ssrfGuard.ts` validates resolved IPs before socket connection against localhost, RFC1918 LAN, link-local metadata (`169.254.169.254`), IPv6 ULA/NAT64/Teredo, and URL credentials. `keepOutStore.ts` enforces owner blocklists over navigation, screenshots, `web_search`, and `fetch_content`. |
| **Challenge Detection & Live Handoff** | Automatically detects CAPTCHAs (Cloudflare Turnstile, reCAPTCHA, hCaptcha), MFA/OTP prompts, and HTTP 403/429 lockouts, pausing automation cleanly (`DriveController`) and streaming a frame-acked interactive canvas (`BrowserHandoff.tsx`) for one-click takeover & ephemeral Vault login capture (10m RAM TTL). |
| **Quarantined Downloads (`DownloadQuarantine`)** | Deterministic wait + size cap (`<= 50 MiB`), SHA-256 verification, blob validation, and Windows Mark-of-the-Web (MOTW) zone identifier stamping. |

---

## Privacy Network, Adblocking & Vault

- **WireGuard, Cloudflare WARP & Tor Integration**: Dedicated encrypted keystore (`KeyStore`), X25519 WARP registration, SOCKS5 data-plane tunneling, Tor control port circuit rotation (`SIGNAL NEWNYM`), `.onion-location` header discovery, and a **fail-closed Kill Switch** preventing IP/DNS leaks while tunnels connect.
- **Anti-Fingerprinting & Ad/Tracker Blocking**: Per-session `@ghostery/adblocker` engine with live blocked-request inspector, HTTPS-Only enforcement, WebRTC leak policy controls, and synchronous preload fingerprint spoofing.
- **Encrypted Password Vault (`browzzer://passwords`)**: AES-256-GCM storage with password strength audits, health analyzer, built-in **2FA TOTP code generator**, encrypted vault export/restore, Chrome/Edge CSV & HTML bookmark importers, and multi-Google account Quick Continue popups.

---

## Browsing Workspace, Document Studio & Readers

- **Workspaces & Tabs**: Cookie/storage-isolated workspaces (`persist:workspace-*`), Incognito sessions, collapsible left or top tab strips, split panes (`Split` & grid groups), tab sleeping/hibernation, session collections, Shift+Click Link Peek, and `Ctrl+K` Command Palette.
- **AI Document & File Readers**:
  - Agents can create formatted **Markdown (`.md`)**, **CSV**, **JSON**, **Word (`.docx`)**, **PowerPoint (`.pptx`)**, and **Excel/Google Sheets workbooks (`.xlsx` with live formula evaluation)** that open directly in tailored previewers with inline `.md`/cell editing and Google Workspace sync.
  - **PDF Studio (`browzzer://tools`)**: Interactive PDF workspace powered by `pdfjs-dist` (bundled CMaps + standard fonts for CJK and complex PDFs) supporting merge, split, annotate, rotate, extract, and export.
- **Media Hub & Floating PiP (`browzzer://media`)**: Auto-PiP triggers, per-tab audio volume & mute controls, and Windows SMTC hardware media key integration.

---

## Internal `browzzer://` Pages

| URL | Description |
| :--- | :--- |
| `browzzer://newtab` | 3D WebGL particle wordmark homepage, neon omnibox, pinned workspace favorites, and recent history |
| `browzzer://chat` | Full-page AI Companion Chat Studio with session switcher, starters, file attachments, subagent trees & live tab previews |
| `browzzer://settings` | Unified settings hub (Appearance, Performance & Privacy, Network/VPN/Keep-Out, AI & Agents, Fallback Models) |
| `browzzer://profile` | Google Profile Manager for multi-account Quick Continue-With prompts & saved browser profiles |
| `browzzer://external-apps` | Curated MCP Marketplace, OAuth 1-click app connectors, JSON config import, and local Stdio MCP server setup |
| `browzzer://passwords` | Encrypted Password Vault, 2FA TOTP authenticator, security health check, and encrypted backup/restore |
| `browzzer://tools` & `browzzer://reader` | Interactive PDF Studio and Office/Markdown File Reader previewers |
| `browzzer://apps` & `browzzer://extensions` | Standalone PWA manager and Chromium `.crx` / unpacked / Web Store extension manager |
| `browzzer://history`, `browzzer://bookmarks`, `browzzer://downloads`, `browzzer://browsetime` | Searchable visual timeline, data usage tracker, bookmarks, download quarantine manager & screen-time analytics |

---

## Quick Start & Packaging

### Prerequisites
- **Node.js 20+** (22 LTS recommended) & **npm**
- **Windows 10/11 (x64)** for `.exe` / installer packaging (`npm start` works on macOS/Linux/Windows for local Electron development)

### Run From Source

```bash
git clone https://github.com/isthatnkhl-byte/browzzer.git
cd browzzer
npm install
npm start
```

### Build Production Bundles & Windows Installer

```bash
# Type-check renderer & main process
npm run typecheck

# Run full Vitest suite
npm test

# Package unpacked Windows app -> release/Browzzer-win32-x64/Browzzer.exe
npm run package:exe

# Build redistributable ZIP + GUI web installer -> release/BrowzzerSetup.exe & release/Browzzer-win32-x64.zip
npm run package:installer
```

End users can download **`BrowzzerSetup.exe`** directly from [**GitHub Releases**](https://github.com/isthatnkhl-byte/browzzer/releases/latest) or update directly inside Browzzer (**Settings → System → Check for Updates**). All local profiles, passwords, and browse data stay inside your OS Electron `userData` directory.

---

## Testing & Verification

- **Automated Test Suite**: **58 Vitest test files / 297 passing tests** covering SQLite WAL concurrency & FTS5, AES-256 Vault + TOTP, WireGuard/WARP/Tor Kill Switch & SOCKS5 leak audits, CDP AgentDOM `@eN` refs, LCS `tab_diff`, isolated `tab_run` VM sandbox, MOTW download quarantine, DNS-rebinding SSRF & Keep-Out firewall, Trust verification, challenge handoff, MCP server/OAuth, WebMCP discovery & execution, and ordered UI batching.
- **Strict Repository Hygiene**: Zero user profiles, `.env` secrets, SQLite stores, or vaults are committed to git (enforced by [`.gitignore`](.gitignore)).

<div align="center">
<sub>Built with Electron, React, TypeScript, Three.js, PDF.js, SQLite WAL/FTS5, Ghostery Adblocker, and the MCP TypeScript SDK.</sub>
</div>
