export interface PresentationStatItem {
  label: string;
  value: string;
  delta?: string;
  trend?: "up" | "down" | "flat";
  color?: string;
}

export interface PresentationChartSeries {
  name: string;
  color?: string;
  values: number[];
}

export interface PresentationChartSpec {
  chartKind: "bar" | "line" | "area";
  xLabels: string[];
  series: PresentationChartSeries[];
  unit?: string;
}

export interface PresentationFlightOption {
  airline: string;
  flightNumber?: string;
  depart: string;
  arrive: string;
  duration?: string;
  stops?: string;
  price: string;
  badge?: string;
  url?: string;
}

export interface PresentationListItem {
  title: string;
  subtitle?: string;
  price?: string;
  badge?: string;
  meta?: string[];
  url?: string;
}

export interface PresentationScheduleItem {
  time: string;
  title: string;
  detail?: string;
  status?: string;
  tag?: string;
}

export interface GenerativePresentation {
  version: 1;
  type: "compare" | "facts" | "chart" | "flights" | "items" | "schedule" | "draft";
  title: string;
  subtitle?: string;
  badge?: string;
  // compare
  columns?: string[];
  rows?: Array<Array<string | number>>;
  highlightRowIndex?: number;
  // facts
  stats?: PresentationStatItem[];
  chart?: PresentationChartSpec;
  // chart
  chartKind?: "bar" | "line" | "area";
  xLabels?: string[];
  series?: PresentationChartSeries[];
  unit?: string;
  // flights
  currency?: string;
  options?: PresentationFlightOption[];
  // items & schedule (shared `items` key validated cleanly)
  items?: Array<Record<string, unknown>>;
  // draft
  to?: string;
  subject?: string;
  body?: string;
}

export function presentationToMarkdown(card: GenerativePresentation): string {
  const lines: string[] = [`# ${card.title}`];
  if (card.subtitle) lines.push(`*${card.subtitle}*`);
  lines.push("");

  if (card.type === "compare" && card.columns?.length) {
    lines.push(`| ${card.columns.join(" | ")} |`);
    lines.push(`| ${card.columns.map(() => "---").join(" | ")} |`);
    for (const r of card.rows ?? []) {
      lines.push(`| ${card.columns.map((_, i) => String(r[i] ?? "")).join(" | ")} |`);
    }
    lines.push("");
  } else if (card.type === "facts") {
    if (card.stats?.length) {
      lines.push("| Metric | Value | Change |", "| --- | --- | --- |");
      for (const st of card.stats) {
        lines.push(`| ${st.label} | **${st.value}** | ${st.delta ?? "—"} |`);
      }
      lines.push("");
    }
    if (card.items?.length) {
      for (const it of card.items) {
        const lbl = String(it.label ?? it.title ?? "");
        const val = String(it.value ?? it.subtitle ?? "");
        lines.push(`- **${lbl}**: ${val}`);
      }
      lines.push("");
    }
  } else if (card.type === "chart" && card.xLabels?.length && card.series?.length) {
    lines.push(`| Category | ${card.series.map((s) => s.name).join(" | ")} |`);
    lines.push(`| --- | ${card.series.map(() => "---").join(" | ")} |`);
    card.xLabels.forEach((lbl, idx) => {
      lines.push(
        `| ${lbl} | ${card.series!.map((s) => String(s.values[idx] ?? "")).join(" | ")} |`,
      );
    });
    lines.push("");
  } else if (card.type === "flights" && card.options?.length) {
    lines.push("| Airline | Depart | Arrive | Duration | Stops | Price |");
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const opt of card.options) {
      lines.push(
        `| ${opt.airline}${opt.flightNumber ? ` (${opt.flightNumber})` : ""} | ${opt.depart} | ${opt.arrive} | ${opt.duration ?? ""} | ${opt.stops ?? ""} | **${opt.price}** |`,
      );
    }
    lines.push("");
  } else if (card.type === "items" && card.items?.length) {
    for (const raw of card.items) {
      const it = raw as unknown as PresentationListItem;
      lines.push(
        `- **${it.title ?? "Item"}**${it.price ? ` — ${it.price}` : ""}${it.subtitle ? `: ${it.subtitle}` : ""}${it.url ? ` (${it.url})` : ""}`,
      );
    }
    lines.push("");
  } else if (card.type === "schedule" && card.items?.length) {
    lines.push("| Time | Event | Details | Status |");
    lines.push("| --- | --- | --- | --- |");
    for (const raw of card.items) {
      const it = raw as unknown as PresentationScheduleItem;
      lines.push(`| ${it.time ?? ""} | ${it.title ?? ""} | ${it.detail ?? ""} | ${it.status ?? ""} |`);
    }
    lines.push("");
  } else if (card.type === "draft") {
    if (card.to) lines.push(`**To:** ${card.to}`);
    if (card.subject) lines.push(`**Subject:** ${card.subject}`);
    lines.push("", card.body ?? "");
  }

  return lines.join("\n").trim();
}

