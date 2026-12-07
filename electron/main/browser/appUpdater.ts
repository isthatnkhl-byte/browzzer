import { spawn } from "node:child_process";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import type { UpdateState } from "../../../shared/types";

export const UPDATE_REPO_OWNER = "isthatnkhl-byte";
export const UPDATE_REPO_NAME = "browzzer";
export const LATEST_RELEASE_API_URL = `https://api.github.com/repos/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/releases/latest`;
export const LATEST_RELEASE_PAGE_URL = `https://github.com/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/releases/latest`;

export interface GitHubReleaseAsset {
  name?: string;
  browser_download_url?: string;
  size?: number;
}

export interface GitHubReleasePayload {
  tag_name?: string;
  name?: string;
  body?: string;
  html_url?: string;
  published_at?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: GitHubReleaseAsset[];
}

export function parseSemverTuple(raw: string): [number, number, number] {
  const cleaned = String(raw || "")
    .trim()
    .replace(/^v/i, "")
    .split(/[-+]/)[0];
  const parts = cleaned.split(".");
  const major = Number.parseInt(parts[0] || "0", 10);
  const minor = Number.parseInt(parts[1] || "0", 10);
  const patch = Number.parseInt(parts[2] || "0", 10);
  return [
    Number.isFinite(major) && major >= 0 ? major : 0,
    Number.isFinite(minor) && minor >= 0 ? minor : 0,
    Number.isFinite(patch) && patch >= 0 ? patch : 0,
  ];
}

export function normalizeVersionLabel(raw: string): string {
  const [maj, min, pat] = parseSemverTuple(raw);
  return `${maj}.${min}.${pat}`;
}

export function isNewerSemver(candidate: string, current: string): boolean {
  const [cMaj, cMin, cPat] = parseSemverTuple(candidate);
  const [curMaj, curMin, curPat] = parseSemverTuple(current);
  if (cMaj !== curMaj) return cMaj > curMaj;
  if (cMin !== curMin) return cMin > curMin;
  return cPat > curPat;
}

export function selectReleaseAsset(
  assets?: GitHubReleaseAsset[],
): { name: string; url: string; size?: number } | null {
  if (!Array.isArray(assets) || assets.length === 0) return null;
  const preferredZip = assets.find(
    (a) =>
      typeof a.name === "string" &&
      a.name.toLowerCase() === "browzzer-win32-x64.zip" &&
      typeof a.browser_download_url === "string" &&
      a.browser_download_url.startsWith("https://"),
  );
  if (preferredZip) {
    return {
      name: preferredZip.name!,
      url: preferredZip.browser_download_url!,
      size: typeof preferredZip.size === "number" ? preferredZip.size : undefined,
    };
  }
  const anyZip = assets.find(
    (a) =>
      typeof a.name === "string" &&
      a.name.toLowerCase().endsWith(".zip") &&
      typeof a.browser_download_url === "string" &&
      a.browser_download_url.startsWith("https://"),
  );
  if (anyZip) {
    return {
      name: anyZip.name!,
      url: anyZip.browser_download_url!,
      size: typeof anyZip.size === "number" ? anyZip.size : undefined,
    };
  }
  const setupExe = assets.find(
    (a) =>
      typeof a.name === "string" &&
      a.name.toLowerCase().endsWith(".exe") &&
      typeof a.browser_download_url === "string" &&
      a.browser_download_url.startsWith("https://"),
  );
  if (setupExe) {
    return {
      name: setupExe.name!,
      url: setupExe.browser_download_url!,
      size: typeof setupExe.size === "number" ? setupExe.size : undefined,
    };
  }
  return null;
}

export function selectReleaseSetupAsset(
  assets?: GitHubReleaseAsset[],
): { name: string; url: string; size?: number } | null {
  if (!Array.isArray(assets) || assets.length === 0) return null;
  const setupExe = assets.find(
    (a) =>
      typeof a.name === "string" &&
      a.name.toLowerCase().endsWith(".exe") &&
      typeof a.browser_download_url === "string" &&
      a.browser_download_url.startsWith("https://"),
  );
  if (!setupExe) return null;
  return {
    name: setupExe.name!,
    url: setupExe.browser_download_url!,
    size: typeof setupExe.size === "number" ? setupExe.size : undefined,
  };
}

