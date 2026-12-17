export type AgentSkillCategory =
  | "reading"
  | "research"
  | "automation"
  | "scripts"
  | "session";

export interface AgentSkillItem {
  id: string;
  command: string;
  name: string;
  category: AgentSkillCategory;
  description: string;
  usage: string;
  promptTemplate: string;
  modeHint?: "converse" | "research" | "automate";
  builtin: boolean;
  domain?: string;
  runCount?: number;
  kind?: "skill" | "script";
}

export const BUILTIN_AGENT_SKILLS: AgentSkillItem[] = [
  {
    id: "skill-summarize",
    command: "summarize",
    name: "Summarize Page",
    category: "reading",
    description: "Summarize the active tab into clear key takeaways, decisions, and links.",
    usage: "/summarize [optional focus]",
    modeHint: "research",
    builtin: true,
    promptTemplate:
      "Read the active tab thoroughly using tab_read or tab_read_markdown. Produce a crisp, structured summary highlighting main thesis, concrete facts/numbers, action items, and key links.",
  },
  {
    id: "skill-research",
    command: "research",
    name: "Deep Research",
    category: "research",
    description: "Search public sources, inspect top primary links across parallel subagents, and cite findings.",
    usage: "/research <topic or question>",
    modeHint: "research",
    builtin: true,
    promptTemplate:
      "Perform multi-source web research using web_search and fetch_content (or delegate_subagents when inspecting multiple independent sites). Cross-check claims from primary sources and present cited findings cleanly.",
  },
  {
    id: "skill-extract",
    command: "extract",
    name: "Extract Structured Data",
    category: "reading",
    description: "Pull tables, prices, contacts, dates, or specs from the active page or attachments.",
    usage: "/extract <what to extract>",
    modeHint: "research",
    builtin: true,
    promptTemplate:
      "Inspect the active tab (scrolling or paginating if needed via tab_scroll / tab_run) or attached files, and extract the requested entities cleanly into a Markdown table or structured JSON list with zero guessed values.",
  },
  {
    id: "skill-compare",
    command: "compare",
    name: "Compare Open Tabs",
    category: "research",
    description: "Compare open browser tabs side by side on features, pricing, and trade-offs.",
    usage: "/compare [criteria]",
    modeHint: "research",
    builtin: true,
    promptTemplate:
      "Inspect all relevant open web tabs (using delegate_subagents in parallel or tab_read per tab), compare them against consistent criteria, and return a clear decision table with trade-offs.",
  },
  {
    id: "skill-quiz",
    command: "quiz",
    name: "Fast Batch Quiz / MCQ",
    category: "automation",
    description: "Read questions and select answers quickly in a single batched tab_run / learned script.",
    usage: "/quiz [instructions]",
    modeHint: "automate",
    builtin: true,
    promptTemplate:
      "Inspect the quiz/form questions with tab_read, solve the questions accurately, and execute the selections cleanly in a fast batched tab_run step (scrolling if needed). Save a reusable workflow script via save_workflow_script if a similar multi-question pattern repeats.",
  },
  {
    id: "skill-automate",
    command: "automate",
    name: "Autopilot Workflow",
    category: "automation",
    description: "Execute multi-step browser actions carefully, pausing if login or CAPTCHA appears.",
    usage: "/automate <goal>",
    modeHint: "automate",
    builtin: true,
    promptTemplate:
      "Complete the requested multi-step browser workflow autonomously using tab_read, tab_click, tab_type, tab_edit_text, tab_scroll, and tab_run. Pause immediately via handoff tools if credentials, OTP, payment, or CAPTCHAs appear.",
  },
  {
    id: "skill-subagents",
    command: "subagents",
    name: "Parallel Subagents",
    category: "automation",
    description: "Split a broad multi-site task across independent parallel subagents simultaneously.",
    usage: "/subagents <multi-part goal>",
    modeHint: "automate",
    builtin: true,
    promptTemplate:
      "Decompose this goal into clean independent tracks and invoke delegate_subagents so multiple browser subagents run in parallel and merge verified results cleanly.",
  },
  {
    id: "skill-watch",
    command: "watch",
    name: "Watch Page or File",
    category: "automation",
    description: "Create a background task that monitors a URL or local path and alerts on changes.",
    usage: "/watch <url or instruction>",
    modeHint: "automate",
    builtin: true,
    promptTemplate:
      "Set up a persistent background watch using the task tool with a structured wake_check target (url_change or file_exists) and clear completion criteria.",
  },
  {
    id: "skill-translate",
    command: "translate",
    name: "Translate Content",
    category: "reading",
    description: "Translate the active page or selected text accurately into your target language.",
    usage: "/translate [language]",
    modeHint: "converse",
    builtin: true,
    promptTemplate:
      "Read the active tab or provided text and translate it faithfully into the requested target language (defaulting to natural English if omitted), preserving tone and key structure.",
  },
  {
    id: "skill-script",
    command: "script",
    name: "Save or Run Script",
    category: "scripts",
    description: "List, save, or replay fast learned browser automation scripts on the active site.",
    usage: "/script [name or goal]",
    modeHint: "automate",
    builtin: true,
    promptTemplate:
      "Check saved workflow scripts with list_workflow_scripts for the active domain. If a matching script fits, execute it via run_workflow_script; otherwise build a clean tab_run script and save it with save_workflow_script.",
  },
  {
    id: "skill-skills",
    command: "skills",
    name: "List Active Skills",
    category: "session",
    description: "Display all available slash commands, custom skills, and saved workflow scripts.",
    usage: "/skills",
    modeHint: "converse",
    builtin: true,
    promptTemplate: "",
  },
  {
    id: "skill-tasks",
    command: "tasks",
    name: "Inspect Tasks",
    category: "session",
    description: "Show running, queued, and sleeping background tasks in this thread.",
    usage: "/tasks",
    modeHint: "converse",
    builtin: true,
    promptTemplate: "",
  },
  {
    id: "skill-clear",
    command: "clear",
    name: "Clear Chat Thread",
    category: "session",
    description: "Reset the current conversation history and start fresh.",
    usage: "/clear",
    modeHint: "converse",
    builtin: true,
    promptTemplate: "",
  },
  {
    id: "skill-stop",
    command: "stop",
    name: "Stop Active Run",
    category: "session",
    description: "Immediately cancel the running agent turn and release browser control.",
    usage: "/stop",
    modeHint: "converse",
    builtin: true,
    promptTemplate: "",
  },
];