export function presentationToSheetRows(
  card: GenerativePresentation,
): { sheetName: string; rows: Array<Array<string | number>> } {
  const sheetName = card.title.replace(/[\\/?*[\]:]/g, " ").trim().slice(0, 28) || "Data";

  if (card.type === "compare" && card.columns?.length) {
    return {
      sheetName,
      rows: [
        card.columns,
        ...(card.rows ?? []).map((r) => card.columns!.map((_, i) => r[i] ?? "")),
      ],
    };
  }
  if (card.type === "chart" && card.xLabels?.length && card.series?.length) {
    return {
      sheetName,
      rows: [
        ["Category", ...card.series.map((s) => s.name)],
        ...card.xLabels.map((lbl, idx) => [lbl, ...card.series!.map((s) => s.values[idx] ?? 0)]),
      ],
    };
  }
  if (card.type === "flights" && card.options?.length) {
    return {
      sheetName,
      rows: [
        ["Airline", "Flight", "Depart", "Arrive", "Duration", "Stops", "Price", "Link"],
        ...card.options.map((o) => [
          o.airline,
          o.flightNumber ?? "",
          o.depart,
          o.arrive,
          o.duration ?? "",
          o.stops ?? "",
          o.price,
          o.url ?? "",
        ]),
      ],
    };
  }
  if (card.type === "facts") {
    if (card.stats?.length) {
      return {
        sheetName,
        rows: [
          ["Metric", "Value", "Delta"],
          ...card.stats.map((s) => [s.label, s.value, s.delta ?? ""]),
        ],
      };
    }
    return {
      sheetName,
      rows: [
        ["Label", "Value"],
        ...(card.items ?? []).map((it) => [
          String(it.label ?? it.title ?? ""),
          String(it.value ?? it.subtitle ?? ""),
        ]),
      ],
    };
  }
  if (card.type === "items" && card.items?.length) {
    return {
      sheetName,
      rows: [
        ["Title", "Price", "Details", "Badge", "URL"],
        ...card.items.map((raw) => {
          const it = raw as unknown as PresentationListItem;
          return [
            it.title ?? "",
            it.price ?? "",
            it.subtitle ?? (it.meta ?? []).join(", "),
            it.badge ?? "",
            it.url ?? "",
          ];
        }),
      ],
    };
  }
  if (card.type === "schedule" && card.items?.length) {
    return {
      sheetName,
      rows: [
        ["Time", "Title", "Details", "Status"],
        ...card.items.map((raw) => {
          const it = raw as unknown as PresentationScheduleItem;
          return [it.time ?? "", it.title ?? "", it.detail ?? "", it.status ?? ""];
        }),
      ],
    };
  }
  return {
    sheetName,
    rows: [
      ["Title", "Content"],
      [card.title, card.body ?? card.subtitle ?? ""],
    ],
  };
}