export function resolveExtractedAppRoot(extractDir: string): string | null {
  if (!fs.existsSync(extractDir)) return null;
  if (fs.existsSync(path.join(extractDir, "Browzzer.exe"))) {
    return extractDir;
  }
  try {
    for (const entry of fs.readdirSync(extractDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const sub = path.join(extractDir, entry.name);
      if (fs.existsSync(path.join(sub, "Browzzer.exe"))) {
        return sub;
      }
    }
  } catch {
    // Ignore unreadable extraction directory
  }
  return null;
}

function escapePsSingleQuoted(value: string): string {
  return value.replace(/'/g, "''");
}

const TRUSTED_UPDATER_HOSTS = new Set([
  "api.github.com",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
  "codeload.github.com",
]);

export function assertTrustedUpdaterUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:") {
    throw new Error(`Blocked insecure updater URL scheme: ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!TRUSTED_UPDATER_HOSTS.has(host)) {
    throw new Error(`Blocked untrusted updater host: ${host}`);
  }
  return parsed;
}

function fetchJsonWithRedirects<T>(
  url: string,
  userAgent: string,
  maxRedirects = 5,
): Promise<T> {
  assertTrustedUpdaterUrl(url);
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: {
          "User-Agent": userAgent,
          Accept: "application/vnd.github+json",
          "Cache-Control": "no-cache, no-store",
          Pragma: "no-cache",
        },
        timeout: 15000,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const location = res.headers.location;
        if (
          (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) &&
          location &&
          maxRedirects > 0
        ) {
          res.resume();
          const nextUrl = new URL(location, url).toString();
          resolve(fetchJsonWithRedirects<T>(nextUrl, userAgent, maxRedirects - 1));
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          reject(new Error(`GitHub release check returned HTTP ${status}`));
          return;
        }
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          try {
            const raw = Buffer.concat(chunks).toString("utf8");
            resolve(JSON.parse(raw) as T);
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("Update check timed out"));
    });
    req.on("error", reject);
  });
}

export function extractTagFromReleaseRedirectUrl(rawLocation: string): string | null {
  try {
    const parsed = new URL(rawLocation, LATEST_RELEASE_PAGE_URL);
    const match = parsed.pathname.match(/\/releases\/tag\/([^/?#]+)/i);
    return match ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

export function buildFallbackReleasePayloadFromTag(tagName: string): GitHubReleasePayload {
  const cleanTag = tagName.trim();
  const baseDownload = `https://github.com/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/releases/download/${encodeURIComponent(cleanTag)}`;
  return {
    tag_name: cleanTag,
    name: `Browzzer ${cleanTag}`,
    html_url: `https://github.com/${UPDATE_REPO_OWNER}/${UPDATE_REPO_NAME}/releases/tag/${encodeURIComponent(cleanTag)}`,
    assets: [
      {
        name: "Browzzer-win32-x64.zip",
        browser_download_url: `${baseDownload}/Browzzer-win32-x64.zip`,
      },
      {
        name: "BrowzzerSetup.exe",
        browser_download_url: `${baseDownload}/BrowzzerSetup.exe`,
      },
    ],
  };
}

function fetchLatestReleaseFromWebRedirect(userAgent: string): Promise<GitHubReleasePayload> {
  assertTrustedUpdaterUrl(LATEST_RELEASE_PAGE_URL);
  return new Promise((resolve, reject) => {
    const req = https.get(
      LATEST_RELEASE_PAGE_URL,
      {
        headers: {
          "User-Agent": userAgent,
          "Cache-Control": "no-cache, no-store",
        },
        timeout: 15000,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const location = res.headers.location;
        res.resume();
        if (location) {
          const tag = extractTagFromReleaseRedirectUrl(location);
          if (tag) {
            resolve(buildFallbackReleasePayloadFromTag(tag));
            return;
          }
        }
        reject(new Error(`GitHub web release redirect returned HTTP ${status}`));
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("Web release redirect check timed out"));
    });
    req.on("error", reject);
  });
}

async function fetchLatestReleaseWithFallback(userAgent: string): Promise<GitHubReleasePayload> {
  try {
    return await fetchJsonWithRedirects<GitHubReleasePayload>(LATEST_RELEASE_API_URL, userAgent);
  } catch (apiErr) {
    try {
      return await fetchLatestReleaseFromWebRedirect(userAgent);
    } catch {
      throw apiErr;
    }
  }
}

export function downloadBinaryWithProgress(
  url: string,
  destPath: string,
  userAgent: string,
  onProgress: (downloaded: number, total?: number) => void,
  maxRedirects = 6,
  opts?: { idleTimeoutMs?: number; httpsGet?: typeof https.get },
): Promise<void> {
  assertTrustedUpdaterUrl(url);
  const idleMs = opts?.idleTimeoutMs ?? 20000;
  const httpGet = opts?.httpsGet ?? https.get;

  return new Promise((resolve, reject) => {
    let settled = false;
    let outStream: fs.WriteStream | null = null;
    let chunkWatchdog: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (chunkWatchdog) {
        clearTimeout(chunkWatchdog);
        chunkWatchdog = null;
      }
    };

    const fail = (err: Error, reqRef?: ReturnType<typeof https.get>) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        reqRef?.destroy();
      } catch {
        // Ignore request destroy error
      }
      const finishReject = () => {
        try {
          if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
        } catch {
          // Ignore partial unlink failure
        }
        reject(err);
      };
      if (outStream) {
        try {
          outStream.close(finishReject);
        } catch {
          finishReject();
        }
      } else {
        finishReject();
      }
    };

    const req = httpGet(
      url,
      {
        headers: {
          "User-Agent": userAgent,
          Accept: "application/octet-stream",
        },
      },
      (res) => {
        const armWatchdog = () => {
          if (chunkWatchdog) clearTimeout(chunkWatchdog);
          chunkWatchdog = setTimeout(() => {
            fail(
              new Error(`Update download stalled (no data received for ${Math.round(idleMs / 1000)}s)`),
              req,
            );
          }, idleMs);
        };
        armWatchdog();

        const status = res.statusCode ?? 0;
        const location = res.headers.location;
        if (
          (status === 301 || status === 302 || status === 303 || status === 307 || status === 308) &&
          location &&
          maxRedirects > 0
        ) {
          cleanup();
          settled = true;
          res.resume();
          const nextUrl = new URL(location, url).toString();
          resolve(
            downloadBinaryWithProgress(nextUrl, destPath, userAgent, onProgress, maxRedirects - 1, opts),
          );
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          fail(new Error(`Download failed with HTTP ${status}`), req);
          return;
        }

        const totalHeader = Number(res.headers["content-length"] || "0");
        const total = Number.isFinite(totalHeader) && totalHeader > 0 ? totalHeader : undefined;
        let downloaded = 0;
        const out = fs.createWriteStream(destPath);
        outStream = out;

        res.on("data", (chunk: Buffer) => {
          armWatchdog();
          downloaded += chunk.length;
          onProgress(downloaded, total);
        });
        res.on("aborted", () => {
          fail(new Error(`Download stream aborted prematurely at ${downloaded} bytes.`), req);
        });
        res.on("error", (err) => {
          fail(err instanceof Error ? err : new Error(String(err)), req);
        });
        res.on("close", () => {
          if (!res.complete && !settled) {
            fail(new Error(`Download connection closed prematurely (${downloaded} bytes received).`), req);
          }
        });

        res.pipe(out);
        out.on("finish", () => {
          if (settled) return;
          cleanup();
          if (total && downloaded < total) {
            fail(new Error(`Incomplete update download (${downloaded} / ${total} bytes).`), req);
            return;
          }
          settled = true;
          out.close(() => resolve());
        });
        out.on("error", (err) => {
          fail(err instanceof Error ? err : new Error(String(err)), req);
        });
      },
    );

    chunkWatchdog = setTimeout(() => {
      fail(new Error("Update download timed out connecting to server."), req);
    }, idleMs);
    req.on("error", (err) => {
      fail(err instanceof Error ? err : new Error(String(err)), req);
    });
  });
}

