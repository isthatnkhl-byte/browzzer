import React from "react";
import type { TabSnapshot } from "../../shared/types";
import { SiteLogo } from "./Icons";

export interface RectPct {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface SnapDropTarget {
  id: string;
  label: string;
  targetSlot?: number;
  position?: "left" | "right" | "top" | "bottom";
  rectPct: RectPct;
}

export function computeSnapTargets(
  groupedCount: number,
  isReplacingExistingInGroup: boolean,
): SnapDropTarget[] {
  if (isReplacingExistingInGroup && groupedCount >= 2) {
    if (groupedCount === 2) {
      return [
        { id: "slot-0", label: "Move to Left", targetSlot: 0, rectPct: { left: 2, top: 2, width: 47, height: 96 } },
        { id: "slot-1", label: "Move to Right", targetSlot: 1, rectPct: { left: 51, top: 2, width: 47, height: 96 } },
      ];
    }
    if (groupedCount === 3) {
      return [
        { id: "slot-0", label: "Move to Primary", targetSlot: 0, rectPct: { left: 2, top: 2, width: 47, height: 96 } },
        { id: "slot-1", label: "Move to Top-Right", targetSlot: 1, rectPct: { left: 51, top: 2, width: 47, height: 47 } },
        { id: "slot-2", label: "Move to Bottom-Right", targetSlot: 2, rectPct: { left: 51, top: 51, width: 47, height: 47 } },
      ];
    }
    return [
      { id: "slot-0", label: "Move Top-Left", targetSlot: 0, rectPct: { left: 2, top: 2, width: 47, height: 47 } },
      { id: "slot-1", label: "Move Top-Right", targetSlot: 1, rectPct: { left: 51, top: 2, width: 47, height: 47 } },
      { id: "slot-2", label: "Move Bottom-Left", targetSlot: 2, rectPct: { left: 2, top: 51, width: 47, height: 47 } },
      { id: "slot-3", label: "Move Bottom-Right", targetSlot: 3, rectPct: { left: 51, top: 51, width: 47, height: 47 } },
    ];
  }

  // When only 1 tab is currently open, ONLY show a clean 2-window Left / Right layout
  if (groupedCount <= 1) {
    return [
      { id: "snap-left", label: "Place on Left", position: "left", rectPct: { left: 2, top: 2, width: 47, height: 96 } },
      { id: "snap-right", label: "Place on Right", position: "right", rectPct: { left: 51, top: 2, width: 47, height: 96 } },
    ];
  }

  if (groupedCount === 2) {
    return [
      { id: "add-left", label: "Add Left", position: "left", targetSlot: 0, rectPct: { left: 2, top: 2, width: 47, height: 96 } },
      { id: "add-right-top", label: "Add Top-Right", position: "right", targetSlot: 1, rectPct: { left: 51, top: 2, width: 47, height: 47 } },
      { id: "add-right-bottom", label: "Add Bottom-Right", position: "right", targetSlot: 2, rectPct: { left: 51, top: 51, width: 47, height: 47 } },
    ];
  }

  if (groupedCount === 3) {
    return [
      { id: "replace-0", label: "Replace Primary", targetSlot: 0, rectPct: { left: 2, top: 2, width: 47, height: 47 } },
      { id: "add-4th", label: "Add 4th Pane", position: "bottom", rectPct: { left: 2, top: 51, width: 47, height: 47 } },
      { id: "replace-1", label: "Replace Top-Right", targetSlot: 1, rectPct: { left: 51, top: 2, width: 47, height: 47 } },
      { id: "replace-2", label: "Replace Bottom-Right", targetSlot: 2, rectPct: { left: 51, top: 51, width: 47, height: 47 } },
    ];
  }

  return [
    { id: "replace-0", label: "Replace Top-Left", targetSlot: 0, rectPct: { left: 2, top: 2, width: 47, height: 47 } },
    { id: "replace-1", label: "Replace Top-Right", targetSlot: 1, rectPct: { left: 51, top: 2, width: 47, height: 47 } },
    { id: "replace-2", label: "Replace Bottom-Left", targetSlot: 2, rectPct: { left: 2, top: 51, width: 47, height: 47 } },
    { id: "replace-3", label: "Replace Bottom-Right", targetSlot: 3, rectPct: { left: 51, top: 51, width: 47, height: 47 } },
  ];
}

/**
 * Computes where each existing visible tab card should smoothly animate to
 * based on the currently hovered snap target.
 */
function computeExistingPreviewRects(
  visibleTabs: TabSnapshot[],
  draggedTabId: string,
  hoveredTarget: SnapDropTarget | null,
): Array<{ tab: TabSnapshot; rect: RectPct; dimmed?: boolean }> {
  const count = visibleTabs.length;
  if (count === 0) return [];

  // 1 tab currently open -> shrinks smoothly to opposite side when hovering Left/Right
  if (count === 1) {
    const tab = visibleTabs[0];
    if (hoveredTarget?.id === "snap-left") {
      return [{ tab, rect: { left: 51, top: 2, width: 47, height: 96 } }];
    }
    if (hoveredTarget?.id === "snap-right") {
      return [{ tab, rect: { left: 2, top: 2, width: 47, height: 96 } }];
    }
    return [{ tab, rect: { left: 2, top: 2, width: 96, height: 96 } }];
  }

  // 2 tabs currently open
  if (count === 2) {
    const [t0, t1] = visibleTabs;
    const isSwap = visibleTabs.some((t) => t.id === draggedTabId);
    if (isSwap) {
      if (hoveredTarget?.targetSlot === 0 && draggedTabId === t1.id) {
        return [
          { tab: t0, rect: { left: 51, top: 2, width: 47, height: 96 } },
          { tab: t1, rect: { left: 2, top: 2, width: 47, height: 96 } },
        ];
      }
      if (hoveredTarget?.targetSlot === 1 && draggedTabId === t0.id) {
        return [
          { tab: t0, rect: { left: 51, top: 2, width: 47, height: 96 } },
          { tab: t1, rect: { left: 2, top: 2, width: 47, height: 96 } },
        ];
      }
      return [
        { tab: t0, rect: { left: 2, top: 2, width: 47, height: 96 } },
        { tab: t1, rect: { left: 51, top: 2, width: 47, height: 96 } },
      ];
    }

    if (hoveredTarget?.id === "add-left") {
      return [
        { tab: t0, rect: { left: 51, top: 2, width: 47, height: 47 } },
        { tab: t1, rect: { left: 51, top: 51, width: 47, height: 47 } },
      ];
    }
    if (hoveredTarget?.id === "add-right-top") {
      return [
        { tab: t0, rect: { left: 2, top: 2, width: 47, height: 96 } },
        { tab: t1, rect: { left: 51, top: 51, width: 47, height: 47 } },
      ];
    }
    if (hoveredTarget?.id === "add-right-bottom") {
      return [
        { tab: t0, rect: { left: 2, top: 2, width: 47, height: 96 } },
        { tab: t1, rect: { left: 51, top: 2, width: 47, height: 47 } },
      ];
    }
    return [
      { tab: t0, rect: { left: 2, top: 2, width: 47, height: 96 } },
      { tab: t1, rect: { left: 51, top: 2, width: 47, height: 96 } },
    ];
  }

  // 3 tabs currently open
  if (count === 3) {
    const [t0, t1, t2] = visibleTabs;
    const baseRects: RectPct[] = [
      { left: 2, top: 2, width: 47, height: 96 },
      { left: 51, top: 2, width: 47, height: 47 },
      { left: 51, top: 51, width: 47, height: 47 },
    ];
    if (hoveredTarget?.id === "add-4th") {
      // Primary shrinks to top-left so 4th pane fits bottom-left
      return [
        { tab: t0, rect: { left: 2, top: 2, width: 47, height: 47 } },
        { tab: t1, rect: baseRects[1] },
        { tab: t2, rect: baseRects[2] },
      ];
    }
    return [
      { tab: t0, rect: baseRects[0], dimmed: hoveredTarget?.targetSlot === 0 },
      { tab: t1, rect: baseRects[1], dimmed: hoveredTarget?.targetSlot === 1 },
      { tab: t2, rect: baseRects[2], dimmed: hoveredTarget?.targetSlot === 2 },
    ];
  }

  // 4 tabs currently open
  const gridRects: RectPct[] = [
    { left: 2, top: 2, width: 47, height: 47 },
    { left: 51, top: 2, width: 47, height: 47 },
    { left: 2, top: 51, width: 47, height: 47 },
    { left: 51, top: 51, width: 47, height: 47 },
  ];
  return visibleTabs.slice(0, 4).map((tab, idx) => ({
    tab,
    rect: gridRects[idx],
    dimmed: hoveredTarget?.targetSlot === idx,
  }));
}

interface GroupedTabsOverlayProps {
  draggedTab: TabSnapshot;
  visibleTabs: TabSnapshot[];
  thumbnails: Record<string, string>;
  targets: SnapDropTarget[];
  hoveredTargetId: string | null;
}

export const GroupedTabsOverlay: React.FC<GroupedTabsOverlayProps> = React.memo(({
  draggedTab,
  visibleTabs,
  thumbnails,
  targets,
  hoveredTargetId,
}) => {
  const activeTarget = targets.find((t) => t.id === hoveredTargetId) ?? null;
  const previewCards = computeExistingPreviewRects(
    visibleTabs,
    draggedTab.id,
    activeTarget,
  );

  return (
    <div className="snap-overlay" aria-label="Grouped Tabs Snap Overlay">
      {/* Existing visible tabs as static website images that smoothly shrink/reposition */}
      <div className="snap-preview-stage">
        {previewCards.map(({ tab, rect, dimmed }) => (
          <div
            key={tab.id}
            className={`snap-bg-card animated ${dimmed ? "dimmed" : ""}`}
            style={{
              left: `${rect.left}%`,
              top: `${rect.top}%`,
              width: `${rect.width}%`,
              height: `${rect.height}%`,
            }}
          >
            <div className="snap-card-bar">
              <SiteLogo faviconUrl={tab.faviconUrl} pageUrl={tab.url} size={12} />
              <span>{tab.title || tab.url}</span>
            </div>
            {thumbnails[tab.id] ? (
              <img src={thumbnails[tab.id]} alt="" className="snap-bg-img" draggable={false} />
            ) : (
              <div className="snap-bg-placeholder">
                <SiteLogo faviconUrl={tab.faviconUrl} pageUrl={tab.url} size={28} />
                <span>{tab.title || tab.url}</span>
              </div>
            )}
          </div>
        ))}
      </div>

      {/* Animated Snap Zones */}
      <div className="snap-zones-layer">
        {targets.map((target) => {
          const isHovered = target.id === hoveredTargetId;
          return (
            <div
              key={target.id}
              className={`snap-zone-box ${isHovered ? "hovered" : ""}`}
              style={{
                left: `${target.rectPct.left}%`,
                top: `${target.rectPct.top}%`,
                width: `${target.rectPct.width}%`,
                height: `${target.rectPct.height}%`,
              }}
            >
              <div className="snap-zone-pill">
                <span>{target.label}</span>
              </div>
            </div>
          );
        })}
      </div>

      {/* Top instruction banner */}
      <div className="snap-banner">
        <SiteLogo faviconUrl={draggedTab.faviconUrl} pageUrl={draggedTab.url} size={14} />
        <span>
          {activeTarget
            ? `Release to ${activeTarget.label}`
            : visibleTabs.length <= 1
              ? `Drop Left or Right to group with "${draggedTab.title || draggedTab.url}"`
              : `Drop "${draggedTab.title || draggedTab.url}" into a zone`}
        </span>
      </div>
    </div>
  );
});
