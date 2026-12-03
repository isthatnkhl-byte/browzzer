# Browzzer

A Chromium-based desktop browser built on Electron (`WebContentsView`), React, TypeScript, and Three.js with isolated workspaces, built-in ad & tracker shielding, Chrome extension popups, standalone web app installation, and a 3D WebGL interactive homescreen.

## Features

- **Interactive 3D Cyber-Green Homescreen**: Three.js depth-layered `browzzer` particle wordmark (`THREE.ShaderMaterial` + `AdditiveBlending`) with continuous internal motion and smooth cursor dispersion, paired with a neon-halo omnibox, workspace favorites, and recent visits.
- **Isolated Workspaces & Tab Management**: Per-workspace cookies/storage partitions (`persist:workspace-*`), persistent collapsible tab groups, saved sessions, tab hover previews, automatic domain grouping & deduplication, and `Ctrl+K` Command Palette.
- **Browzzer Shield & Per-Workspace Network**: Built-in `@ghostery/adblocker` engine, per-workspace HTTP/SOCKS5 proxy rules, selectable DNS-over-HTTPS presets (System / Cloudflare / Quad9 / NextDNS / Custom), and a live blocked-request inspector with one-click allowlisting.
- **Chrome Extensions & Web Apps**: Unpacked, `.crx`, and Web Store extension loading with toolbar-pinned badges and native extension popups, plus standalone chromeless PWA installation (`browzzer://apps`).
- **Media, Downloads & Privacy Tools**: Floating Picture-in-Picture & Tab Media Hub, Windows SMTC controls, pause/resume download manager, internal password manager (`browzzer://passwords`), site permissions popover, and visual history timeline (`browzzer://history`).

## Quick Start

### Prerequisites

- Node.js 20+ and npm
- Windows 10/11 (x64) for `npm run package:exe` (macOS/Linux can run `npm start` for Electron desktop development)

### Install & Run

```bash
git clone https://github.com/isthatnkhl-byte/browzzer.git
cd browzzer
npm install
npm start
```

### Build Windows Standalone Executable & One-Click Setup Installer

```bash
# Build portable app folder (release/Browzzer-win32-x64/Browzzer.exe)
npm run package:exe

# Build redistributable archive + tiny GUI web installer (release/BrowzzerSetup.exe + release/Browzzer-win32-x64.zip)
npm run package:installer
```

End users can download **`BrowzzerSetup.exe`** directly from [GitHub Releases](https://github.com/isthatnkhl-byte/browzzer/releases) to choose an installation folder, configure shortcuts & default browser link/file permissions, view live installation logs, and launch Browzzer automatically. All browser profile data, history, bookmarks, and settings remain stored strictly locally in your OS Electron `userData` directory.

## Scripts

- `npm run dev` — Start Vite renderer dev server
- `npm run build` — Build renderer (`dist/`) and Electron main/preload (`dist-electron/`)
- `npm run typecheck` — Run TypeScript typechecking for both renderer and main configs
- `npm test` — Run Vitest unit & integration test suite
- `npm run package:exe` — Build production bundles, generate `assets/browzzer.ico`, and package Windows executable
