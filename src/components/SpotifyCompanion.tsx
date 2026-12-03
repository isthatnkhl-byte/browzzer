import React, { useState, useEffect } from "react";
import type { PreloadBridgeAPI, SpotifyDevice, SpotifyState } from "../../shared/types";
import {
  IconChevronDown,
  IconClose,
  IconMusic,
  IconPause,
  IconPlay,
  IconSkipBack,
  IconSkipForward,
  IconSpotify,
  IconVolume,
} from "./Icons";

declare global {
  interface Window {
    browzzerAPI: PreloadBridgeAPI;
  }
}

interface SpotifyCompanionProps {
  spotifyState: SpotifyState;
  onClose: () => void;
}

function formatDuration(ms: number): string {
  if (!ms || isNaN(ms)) return "0:00";
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

export const SpotifyCompanion: React.FC<SpotifyCompanionProps> = ({
  spotifyState,
  onClose,
}) => {
  const api = window.browzzerAPI;
  const [clientIdInput, setClientIdInput] = useState("");
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const [optimisticPlaying, setOptimisticPlaying] = useState<boolean | null>(null);
  const [optimisticProgress, setOptimisticProgress] = useState<number | null>(null);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const [showDevicePicker, setShowDevicePicker] = useState(false);

  const isPlaying = optimisticPlaying !== null ? optimisticPlaying : spotifyState.isPlaying;
  const currentProgress = optimisticProgress !== null ? optimisticProgress : spotifyState.progressMs;
  const track = spotifyState.track;
  const duration = track?.durationMs || 0;

  // Local progress ticker when playing
  useEffect(() => {
    setOptimisticPlaying(null);
  }, [spotifyState.isPlaying]);

  useEffect(() => {
    if (!isScrubbing) {
      setOptimisticProgress(null);
    }
  }, [spotifyState.progressMs, isScrubbing]);

  useEffect(() => {
    if (!isPlaying || isScrubbing) return;
    const interval = setInterval(() => {
      setOptimisticProgress((prev) => {
        const current = prev !== null ? prev : spotifyState.progressMs;
        if (duration > 0 && current >= duration) return duration;
        return current + 1000;
      });
    }, 1000);
    return () => clearInterval(interval);
  }, [isPlaying, duration, spotifyState.progressMs, isScrubbing]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsLoggingIn(true);
    setLoginError(null);
    try {
      const res = (await api.invoke("spotify:login", {
        clientId: clientIdInput.trim() || undefined,
      })) as { success: boolean; error?: string };
      if (!res.success) {
        setLoginError(res.error || "Authentication could not be completed.");
      }
    } catch (err) {
      setLoginError(String(err));
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleLogout = async () => {
    await api.invoke("spotify:logout", {});
  };

  const handlePlayPause = async () => {
    setOptimisticPlaying(!isPlaying);
    await api.invoke("spotify:play-pause", {});
  };

  const handleNext = async () => {
    await api.invoke("spotify:next", {});
  };

  const handlePrev = async () => {
    await api.invoke("spotify:prev", {});
  };

  const handleSeek = (newProgressMs: number) => {
    setOptimisticProgress(newProgressMs);
    void api.invoke("spotify:seek", { positionMs: newProgressMs });
  };

  const handleVolumeChange = (volPercent: number) => {
    void api.invoke("spotify:set-volume", { volumePercent: volPercent });
  };

  const handleTransfer = async (deviceId: string) => {
    await api.invoke("spotify:transfer-playback", { deviceId });
    setShowDevicePicker(false);
  };

  return (
    <div className="spotify-companion-drawer">
      {/* Header */}
      <div className="spotify-drawer-header">
        <div className="spotify-header-title">
          <div className="spotify-logo-badge">
            <IconSpotify size={16} />
          </div>
          <span className="spotify-title-text">Spotify Connect</span>
          {spotifyState.isAuthenticated && (
            <span className="spotify-connected-indicator" title="Connected" />
          )}
        </div>
        <button className="icon-btn" title="Close Companion" onClick={onClose}>
          <IconClose size={13} />
        </button>
      </div>

      {/* Body: Not Connected */}
      {!spotifyState.isAuthenticated ? (
        <div className="spotify-auth-card">
          <div className="spotify-auth-hero">
            <div className="spotify-auth-icon-wrap">
              <IconSpotify size={38} />
            </div>
            <h3>Connect to Spotify</h3>
            <p>
              Listen to unlimited high-quality music without stream interruptions,
              stalls, or DRM barriers.
            </p>
          </div>

          <form onSubmit={handleLogin} className="spotify-auth-form">
            <label className="spotify-form-label">
              <span>Spotify Client ID</span>
              <input
                type="text"
                className="spotify-input"
                placeholder="Paste Client ID (e.g. 7d8f...)"
                value={clientIdInput}
                onChange={(e) => setClientIdInput(e.target.value)}
              />
            </label>

            {loginError && <div className="spotify-error-msg">{loginError}</div>}

            <button
              type="submit"
              className="spotify-connect-btn"
              disabled={isLoggingIn}
            >
              <IconSpotify size={15} />
              {isLoggingIn ? "Connecting..." : "Connect Spotify"}
            </button>
          </form>

          <div className="spotify-guide-box">
            <div className="guide-title">How to get your free Client ID (1 min):</div>
            <ol className="guide-steps">
              <li>
                Open{" "}
                <a
                  href="https://developer.spotify.com/dashboard"
                  target="_blank"
                  rel="noreferrer"
                  onClick={(e) => {
                    e.preventDefault();
                    void api.invoke("tabs:create", {
                      url: "https://developer.spotify.com/dashboard",
                      focus: true,
                    });
                  }}
                >
                  developer.spotify.com/dashboard
                </a>
              </li>
              <li>Click <strong>Create App</strong> (Name: <em>Browzzer</em>).</li>
              <li>
                Add Redirect URI: <code className="code-pill">http://127.0.0.1:8888/callback</code>
              </li>
              <li>Select <strong>Web API</strong> & click Save. Copy the <strong>Client ID</strong> here.</li>
            </ol>
          </div>
        </div>
      ) : (
        /* Body: Connected Player */
        <div className="spotify-player-content">
          {/* Track Info Card */}
          <div className="spotify-track-card">
            {track?.albumArtUrl ? (
              <img
                src={track.albumArtUrl}
                alt={track.albumName}
                className="spotify-album-art"
              />
            ) : (
              <div className="spotify-album-art-placeholder">
                <IconMusic size={32} />
              </div>
            )}

            <div className="spotify-track-info">
              <div className="spotify-track-name" title={track?.name || "No track playing"}>
                {track?.name || "Ready to play"}
              </div>
              <div className="spotify-artist-name">
                {track?.artists.join(", ") || "Open Spotify on your device"}
              </div>
              {track?.albumName && (
                <div className="spotify-album-name">{track.albumName}</div>
              )}
            </div>
          </div>

          {/* Progress / Seek Bar */}
          <div className="spotify-progress-wrap">
            <div className="spotify-progress-times">
              <span>{formatDuration(currentProgress)}</span>
              <span>{formatDuration(duration)}</span>
            </div>
            <input
              type="range"
              min={0}
              max={duration || 100}
              value={currentProgress}
              disabled={!track}
              onMouseDown={() => setIsScrubbing(true)}
              onTouchStart={() => setIsScrubbing(true)}
              onChange={(e) => setOptimisticProgress(Number(e.target.value))}
              onMouseUp={(e) => {
                setIsScrubbing(false);
                handleSeek(Number((e.target as HTMLInputElement).value));
              }}
              onTouchEnd={(e) => {
                setIsScrubbing(false);
                handleSeek(Number((e.target as HTMLInputElement).value));
              }}
              className="spotify-progress-slider"
            />
          </div>

          {/* Playback Controls */}
          <div className="spotify-controls-row">
            <button
              className="spotify-ctrl-btn"
              title="Previous Track"
              onClick={handlePrev}
              disabled={!track}
            >
              <IconSkipBack size={17} />
            </button>

            <button
              className={`spotify-play-btn ${isPlaying ? "playing" : ""}`}
              title={isPlaying ? "Pause" : "Play"}
              onClick={handlePlayPause}
            >
              {isPlaying ? <IconPause size={18} /> : <IconPlay size={18} />}
            </button>

            <button
              className="spotify-ctrl-btn"
              title="Next Track"
              onClick={handleNext}
              disabled={!track}
            >
              <IconSkipForward size={17} />
            </button>
          </div>

          {/* Volume Control */}
          <div className="spotify-volume-wrap">
            <IconVolume size={14} muted={spotifyState.device?.volume_percent === 0} />
            <input
              type="range"
              min={0}
              max={100}
              value={spotifyState.device?.volume_percent ?? 50}
              onChange={(e) => handleVolumeChange(Number(e.target.value))}
              className="spotify-volume-slider"
              title={`Volume: ${spotifyState.device?.volume_percent ?? 50}%`}
            />
            <span className="spotify-vol-pct">
              {spotifyState.device?.volume_percent ?? 50}%
            </span>
          </div>

          {/* Device Picker (Spotify Connect) */}
          <div className="spotify-device-section">
            <div
              className="spotify-active-device-bar"
              onClick={() => setShowDevicePicker(!showDevicePicker)}
            >
              <div className="device-label">
                <span className="device-dot" />
                <span className="device-text">
                  Playing on: <strong>{spotifyState.device?.name || "Select Device"}</strong>
                </span>
              </div>
              <span className={`device-arrow ${showDevicePicker ? "open" : ""}`}>
                <IconChevronDown size={12} />
              </span>
            </div>

            {showDevicePicker && (
              <div className="spotify-device-dropdown">
                <div className="dropdown-title">Available Connect Devices</div>
                {spotifyState.devices.length === 0 ? (
                  <div className="device-empty-msg">
                    No active Spotify devices found. Launch Spotify Desktop app or Spotify on your phone!
                  </div>
                ) : (
                  spotifyState.devices.map((d: SpotifyDevice) => (
                    <div
                      key={d.id}
                      className={`device-item ${d.is_active ? "active" : ""}`}
                      onClick={() => handleTransfer(d.id)}
                    >
                      <div className="device-item-info">
                        <span className="device-item-name">{d.name}</span>
                        <span className="device-item-type">{d.type}</span>
                      </div>
                      {d.is_active && <span className="active-badge">Active</span>}
                    </div>
                  ))
                )}
              </div>
            )}
          </div>

          {/* Footer Controls */}
          <div className="spotify-drawer-footer">
            <button
              className="spotify-link-btn"
              onClick={() => {
                void api.invoke("tabs:create", {
                  url: "https://open.spotify.com",
                  focus: true,
                });
              }}
            >
              Open Web App
            </button>
            <button className="spotify-disconnect-btn" onClick={handleLogout}>
              Disconnect
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
