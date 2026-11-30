import React from "react";
import type { SearchSuggestionItem } from "../../shared/searchSuggestions";
import { IconHistory, IconSearch, IconStar, SiteLogo } from "./Icons";

const KIND_BADGE_LABEL: Record<SearchSuggestionItem["kind"], string> = {
  tab: "Switch Tab",
  query: "Searched",
  history: "History",
  bookmark: "Bookmark",
  search: "Search",
};

interface SuggestionListProps {
  items: SearchSuggestionItem[];
  selectedIndex: number;
  onSelect: (item: SearchSuggestionItem) => void;
}

export const SuggestionList: React.FC<SuggestionListProps> = ({
  items,
  selectedIndex,
  onSelect,
}) => {
  if (items.length === 0) return null;

  return (
    <>
      {items.map((item, idx) => (
        <button
          key={item.id}
          type="button"
          className={`suggest-item ${idx === selectedIndex ? "selected" : ""}`}
          onMouseDown={(e) => {
            e.preventDefault();
            onSelect(item);
          }}
        >
          <span className="suggest-icon">
            {item.kind === "query" ? (
              <IconHistory size={14} />
            ) : item.kind === "search" ? (
              <IconSearch size={13} />
            ) : item.kind === "bookmark" && !item.targetUrl ? (
              <IconStar size={14} filled />
            ) : (
              <SiteLogo faviconUrl={item.faviconUrl} pageUrl={item.targetUrl} size={15} />
            )}
          </span>
          <span className="suggest-main">
            <span className="suggest-label">{item.label}</span>
            {item.subtitle && <span className="suggest-sub">{item.subtitle}</span>}
          </span>
          <span className={`suggest-kind kind-${item.kind}`}>{KIND_BADGE_LABEL[item.kind]}</span>
        </button>
      ))}
    </>
  );
};
