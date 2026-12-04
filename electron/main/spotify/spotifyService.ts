import crypto from "node:crypto";
import http from "node:http";
import { BrowserWindow } from "electron";
import type { SpotifyDevice, SpotifyState, SpotifyTrack } from "../../../shared/types";
import type { AppStore, SpotifyStoredTokens } from "../storage/appStore";

const REDIRECT_PORT = 8888;
const REDIRECT_URI = `http://127.0.0.1:${REDIRECT_PORT}/callback`;
const SPOTIFY_AUTH_SCOPES = [
  "user-read-playback-state",
  "user-modify-playback-state",
  "user-read-currently-playing",
  "playlist-read-private",
  "user-library-read",
].join(" ");

export class SpotifyService {
  private readonly store: AppStore;
  private readonly onStateChanged: (state: SpotifyState) => void;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private authWindow: BrowserWindow | null = null;
  private authServer: http.Server | null = null;
  private cachedState: SpotifyState = {
    isAuthenticated: false,
    isPlaying: false,
    progressMs: 0,
    track: null,
    device: null,
    devices: [],
    shuffleState: false,
    repeatState: "off",
    clientIdConfigured: false,
  };

  constructor(opts: {
    store: AppStore;
    onStateChanged: (state: SpotifyState) => void;
  }) {
    this.store = opts.store;
    this.onStateChanged = opts.onStateChanged;
    this.initFromStore();
  }

  private initFromStore(): void {
    const tokens = this.store.getSpotifyTokens();
    if (tokens && tokens.clientId) {
      this.cachedState.clientIdConfigured = true;
      this.cachedState.isAuthenticated = true;
      this.startPolling();
    }
  }

  getState(): SpotifyState {
    return { ...this.cachedState };
  }

  setClientId(clientId: string): void {
    const cleanId = clientId.trim();
    if (!cleanId) return;
    const existing = this.store.getSpotifyTokens();
    this.store.setSpotifyTokens({
      accessToken: existing?.accessToken ?? "",
      refreshToken: existing?.refreshToken ?? "",
      expiresAt: existing?.expiresAt ?? 0,
      clientId: cleanId,
    });
    this.cachedState.clientIdConfigured = true;
    this.broadcastState();
  }

  private broadcastState(): void {
    this.onStateChanged(this.getState());
  }

  async startLogin(customClientId?: string): Promise<{ success: boolean; error?: string }> {
    const clientId = customClientId?.trim() || this.store.getSpotifyTokens()?.clientId?.trim();
    if (!clientId) {
      return { success: false, error: "Please provide a Spotify Client ID." };
    }

    this.setClientId(clientId);

    // Generate PKCE code_verifier and code_challenge
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const state = crypto.randomBytes(16).toString("hex");

    return new Promise((resolve) => {
      // Close previous auth if any
      if (this.authServer) {
        try { this.authServer.close(); } catch {}
        this.authServer = null;
      }
      if (this.authWindow && !this.authWindow.isDestroyed()) {
        this.authWindow.close();
      }

      const server = http.createServer(async (req, res) => {
        try {
          const reqUrl = new URL(req.url || "", `http://127.0.0.1:${REDIRECT_PORT}`);
          if (reqUrl.pathname !== "/callback") {
            res.writeHead(404);
            res.end();
            return;
          }

          const code = reqUrl.searchParams.get("code");
          const returnedState = reqUrl.searchParams.get("state") || "";
          const error = reqUrl.searchParams.get("error");
          const stateMatches =
            returnedState.length === state.length &&
            crypto.timingSafeEqual(Buffer.from(returnedState, "utf8"), Buffer.from(state, "utf8"));

          if (error || !code || !stateMatches) {
            res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
            res.end("<h3>Authentication failed or was cancelled. You may close this window.</h3>");
            resolve({ success: false, error: error || "State mismatch or code missing." });
            return;
          }

          // Exchange authorization code for access & refresh tokens
          const tokenRes = await fetch("https://accounts.spotify.com/api/token", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              client_id: clientId,
              grant_type: "authorization_code",
              code,
              redirect_uri: REDIRECT_URI,
              code_verifier: verifier,
            }),
          });

          if (!tokenRes.ok) {
            const errBody = await tokenRes.text();
            res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
            res.end("<h3>Failed to exchange Spotify token. You may close this window.</h3>");
            resolve({ success: false, error: `Token exchange failed: ${errBody}` });
            return;
          }

          const tokenData = (await tokenRes.json()) as {
            access_token: string;
            refresh_token?: string;
            expires_in: number;
          };

          const stored: SpotifyStoredTokens = {
            accessToken: tokenData.access_token,
            refreshToken: tokenData.refresh_token || "",
            expiresAt: Date.now() + (tokenData.expires_in - 60) * 1000,
            clientId,
          };
          this.store.setSpotifyTokens(stored);

          this.cachedState.isAuthenticated = true;
          this.broadcastState();
          this.startPolling();

          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(`
            <!DOCTYPE html>
            <html>
              <head><title>Browzzer Connected</title></head>
              <body style="font-family:system-ui,-apple-system,sans-serif;background:#101116;color:#10b981;display:flex;flex-direction:column;align-items:center;justify-content:center;height:90vh;margin:0;">
                <svg width="64" height="64" viewBox="0 0 24 24" fill="currentColor"><path d="M12 0C5.373 0 0 5.373 0 12s5.373 12 12 12 12-5.373 12-12S18.627 0 12 0zm5.498 17.306c-.215.353-.675.467-1.028.252-2.816-1.72-6.36-2.109-10.536-1.155-.403.092-.803-.16-.895-.563-.092-.403.16-.803.563-.895 4.57-1.045 8.492-.595 11.644 1.333.353.215.467.675.252 1.028zm1.468-3.264c-.27.44-.848.58-1.288.31-3.224-1.982-8.139-2.555-11.953-1.397-.497.151-1.027-.134-1.178-.631-.151-.497.134-1.027.631-1.178 4.364-1.324 9.774-.683 13.478 1.598.44.27.58.848.31 1.288zm.126-3.41c-3.865-2.295-10.238-2.507-13.913-1.392-.593.18-1.222-.158-1.402-.751-.18-.593.158-1.222.751-1.402 4.23-1.284 11.264-1.036 15.719 1.608.533.316.707 1.008.391 1.541-.316.533-1.008.707-1.541.391z"/></svg>
                <h2 style="margin-top:20px;color:#fff;">Spotify Connected to Browzzer!</h2>
                <p style="color:#9ca3af;">You can close this window now and enjoy seamless playback.</p>
                <script>setTimeout(() => window.close(), 1800);</script>
              </body>
            </html>
          `);

          resolve({ success: true });
        } catch (err) {
          resolve({ success: false, error: String(err) });
        } finally {
          server.close();
          this.authServer = null;
          if (this.authWindow && !this.authWindow.isDestroyed()) {
            this.authWindow.close();
          }
        }
      });

