import React, { useMemo, useState } from "react";
import {
  presentationToMarkdown,
  presentationToSheetRows,
  type GenerativePresentation,
  type PresentationChartSpec,
  type PresentationListItem,
  type PresentationScheduleItem,
} from "../../shared/presentation";
import { IconExternalLink } from "./Icons";

const SERIES_PALETTE = ["#8b5cf6", "#10b981", "#3b82f6", "#f59e0b", "#ec4899"];

export const SvgDataChart: React.FC<{ chart: PresentationChartSpec }> = ({ chart }) => {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const labels = chart.xLabels ?? [];
  const series = chart.series ?? [];
  if (labels.length === 0 || series.length === 0) return null;

  const width = 460;
  const height = 185;
  const padLeft = 42;
  const padRight = 14;
  const padTop = 14;
  const padBottom = 30;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const allVals = series.flatMap((s) => s.values.filter((v) => Number.isFinite(v)));
  const rawMax = Math.max(1, ...allVals, 0);
  const rawMin = Math.min(0, ...allVals);
  const span = Math.max(1e-6, rawMax - rawMin);

  const yPos = (val: number) => padTop + plotH - ((val - rawMin) / span) * plotH;
  const stepX = labels.length > 1 ? plotW / (labels.length - 1) : plotW / 2;
  const bandW = plotW / Math.max(1, labels.length);
  const unitSuffix = chart.unit ? ` ${chart.unit}` : "";

  return (
    <div className="gcard-chart-wrap">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="gcard-chart-svg"
        role="img"
        aria-label="Generated data chart"
      >
        {[0, 0.5, 1].map((frac) => {
          const val = rawMin + span * frac;
          const y = yPos(val);
          return (
            <g key={frac}>
              <line
                x1={padLeft}
                y1={y}
                x2={width - padRight}
                y2={y}
                stroke="rgba(148, 163, 184, 0.2)"
                strokeDasharray="3 3"
              />
              <text
                x={padLeft - 6}
                y={y + 3}
                textAnchor="end"
                fontSize="9.5"
                fill="var(--text-muted, #94a3b8)"
              >
                {Number.isInteger(val) ? val : val.toFixed(1)}
              </text>
            </g>
          );
        })}

        {chart.chartKind === "bar" ? (
          labels.map((lbl, xIdx) => {
            const groupX = padLeft + xIdx * bandW;
            const innerW = bandW * 0.72;
            const barW = Math.max(6, innerW / series.length - 2);
            const startX = groupX + (bandW - barW * series.length - (series.length - 1) * 2) / 2;
            return (
              <g
                key={`${lbl}-${xIdx}`}
                onMouseEnter={() => setHoverIdx(xIdx)}
                onMouseLeave={() => setHoverIdx(null)}
              >
                {series.map((ser, sIdx) => {
                  const val = ser.values[xIdx] ?? 0;
                  const topY = yPos(Math.max(0, val));
                  const baseY = yPos(0);
                  const barH = Math.max(2, Math.abs(baseY - topY));
                  const color = ser.color || SERIES_PALETTE[sIdx % SERIES_PALETTE.length];
                  return (
                    <rect
                      key={ser.name}
                      x={startX + sIdx * (barW + 2)}
                      y={Math.min(topY, baseY)}
                      width={barW}
                      height={barH}
                      rx={3}
                      fill={color}
                      opacity={hoverIdx === null || hoverIdx === xIdx ? 0.92 : 0.45}
                    />
                  );
                })}
              </g>
            );
          })
        ) : (
          series.map((ser, sIdx) => {
            const color = ser.color || SERIES_PALETTE[sIdx % SERIES_PALETTE.length];
            const pts = labels.map((_, xIdx) => {
              const x = labels.length === 1 ? padLeft + plotW / 2 : padLeft + xIdx * stepX;
              const y = yPos(ser.values[xIdx] ?? 0);
              return { x, y };
            });
            const dLine = pts
              .map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
              .join(" ");
            const baseY = yPos(rawMin);
            const dArea = `${dLine} L ${pts[pts.length - 1]!.x.toFixed(1)} ${baseY.toFixed(1)} L ${pts[0]!.x.toFixed(1)} ${baseY.toFixed(1)} Z`;
            return (
              <g key={ser.name}>
                {chart.chartKind === "area" && (
                  <path d={dArea} fill={color} fillOpacity={0.18} />
                )}
                <path
                  d={dLine}
                  fill="none"
                  stroke={color}
                  strokeWidth={2.2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
                {pts.map((p, xIdx) => (
                  <circle
                    key={xIdx}
                    cx={p.x}
                    cy={p.y}
                    r={hoverIdx === xIdx ? 4.5 : 3}
                    fill={color}
                    onMouseEnter={() => setHoverIdx(xIdx)}
                    onMouseLeave={() => setHoverIdx(null)}
                  />
                ))}
              </g>
            );
          })
        )}

        {labels.map((lbl, xIdx) => {
          const x =
            chart.chartKind === "bar"
              ? padLeft + xIdx * bandW + bandW / 2
              : labels.length === 1
                ? padLeft + plotW / 2
                : padLeft + xIdx * stepX;
          return (
            <text
              key={`${lbl}-lbl-${xIdx}`}
              x={x}
              y={height - 9}
              textAnchor="middle"
              fontSize="9.5"
              fill="var(--text-muted, #94a3b8)"
            >
              {String(lbl).slice(0, 12)}
            </text>
          );
        })}
      </svg>

      <div className="gcard-chart-legend">
        <div className="gcard-chart-series-list">
          {series.map((ser, sIdx) => (
            <span key={ser.name} className="gcard-chart-legend-item">
              <span
                className="gcard-chart-swatch"
                style={{ backgroundColor: ser.color || SERIES_PALETTE[sIdx % SERIES_PALETTE.length] }}
              />
              <span>{ser.name}</span>
            </span>
          ))}
        </div>
        {hoverIdx !== null && labels[hoverIdx] !== undefined && (
          <span className="gcard-chart-readout">
            {labels[hoverIdx]}:{" "}
            {series
              .map((s) => `${s.name} ${s.values[hoverIdx] ?? 0}${unitSuffix}`)
              .join(" · ")}
          </span>
        )}
      </div>
    </div>
  );
};

export const GenerativeCardView: React.FC<{
  card: GenerativePresentation;
  onFocusTab?: (tabId?: string, url?: string) => void;
}> = ({ card, onFocusTab }) => {
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortAsc, setSortAsc] = useState(true);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const sortedCompareRows = useMemo(() => {
    const rows = [...(card.rows ?? [])];
    if (sortCol === null) return rows;
    return rows.sort((a, b) => {
      const av = String(a[sortCol] ?? "");
      const bv = String(b[sortCol] ?? "");
      const an = Number(av.replace(/[^0-9.-]/g, ""));
      const bn = Number(bv.replace(/[^0-9.-]/g, ""));
      if (!Number.isNaN(an) && !Number.isNaN(bn) && /\d/.test(av) && /\d/.test(bv)) {
        return sortAsc ? an - bn : bn - an;
      }
      return sortAsc ? av.localeCompare(bv) : bv.localeCompare(av);
    });
  }, [card.rows, sortCol, sortAsc]);

  const handleSaveCard = async (kind: "markdown" | "xlsx") => {
    const api = typeof window !== "undefined" ? window.browzzerAPI : undefined;
    const baseSlug =
      card.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 36) || "card_export";
    if (!api) return;
    try {
      const payload =
        kind === "xlsx"
          ? (() => {
              const sheet = presentationToSheetRows(card);
              return {
                kind: "xlsx" as const,
                fileName: `${baseSlug}.xlsx`,
                title: card.title,
                sheets: [{ name: sheet.sheetName, rows: sheet.rows }],
              };
            })()
          : {
              kind: "markdown" as const,
              fileName: `${baseSlug}.md`,
              title: card.title,
              content: presentationToMarkdown(card),
            };
      const res = (await api.invoke("reader:create-file", payload)) as {
        previewUrl?: string;
        filePath?: string;
      };
      setSavedNotice(kind === "xlsx" ? "Saved .xlsx" : "Saved .md");
      window.setTimeout(() => setSavedNotice(null), 2200);
      if (res?.previewUrl) {
        await api.invoke("tabs:create", { url: res.previewUrl, focus: true });
      }
    } catch {
      setSavedNotice("Save failed");
      window.setTimeout(() => setSavedNotice(null), 2000);
    }
  };

  return (
    <div className={`gcard-root type-${card.type}`}>
      <div className="gcard-header">
        <div className="gcard-title-group">
          <strong className="gcard-title">{card.title}</strong>
          {card.subtitle && <span className="gcard-subtitle">{card.subtitle}</span>}
        </div>
        {card.badge && <span className="gcard-badge">{card.badge}</span>}
      </div>

      {card.type === "compare" && card.columns && (
        <div className="gcard-table-scroll">
          <table className="gcard-table">
            <thead>
              <tr>
                {card.columns.map((col, idx) => (
                  <th
                    key={idx}
                    onClick={() => {
                      if (sortCol === idx) setSortAsc((v) => !v);
                      else {
                        setSortCol(idx);
                        setSortAsc(true);
                      }
                    }}
                  >
                    {col} {sortCol === idx ? (sortAsc ? "↑" : "↓") : ""}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {sortedCompareRows.map((row, rIdx) => (
                <tr key={rIdx} className={card.highlightRowIndex === rIdx ? "is-highlighted" : undefined}>
                  {card.columns!.map((_, cIdx) => (
                    <td key={cIdx}>{String(row[cIdx] ?? "")}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {card.type === "facts" && (
        <div className="gcard-facts-body">
          {card.stats && card.stats.length > 0 && (
            <div className="gcard-kpi-grid">
              {card.stats.map((st, idx) => (
                <div key={idx} className="gcard-kpi-tile">
                  <span className="gcard-kpi-label">{st.label}</span>
                  <strong className="gcard-kpi-value">{st.value}</strong>
                  {st.delta && (
                    <span className={`gcard-kpi-delta trend-${st.trend ?? "flat"}`}>
                      {st.delta}
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
          {card.chart && <SvgDataChart chart={card.chart} />}
          {card.items && card.items.length > 0 && (
            <div className="gcard-fact-rows">
              {card.items.map((it, idx) => (
                <div key={idx} className="gcard-fact-row">
                  <span className="gcard-fact-k">{String(it.label ?? it.title ?? "")}</span>
                  <strong className="gcard-fact-v">{String(it.value ?? it.subtitle ?? "")}</strong>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {card.type === "chart" && card.xLabels && card.series && (
        <SvgDataChart
          chart={{
            chartKind: card.chartKind ?? "bar",
            xLabels: card.xLabels,
            series: card.series,
            unit: card.unit,
          }}
        />
      )}

      {card.type === "flights" && card.options && (
        <div className="gcard-list-stack">
          {card.options.map((opt, idx) => (
            <div key={idx} className="gcard-flight-row">
              <div className="gcard-flight-airline">
                <strong>{opt.airline}</strong>
                {opt.flightNumber && <span>{opt.flightNumber}</span>}
                {opt.badge && <span className="gcard-badge">{opt.badge}</span>}
              </div>
              <div className="gcard-flight-route">
                <span>{opt.depart}</span>
                <span className="gcard-flight-line">
                  {opt.duration || "—"} {opt.stops ? `· ${opt.stops}` : ""}
                </span>
                <span>{opt.arrive}</span>
              </div>
              <div className="gcard-flight-right">
                <strong className="gcard-flight-price">{opt.price}</strong>
                {opt.url && onFocusTab && (
                  <button
                    type="button"
                    className="gcard-action-btn"
                    onClick={() => onFocusTab(undefined, opt.url)}
                  >
                    <span>Open</span>
                    <IconExternalLink size={11} />
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {card.type === "items" && card.items && (
        <div className="gcard-list-stack">
          {card.items.map((raw, idx) => {
            const it = raw as unknown as PresentationListItem;
            return (
              <div key={idx} className="gcard-item-row">
                <div className="gcard-item-main">
                  <div className="gcard-item-top">
                    <strong>{it.title ?? "Item"}</strong>
                    {it.badge && <span className="gcard-badge">{it.badge}</span>}
                  </div>
                  {it.subtitle && <div className="gcard-item-sub">{it.subtitle}</div>}
                  {it.meta && it.meta.length > 0 && (
                    <div className="gcard-meta-pills">
                      {it.meta.map((m, mIdx) => (
                        <span key={mIdx} className="gcard-meta-pill">
                          {m}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
                <div className="gcard-item-right">
                  {it.price && <strong className="gcard-flight-price">{it.price}</strong>}
                  {it.url && onFocusTab && (
                    <button
                      type="button"
                      className="gcard-action-btn"
                      onClick={() => onFocusTab(undefined, it.url)}
                    >
                      <IconExternalLink size={11} />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {card.type === "schedule" && card.items && (
        <div className="gcard-list-stack">
          {card.items.map((raw, idx) => {
            const it = raw as unknown as PresentationScheduleItem;
            return (
              <div key={idx} className="gcard-schedule-row">
                <span className="gcard-schedule-time">{it.time}</span>
                <div className="gcard-schedule-body">
                  <strong>{it.title}</strong>
                  {it.detail && <span>{it.detail}</span>}
                </div>
                {(it.status || it.tag) && <span className="gcard-badge">{it.status || it.tag}</span>}
              </div>
            );
          })}
        </div>
      )}

      {card.type === "draft" && (
        <div className="gcard-draft-body">
          {card.to && (
            <div className="gcard-draft-line">
              <span>To:</span> <strong>{card.to}</strong>
            </div>
          )}
          {card.subject && (
            <div className="gcard-draft-line">
              <span>Subject:</span> <strong>{card.subject}</strong>
            </div>
          )}
          <div className="gcard-draft-text">{card.body}</div>
        </div>
      )}

      <div className="gcard-footer">
        <button
          type="button"
          className="gcard-export-btn"
          onClick={() => void handleSaveCard("markdown")}
        >
          Save .md
        </button>
        <button
          type="button"
          className="gcard-export-btn"
          onClick={() => void handleSaveCard("xlsx")}
        >
          Save .xlsx
        </button>
        <button
          type="button"
          className="gcard-export-btn"
          onClick={() => {
            void navigator.clipboard?.writeText(presentationToMarkdown(card)).then(() => {
              setSavedNotice("Copied");
              window.setTimeout(() => setSavedNotice(null), 1500);
            });
          }}
        >
          Copy Markdown
        </button>
        {savedNotice && <span className="gcard-save-toast">{savedNotice}</span>}
      </div>
    </div>
  );
};