function runPowerShell(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", ...args], {
      windowsHide: true,
    });
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `PowerShell exited with code ${code}`));
    });
  });
}

export class AppUpdater {
  private state: UpdateState;
  private onChange: (state: UpdateState) => void;
  private isPackaged: boolean;
  private execPath: string;
  private logFilePath?: string;
  private setupAssetUrl?: string;
  private onQuitForInstall: () => void;
  private initialTimer: ReturnType<typeof setTimeout> | null = null;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private activePromise: Promise<UpdateState> | null = null;

  constructor(options: {
    currentVersion: string;
    isPackaged: boolean;
    execPath: string;
    logFilePath?: string;
    onChange: (state: UpdateState) => void;
    onQuitForInstall: () => void;
  }) {
    this.isPackaged = options.isPackaged;
    this.execPath = options.execPath;
    this.logFilePath = options.logFilePath;
    this.onChange = options.onChange;
    this.onQuitForInstall = options.onQuitForInstall;
    this.state = {
      currentVersion: normalizeVersionLabel(options.currentVersion),
      status: "idle",
      releaseUrl: LATEST_RELEASE_PAGE_URL,
    };
  }

  private log(line: string): void {
    if (!this.logFilePath) return;
    try {
      fs.mkdirSync(path.dirname(this.logFilePath), { recursive: true });
      fs.appendFileSync(this.logFilePath, `[${new Date().toISOString()}] ${line}\n`, "utf8");
    } catch {
      // Non-fatal updater diagnostic log failure
    }
  }