      server.listen(REDIRECT_PORT, "127.0.0.1", () => {
        this.authServer = server;
        const authUrl = new URL("https://accounts.spotify.com/authorize");
        authUrl.searchParams.set("client_id", clientId);
        authUrl.searchParams.set("response_type", "code");
        authUrl.searchParams.set("redirect_uri", REDIRECT_URI);
        authUrl.searchParams.set("code_challenge_method", "S256");
        authUrl.searchParams.set("code_challenge", challenge);
        authUrl.searchParams.set("state", state);
        authUrl.searchParams.set("scope", SPOTIFY_AUTH_SCOPES);

        this.authWindow = new BrowserWindow({
          width: 500,
          height: 700,
          title: "Connect Spotify to Browzzer",
          show: true,
          webPreferences: {
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
          },
        });
        this.authWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
        this.authWindow.webContents.on("will-navigate", (ev, navUrl) => {
          try {
            const parsed = new URL(navUrl);
            const allowedSpotify =
              parsed.protocol === "https:" &&
              (parsed.hostname === "accounts.spotify.com" ||
                parsed.hostname.endsWith(".spotify.com") ||
                parsed.hostname.endsWith(".facebook.com") ||
                parsed.hostname.endsWith(".google.com") ||
                parsed.hostname.endsWith(".apple.com"));
            const allowedCallback =
              parsed.origin === `http://127.0.0.1:${REDIRECT_PORT}`;
            if (!allowedSpotify && !allowedCallback) {
              ev.preventDefault();
            }
          } catch {
            ev.preventDefault();
          }
        });
        void this.authWindow.loadURL(authUrl.toString());
        this.authWindow.on("closed", () => {
          this.authWindow = null;
          if (this.authServer === server) {
            try { server.close(); } catch {}
            this.authServer = null;
            resolve({ success: false, error: "Spotify sign-in window was closed." });
          }
        });
      });
    });
  }

  logout(): void {
    this.stopPolling();
    this.store.setSpotifyTokens(null);
    this.cachedState = {
      isAuthenticated: false,
      isPlaying: false,
      progressMs: 0,
      track: null,
      device: null,
      devices: [],
      shuffleState: false,
      repeatState: "off",
      clientIdConfigured: false,
    };
    this.broadcastState();
  }

  private async getValidAccessToken(): Promise<string | null> {
    const tokens = this.store.getSpotifyTokens();
    if (!tokens || !tokens.accessToken) return null;

    if (Date.now() < tokens.expiresAt) {
      return tokens.accessToken;
    }

    if (!tokens.refreshToken) {
      this.logout();
      return null;
    }

    // Refresh expired access token
    try {
      const res = await fetch("https://accounts.spotify.com/api/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: tokens.clientId,
          grant_type: "refresh_token",
          refresh_token: tokens.refreshToken,
        }),
      });

      if (!res.ok) {
        this.logout();
        return null;
      }

      const data = (await res.json()) as {
        access_token: string;
        refresh_token?: string;
        expires_in: number;
      };

      const updated: SpotifyStoredTokens = {
        accessToken: data.access_token,
        refreshToken: data.refresh_token || tokens.refreshToken,
        expiresAt: Date.now() + (data.expires_in - 60) * 1000,
        clientId: tokens.clientId,
      };
      this.store.setSpotifyTokens(updated);
      return updated.accessToken;
    } catch {
      return null;
    }
  }

  private async fetchApi(endpoint: string, method = "GET", body?: unknown): Promise<Response | null> {
    const token = await this.getValidAccessToken();
    if (!token) return null;

    try {
      const res = await fetch(`https://api.spotify.com/v1${endpoint}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      return res;
    } catch {
      return null;
    }
  }

  async pollPlaybackState(): Promise<void> {
    const res = await this.fetchApi("/me/player");
    if (!res) return;

    if (res.status === 204) {
      // Nothing currently playing / player is inactive
      if (this.cachedState.isPlaying) {
        this.cachedState.isPlaying = false;
        this.broadcastState();
      }
      return;
    }

    if (!res.ok) return;

    try {
      const data = (await res.json()) as {
        is_playing: boolean;
        progress_ms: number;
        shuffle_state: boolean;
        repeat_state: "off" | "track" | "context";
        device?: {
          id: string;
          is_active: boolean;
          name: string;
          type: string;
          volume_percent: number | null;
        };
        item?: {
          id: string;
          name: string;
          uri: string;
          duration_ms: number;
          artists: Array<{ name: string }>;
          album: {
            name: string;
            images: Array<{ url: string }>;
          };
        };
      };

      let track: SpotifyTrack | null = null;
      if (data.item) {
        track = {
          id: data.item.id,
          name: data.item.name,
          artists: data.item.artists.map((a) => a.name),
          albumName: data.item.album.name,
          albumArtUrl: data.item.album.images[0]?.url || "",
          durationMs: data.item.duration_ms,
          uri: data.item.uri,
        };
      }

      const device: SpotifyDevice | null = data.device
        ? {
            id: data.device.id,
            is_active: data.device.is_active,
            name: data.device.name,
            type: data.device.type,
            volume_percent: data.device.volume_percent,
          }
        : null;

      this.cachedState = {
        ...this.cachedState,
        isAuthenticated: true,
        isPlaying: data.is_playing,
        progressMs: data.progress_ms,
        shuffleState: data.shuffle_state,
        repeatState: data.repeat_state,
        track,
        device,
      };

      this.broadcastState();
    } catch {
      // Ignore transient parse error
    }
  }

  async fetchDevices(): Promise<SpotifyDevice[]> {
    const res = await this.fetchApi("/me/player/devices");
    if (!res || !res.ok) return [];
    try {
      const data = (await res.json()) as { devices: SpotifyDevice[] };
      this.cachedState.devices = data.devices || [];
      this.broadcastState();
      return this.cachedState.devices;
    } catch {
      return [];
    }
  }

  async togglePlayPause(): Promise<void> {
    if (this.cachedState.isPlaying) {
      await this.fetchApi("/me/player/pause", "PUT");
      this.cachedState.isPlaying = false;
    } else {
      await this.fetchApi("/me/player/play", "PUT");
      this.cachedState.isPlaying = true;
    }
    this.broadcastState();
  }

  async nextTrack(): Promise<void> {
    await this.fetchApi("/me/player/next", "POST");
    setTimeout(() => void this.pollPlaybackState(), 400);
  }

  async prevTrack(): Promise<void> {
    await this.fetchApi("/me/player/previous", "POST");
    setTimeout(() => void this.pollPlaybackState(), 400);
  }

  async seek(positionMs: number): Promise<void> {
    const pos = Math.max(0, Math.floor(positionMs));
    await this.fetchApi(`/me/player/seek?position_ms=${pos}`, "PUT");
    this.cachedState.progressMs = pos;
    this.broadcastState();
  }

  async setVolume(volumePercent: number): Promise<void> {
    const vol = Math.min(100, Math.max(0, Math.round(volumePercent)));
    await this.fetchApi(`/me/player/volume?volume_percent=${vol}`, "PUT");
    if (this.cachedState.device) {
      this.cachedState.device.volume_percent = vol;
      this.broadcastState();
    }
  }

  async transferPlayback(deviceId: string): Promise<void> {
    await this.fetchApi("/me/player", "PUT", {
      device_ids: [deviceId],
      play: true,
    });
    setTimeout(() => void this.pollPlaybackState(), 400);
  }

  startPolling(): void {
    if (this.pollTimer) return;
    void this.pollPlaybackState();
    void this.fetchDevices();
    this.pollTimer = setInterval(() => {
      void this.pollPlaybackState();
    }, 2000);
  }

  stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  dispose(): void {
    this.stopPolling();
    if (this.authServer) {
      try { this.authServer.close(); } catch {}
      this.authServer = null;
    }
    if (this.authWindow && !this.authWindow.isDestroyed()) {
      this.authWindow.close();
    }
  }
}
