import React from "react";
import type { SmtcState } from "../../shared/types";
import {
  IconClose,
  IconMediaGrid,
  IconMusic,
  IconPause,
  IconPlay,
  IconSkipBack,
  IconSkipForward,
} from "./Icons";

const api = window.browzzerAPI;

interface SmtcControllerProps {
  smtcState: SmtcState;
  onClose: () => void;
}

function getAppLabel(appId: string): { label: string; color: string } {
  const id = appId.toLowerCase();
  if (id.includes("spotify")) return { label: "Spotify", color: "#1ed760" };
  if (id.includes("youtube") || id.includes("chrome") || id.includes("msedge"))
    return { label: "Browser", color: "#ff0000" };
  if (id.includes("groove") || id.includes("media")) return { label: "Media", color: "#0078d4" };
  if (id.includes("vlc")) return { label: "VLC", color: "#ff8800" };
  if (id.includes("foobar")) return { label: "foobar", color: "#aaaaaa" };
  if (id.includes("musicbee")) return { label: "MusicBee", color: "#6e44ff" };
  return { label: "Media", color: "#888" };
}

function formatMs(ms: number): string {
  if (!ms || ms <= 0) return "0:00";
  const totalSec = Math.floor(ms / 1000);
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}:${sec.toString().padStart(2, "0")}`;
}

export const SmtcController: React.FC<SmtcControllerProps> = React.memo(({ smtcState, onClose }) => {
  const hasSession = smtcState.status !== "NoSession" && smtcState.status !== "Error";
  const isPlaying = smtcState.status === "Playing";
  const progress =
    smtcState.durationMs > 0
      ? Math.min(100, (smtcState.positionMs / smtcState.durationMs) * 100)
      : 0;
  const appMeta = getAppLabel(smtcState.appId);

  return (
    <div className="smtc-drawer" role="dialog" aria-label="Windows Media Controller">
      <div className="smtc-header">
        <span className="smtc-title-label">
          <span className="smtc-win-icon">
            <IconMediaGrid size={13} />
          </span>
          Windows Media
        </span>
        {hasSession && (
          <span className="smtc-app-badge" style={{ color: appMeta.color }}>
            {appMeta.label}
          </span>
        )}
        <button className="smtc-close-btn" onClick={onClose} title="Close">
          <IconClose size={12} />
        </button>
      </div>

      {!hasSession ? (
        <div className="smtc-no-session">
          <div className="smtc-no-session-icon">
            <IconMusic size={26} />
          </div>
          <p>No media playing</p>
          <p className="smtc-hint">Start playing something in Spotify, Groove, VLC, or any Windows media app</p>
        </div>
      ) : (
        <div className="smtc-player">
          <div className="smtc-track-info">
            <div className="smtc-track-name" title={smtcState.title}>
              {smtcState.title || "Unknown Track"}
            </div>
            <div className="smtc-track-artist">
              {smtcState.artist || smtcState.album || "Unknown Artist"}
            </div>
          </div>

          <div className="smtc-progress-wrap">
            <div className="smtc-progress-bar">
              <div
                className="smtc-progress-fill"
                style={{ width: `${progress}%` }}
              />
            </div>
            <div className="smtc-progress-times">
              <span>{formatMs(smtcState.positionMs)}</span>
              <span>{formatMs(smtcState.durationMs)}</span>
            </div>
          </div>

          <div className="smtc-controls">
            <button
              className="smtc-ctrl-btn"
              title="Previous Track"
              onClick={() => void api.invoke("smtc:prev", {})}
            >
              <IconSkipBack size={14} />
            </button>
            <button
              className={`smtc-ctrl-btn smtc-play-btn ${isPlaying ? "playing" : ""}`}
              title={isPlaying ? "Pause" : "Play"}
              onClick={() => void api.invoke("smtc:play-pause", {})}
            >
              {isPlaying ? <IconPause size={16} /> : <IconPlay size={16} />}
            </button>
            <button
              className="smtc-ctrl-btn"
              title="Next Track"
              onClick={() => void api.invoke("smtc:next", {})}
            >
              <IconSkipForward size={14} />
            </button>
          </div>
        </div>
      )}

      <div className="smtc-footer">
        <span className="smtc-footer-note">Controls any Windows media app via OS</span>
      </div>
    </div>
  );
});