  getState(): UpdateState {
    return { ...this.state };
  }

  private setState(patch: Partial<UpdateState>): UpdateState {
    this.state = { ...this.state, ...patch };
    this.onChange(this.getState());
    return this.getState();
  }

  startAutoChecks(): void {
    this.stopAutoChecks();
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      void this.checkForUpdates();
    }, 6000);
    this.initialTimer.unref();

    // Check every 4 hours while browser stays open
    this.intervalTimer = setInterval(() => {
      void this.checkForUpdates();
    }, 4 * 60 * 60 * 1000);
    this.intervalTimer.unref();
  }

  stopAutoChecks(): void {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
  }

  dismissVersion(version: string): UpdateState {
    return this.setState({ dismissedVersion: normalizeVersionLabel(version) });
  }

  async checkForUpdates(manual = false): Promise<UpdateState> {
    if (this.state.status === "downloading" || this.state.status === "installing") {
      return this.getState();
    }
    if (this.activePromise) {
      return this.activePromise;
    }

    this.activePromise = (async () => {
      this.setState({ status: "checking", error: undefined });
      try {
        const release = await fetchLatestReleaseWithFallback(
          `Browzzer/${this.state.currentVersion}`,
        );
        if (!release || release.draft || !release.tag_name) {
          return this.setState({
            status: "up-to-date",
            lastCheckedAt: Date.now(),
            latestVersion: this.state.currentVersion,
          });
        }
        const latestVersion = normalizeVersionLabel(release.tag_name);
        const asset = selectReleaseAsset(release.assets);
        const setupAsset = selectReleaseSetupAsset(release.assets);
        this.setupAssetUrl = setupAsset?.url;
        const hasNewer = isNewerSemver(latestVersion, this.state.currentVersion);
        this.log(`checkForUpdates(manual=${manual}): current=${this.state.currentVersion} latest=${latestVersion} newer=${hasNewer}`);
        const releaseUrl =
          typeof release.html_url === "string" && release.html_url.startsWith("https://")
            ? release.html_url
            : LATEST_RELEASE_PAGE_URL;

        return this.setState({
          status: hasNewer ? "available" : "up-to-date",
          latestVersion,
          releaseName: release.name || `Browzzer v${latestVersion}`,
          releaseNotes: typeof release.body === "string" ? release.body.slice(0, 1200) : undefined,
          releaseUrl,
          publishedAt: release.published_at,
          assetUrl: asset?.url,
          assetName: asset?.name,
          assetSize: asset?.size,
          lastCheckedAt: Date.now(),
          error: undefined,
          ...(manual ? { dismissedVersion: undefined } : {}),
        });
      } catch (err) {
        return this.setState({
          status: manual ? "error" : "idle",
          error: manual ? (err instanceof Error ? err.message : String(err)) : undefined,
          lastCheckedAt: Date.now(),
        });
      } finally {
        this.activePromise = null;
      }
    })();

    return this.activePromise;
  }

  async downloadAndInstall(): Promise<{ ok: boolean; error?: string }> {
    if (this.state.status === "downloading" || this.state.status === "installing") {
      return { ok: true };
    }
    if (!this.isPackaged) {
      const msg =
        "Running Browzzer in development mode from source. Download the packaged release from GitHub to install binaries.";
      this.setState({ status: "error", error: msg });
      return { ok: false, error: msg };
    }

    if (!this.state.assetUrl) {
      await this.checkForUpdates(true);
    }
    const assetUrl = this.state.assetUrl;
    const assetName = this.state.assetName || "Browzzer-win32-x64.zip";
    if (!assetUrl) {
      const msg = "No downloadable release package was found for the latest version.";
      this.setState({ status: "error", error: msg });
      return { ok: false, error: msg };
    }

    const workDir = path.join(os.tmpdir(), `browzzer-update-${Date.now()}`);
    const downloadPath = path.join(workDir, assetName);
    fs.mkdirSync(workDir, { recursive: true });

    try {
      let lastReportAt = 0;
      this.setState({
        status: "downloading",
        downloadedBytes: 0,
        progressPercent: 0,
        error: undefined,
      });

      let currentAssetUrl = assetUrl;
      let lastDownloadErr: Error | null = null;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          await downloadBinaryWithProgress(
            currentAssetUrl,
            downloadPath,
            `Browzzer/${this.state.currentVersion}`,
            (downloaded, total) => {
              const expectedTotal = total ?? this.state.assetSize;
              const now = Date.now();
              if (now - lastReportAt < 140 && (!expectedTotal || downloaded < expectedTotal)) return;
              lastReportAt = now;
              const pct =
                expectedTotal && expectedTotal > 0
                  ? Math.min(99, Math.round((downloaded / expectedTotal) * 100))
                  : undefined;
              this.setState({
                status: "downloading",
                downloadedBytes: downloaded,
                assetSize: expectedTotal ?? this.state.assetSize,
                progressPercent: pct,
              });
            },
          );
          lastDownloadErr = null;
          break;
        } catch (dlErr) {
          lastDownloadErr = dlErr instanceof Error ? dlErr : new Error(String(dlErr));
          this.log(`Download attempt ${attempt}/3 failed: ${lastDownloadErr.message}`);
          try {
            if (fs.existsSync(downloadPath)) fs.unlinkSync(downloadPath);
          } catch {
            // Ignore cleanup failure
          }
          if (attempt < 3) {
            await new Promise((r) => setTimeout(r, 800 * attempt));
            // Refresh release asset URL in case tag asset was replaced mid-download
            const refreshed = await fetchLatestReleaseWithFallback(
              `Browzzer/${this.state.currentVersion}`,
            ).catch(() => null);
            const nextAsset = selectReleaseAsset(refreshed?.assets);
            if (nextAsset?.url) currentAssetUrl = nextAsset.url;
            const nextSetup = selectReleaseSetupAsset(refreshed?.assets);
            if (nextSetup?.url) this.setupAssetUrl = nextSetup.url;
          }
        }
      }
      if (lastDownloadErr) {
        throw lastDownloadErr;
      }

      // Basic signature validation (ZIP = "PK", EXE = "MZ")
      const fd = fs.openSync(downloadPath, "r");
      const header = Buffer.alloc(2);
      const bytesRead = fs.readSync(fd, header, 0, 2, 0);
      fs.closeSync(fd);
      const magic = bytesRead === 2 ? header.toString("ascii") : "";

      if (assetName.toLowerCase().endsWith(".exe")) {
        if (magic !== "MZ") {
          throw new Error("Downloaded installer file is invalid or incomplete.");
        }
        this.setState({ status: "installing", progressPercent: 100 });
        const child = spawn(downloadPath, [], {
          detached: true,
          stdio: "ignore",
        });
        child.unref();
        setTimeout(() => this.onQuitForInstall(), 350);
        return { ok: true };
      }

      if (magic !== "PK") {
        throw new Error("Downloaded update archive is invalid or incomplete.");
      }

      this.setState({ status: "installing", progressPercent: 100 });
      const installDir = path.dirname(this.execPath);
      const nextVersion = this.state.latestVersion || "";
      this.log(`ZIP verified (${magic}). Launching native updater helper into ${installDir}`);

      // Prefer compiled native C# updater binary (BrowzzerSetup.exe --apply-update) so Windows
      // Defender/PowerShell policies never block updates cleanly.
      let updaterExePath = "";
      if (this.setupAssetUrl) {
        const downloadedHelper = path.join(workDir, "BrowzzerUpdater.exe");
        try {
          await downloadBinaryWithProgress(
            this.setupAssetUrl,
            downloadedHelper,
            `Browzzer/${this.state.currentVersion}`,
            () => {},
          );
          if (fs.existsSync(downloadedHelper) && fs.statSync(downloadedHelper).size > 20000) {
            updaterExePath = downloadedHelper;
          }
        } catch (err) {
          this.log(`Optional helper fetch fallback: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      if (!updaterExePath) {
        const localUninst = path.join(installDir, "BrowzzerUninstall.exe");
        if (fs.existsSync(localUninst)) {
          const copiedHelper = path.join(workDir, "BrowzzerUpdater.exe");
          try {
            fs.copyFileSync(localUninst, copiedHelper);
            updaterExePath = copiedHelper;
          } catch {
            // Fall through to PowerShell fallback below
          }
        }
      }

      if (updaterExePath && fs.existsSync(updaterExePath)) {
        const args = [
          "--apply-update",
          `--pid=${process.pid}`,
          `--zip=${downloadPath}`,
          `--install-dir=${installDir}`,
          `--exe=${this.execPath}`,
          `--version=${nextVersion}`,
          ...(this.logFilePath ? [`--log=${this.logFilePath}`] : []),
        ];
        this.log(`Spawning native updater: ${updaterExePath}`);
        const helper = spawn(updaterExePath, args, {
          cwd: os.tmpdir(),
          detached: true,
          stdio: "ignore",
        });
        helper.unref();
        setTimeout(() => this.onQuitForInstall(), 250);
        return { ok: true };
      }

      // Fallback PowerShell updater if native helper binary wasn't found
      const extractDir = path.join(workDir, "extracted");
      fs.mkdirSync(extractDir, { recursive: true });
      await runPowerShell([
        "-Command",
        `Expand-Archive -LiteralPath '${escapePsSingleQuoted(downloadPath)}' -DestinationPath '${escapePsSingleQuoted(extractDir)}' -Force`,
      ]);
      const sourceDir = resolveExtractedAppRoot(extractDir);
      if (!sourceDir) {
        throw new Error("Update archive did not contain Browzzer.exe.");
      }

      const psScriptPath = path.join(workDir, "apply-update.ps1");
      const scriptContent = [
        `$targetPid = ${process.pid}`,
        `$sourceDir = '${escapePsSingleQuoted(sourceDir)}'`,
        `$installDir = '${escapePsSingleQuoted(installDir)}'`,
        `$exePath = '${escapePsSingleQuoted(this.execPath)}'`,
        `$workDir = '${escapePsSingleQuoted(workDir)}'`,
        `$nextVersion = '${escapePsSingleQuoted(nextVersion)}'`,
        `for ($i = 0; $i -lt 40; $i++) {`,
        `  if (-not (Get-Process -Id $targetPid -ErrorAction SilentlyContinue)) { break }`,
        `  Start-Sleep -Milliseconds 200`,
        `}`,
        `Start-Sleep -Milliseconds 300`,
        `Get-Process -Name Browzzer -ErrorAction SilentlyContinue | Where-Object { try { $_.Path -eq $exePath } catch { $false } } | Stop-Process -Force -ErrorAction SilentlyContinue`,
        `for ($j = 0; $j -lt 32; $j++) {`,
        `  try {`,
        `    $fs = [System.IO.File]::Open($exePath, 'Open', 'ReadWrite', 'None')`,
        `    $fs.Close()`,
        `    break`,
        `  } catch {`,
        `    Start-Sleep -Milliseconds 250`,
        `  }`,
        `}`,
        `robocopy $sourceDir $installDir /E /IS /IT /R:10 /W:1 | Out-Null`,
        `if ($nextVersion -and (Test-Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Browzzer')) {`,
        `  Set-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Browzzer' -Name 'DisplayVersion' -Value $nextVersion -ErrorAction SilentlyContinue`,
        `}`,
        `if (Test-Path $exePath) { Start-Process -FilePath $exePath }`,
        `try { Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue } catch {}`,
      ].join("\r\n");
      fs.writeFileSync(psScriptPath, scriptContent, "utf8");

      const updater = spawn(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", psScriptPath],
        {
          cwd: os.tmpdir(),
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        },
      );
      updater.unref();
      setTimeout(() => this.onQuitForInstall(), 300);
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`downloadAndInstall ERROR: ${msg}`);
      this.setState({ status: "error", error: msg });
      try {
        fs.rmSync(workDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failures
      }
      return { ok: false, error: msg };
    }
  }
}