export interface SlashCommandMatch {
  start: number;
  end: number;
  query: string;
}

/**
 * Detects an active `/command` token at the start of the composer input
 * (or right after a newline/space when the user begins typing a command).
 */
export function detectSlashCommand(value: string, cursorPos: number): SlashCommandMatch | null {
  const safeCursor = Math.max(0, Math.min(cursorPos, value.length));
  const prefix = value.slice(0, safeCursor);
  const match = /(?:^|\s)\/([a-zA-Z0-9_-]{0,36})$/.exec(prefix);
  if (!match) return null;
  const full = match[0];
  const slashOffset = full.indexOf("/");
  const start = prefix.length - full.length + slashOffset;
  return {
    start,
    end: safeCursor,
    query: match[1] ?? "",
  };
}

export function applySlashCommand(
  value: string,
  match: SlashCommandMatch,
  command: string,
): { nextValue: string; nextCursor: number } {
  const normalized = command.replace(/^\/+/, "");
  const token = `/${normalized} `;
  const before = value.slice(0, match.start);
  const after = value.slice(match.end).replace(/^\s+/, "");
  const nextValue = `${before}${token}${after}`;
  return {
    nextValue,
    nextCursor: before.length + token.length,
  };
}

export interface ParsedSlashInvocation {
  command: string;
  args: string;
}

export function parseLeadingSlashCommand(rawPrompt: string): ParsedSlashInvocation | null {
  const trimmed = rawPrompt.trim();
  const m = /^\/([a-zA-Z0-9_-]{1,48})(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!m) return null;
  return {
    command: m[1]!.toLowerCase(),
    args: (m[2] ?? "").trim(),
  };
}

export function expandAgentSkillPrompt(
  skill: Pick<AgentSkillItem, "command" | "name" | "promptTemplate" | "kind" | "domain">,
  args: string,
): string {
  const cleanArgs = args.trim();
  if (skill.kind === "script") {
    return [
      `<agent_skill command="/${skill.command}" kind="workflow_script" name="${skill.name}" domain="${skill.domain ?? "*"}">`,
      `The owner invoked saved workflow script \`/${skill.command}\` (${skill.name}).`,
      `Execute it promptly using \`run_workflow_script({ name: "${skill.command}", tabId })\` on the active/target tab, verify the result, and summarize clearly.`,
      `</agent_skill>`,
      cleanArgs || `Run saved workflow script "${skill.name}" cleanly on the current page.`,
    ].join("\n\n");
  }

  return [
    `<agent_skill command="/${skill.command}" kind="skill" name="${skill.name}">`,
    skill.promptTemplate,
    `</agent_skill>`,
    cleanArgs || `Execute the /${skill.command} skill on the current context.`,
  ].join("\n\n");
}
