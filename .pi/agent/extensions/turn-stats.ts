// Per-turn timing for model evaluation: wall time from prompt to idle, model
// time, tool time, output throughput.
//
// Numbers come from what pi already records per message: AssistantMessage
// .durationMs (request start -> response end, monotonic clock) and
// ToolResultMessage.durationMs. Each finished turn is persisted with
// pi.appendEntry(), which never reaches the model, so the transcript keeps a
// line per turn and any session file can be read with jq:
//   jq 'select(.customType == "turn-stats")' <session>.jsonl
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const ENTRY_TYPE = "turn-stats";
const STATUS_KEY = "turn-stats";

interface Report {
  startedAt: number;
  wallMs: number;
  genMs: number;
  toolMs: number;
  requests: number;
  outTok: number;
  promptTok: number;
  reasoningTok: number;
  toolCalls: number;
  aborted: boolean;
  provider: string | null;
  model: string | null;
}

interface Acc {
  start: number;
  startedAt: number;
  genMs: number;
  toolMs: number;
  requests: number;
  outTok: number;
  promptTok: number;
  reasoningTok: number;
  toolCalls: number;
  provider: string | null;
  model: string | null;
}

const fmtMs = (ms: number) =>
  ms < 1000 ? `${Math.round(ms)}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${(ms / 60_000).toFixed(1)}m`;

const fmtTok = (n: number) =>
  n < 1000 ? String(n) : n < 1_000_000 ? `${(n / 1000).toFixed(1)}k` : `${(n / 1_000_000).toFixed(2)}M`;

const rate = (r: { outTok: number; genMs: number }) => (r.genMs > 0 ? r.outTok / (r.genMs / 1000) : 0);

const shortModel = (r: Report) => r.model ?? "-";

const clock = (ms: number) => new Date(ms).toTimeString().slice(0, 8);

export function summarize(entries: Report[]) {
  const total = entries.reduce(
    (acc, r) => {
      acc.wallMs += r.wallMs;
      acc.genMs += r.genMs;
      acc.toolMs += r.toolMs;
      acc.requests += r.requests;
      acc.outTok += r.outTok;
      acc.promptTok += r.promptTok;
      acc.reasoningTok += r.reasoningTok;
      acc.toolCalls += r.toolCalls;
      return acc;
    },
    { wallMs: 0, genMs: 0, toolMs: 0, requests: 0, outTok: 0, promptTok: 0, reasoningTok: 0, toolCalls: 0 },
  );
  return { ...total, turns: entries.length, otherMs: Math.max(total.wallMs - total.genMs - total.toolMs, 0) };
}

export function renderTurnTable(entries: Report[]) {
  const head = ` start    wall     gen   tools   tok/s      out  req`;
  const rows = entries.map((r) => {
    const cells = [
      clock(r.startedAt).padStart(6),
      fmtMs(r.wallMs).padStart(6),
      fmtMs(r.genMs).padStart(7),
      fmtMs(r.toolMs).padStart(7),
      rate(r).toFixed(1).padStart(7),
      fmtTok(r.outTok).padStart(8),
      String(r.requests).padStart(4),
    ];
    return cells.join("  ") + (r.aborted ? "  aborted" : "");
  });
  const models = [...new Set(entries.map(shortModel))];
  const lines = models.length === 1 ? [`model ${models[0]}`, head, ...rows] : [head, ...rows];
  const total = summarize(entries);
  lines.push(
    `${"all".padStart(6)}  ${fmtMs(total.wallMs).padStart(6)}  ${fmtMs(total.genMs).padStart(7)}  ` +
      `${fmtMs(total.toolMs).padStart(7)}  ${rate(total).toFixed(1).padStart(7)}  ` +
      `${fmtTok(total.outTok).padStart(8)}  ${String(total.requests).padStart(4)}`,
  );
  return lines.join("\n");
}

export function renderModelTotals(rows: { model: string; totals: ReturnType<typeof summarize> }[]) {
  return rows
    .sort((a, b) => rate(b.totals) - rate(a.totals))
    .map(({ model, totals }) => {
      const name = model.length > 34 ? model.slice(0, 33) + "…" : model;
      return (
        `${name.padEnd(34)} ${String(totals.turns).padStart(3)} turns  ` +
        `${fmtMs(totals.wallMs).padStart(7)} wall  ${fmtMs(totals.genMs).padStart(7)} gen  ` +
        `${rate(totals).toFixed(1).padStart(6)} tok/s  ${fmtTok(totals.outTok).padStart(7)} out`
      );
    })
    .join("\n");
}

export async function readTurnEntries(path: string): Promise<Report[]> {
  const out: Report[] = [];
  const text = await readFile(path, "utf8");
  for (const line of text.split("\n")) {
    if (!line.includes(ENTRY_TYPE)) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.type === "custom" && entry.customType === ENTRY_TYPE && entry.data) out.push(entry.data);
    } catch {
      // A partially written last line is not a reason to drop the rest.
    }
  }
  return out;
}

async function sessionTurnEntries(ctx: ExtensionContext): Promise<Report[]> {
  const entries = ctx.sessionManager.getEntries() as { type: string; customType?: string; data?: Report }[];
  return entries
    .filter((e) => e.type === "custom" && e.customType === ENTRY_TYPE && e.data)
    .map((e) => e.data as Report);
}

async function projectTurnEntries(ctx: ExtensionContext): Promise<{ model: string; totals: ReturnType<typeof summarize> }[]> {
  const file = ctx.sessionManager.getSessionFile();
  if (!file) return [];
  const dir = dirname(file);
  const files = (await readdir(dir)).filter((name) => name.endsWith(".jsonl"));
  const byModel = new Map<string, Report[]>();
  for (const name of files) {
    for (const report of await readTurnEntries(join(dir, name))) {
      const key = report.model ?? "unknown";
      const list = byModel.get(key) ?? [];
      list.push(report);
      byModel.set(key, list);
    }
  }
  return [...byModel].map(([model, reports]) => ({ model, totals: summarize(reports) }));
}

export default function (pi: ExtensionAPI) {
  let acc: Acc | null = null;
  let last: Report | null = null;

  const status = (r: Report) =>
    `⏱ ${fmtMs(r.wallMs)} · gen ${fmtMs(r.genMs)} · ${rate(r).toFixed(0)} tok/s · ` +
    `${fmtTok(r.outTok)} out · ${r.requests} req${r.aborted ? " · aborted" : ""}`;

  pi.on("before_agent_start", () => {
    acc = {
      start: performance.now(),
      startedAt: Date.now(),
      genMs: 0,
      toolMs: 0,
      requests: 0,
      outTok: 0,
      promptTok: 0,
      reasoningTok: 0,
      toolCalls: 0,
      provider: null,
      model: null,
    };
  });

  pi.on("turn_end", (event) => {
    if (!acc) return;
    const message = event.message;
    if (message.role === "assistant") {
      acc.requests += 1;
      acc.genMs += message.durationMs ?? 0;
      acc.outTok += message.usage.output;
      acc.promptTok += message.usage.input + message.usage.cacheRead + message.usage.cacheWrite;
      acc.reasoningTok += message.usage.reasoning ?? 0;
      acc.toolCalls += message.content.filter((block) => block.type === "toolCall").length;
      acc.provider = message.provider ?? acc.provider;
      acc.model = message.model ?? acc.model;
    }
    for (const result of event.toolResults) acc.toolMs += result.durationMs ?? 0;
  });

  pi.on("agent_settled", (event, ctx) => {
    const finished = acc;
    acc = null;
    if (!finished || finished.requests === 0) return;
    last = {
      startedAt: finished.startedAt,
      wallMs: Math.round(performance.now() - finished.start),
      genMs: finished.genMs,
      toolMs: finished.toolMs,
      requests: finished.requests,
      outTok: finished.outTok,
      promptTok: finished.promptTok,
      reasoningTok: finished.reasoningTok,
      toolCalls: finished.toolCalls,
      aborted: event.aborted,
      provider: finished.provider,
      model: finished.model,
    };
    pi.appendEntry(ENTRY_TYPE, last);
    ctx.ui.setStatus(STATUS_KEY, status(last));
  });

  pi.on("session_start", (_event, ctx) => {
    void sessionTurnEntries(ctx).then((entries) => {
      last = entries.at(-1) ?? null;
      if (last) ctx.ui.setStatus(STATUS_KEY, status(last));
    });
  });

  pi.registerEntryRenderer(ENTRY_TYPE, (entry, { expanded }, theme) => {
    const r = entry.data as Report;
    const line = status(r);
    if (!expanded) return new Text(theme.fg("dim", line), 0, 0);
    const detail = [
      line,
      `  wall   ${fmtMs(r.wallMs)}`,
      `  gen    ${fmtMs(r.genMs)} in ${r.requests} requests`,
      `  tools  ${fmtMs(r.toolMs)} (${r.toolCalls} calls)`,
      `  other  ${fmtMs(Math.max(r.wallMs - r.genMs - r.toolMs, 0))}`,
      `  out    ${r.outTok.toLocaleString()} tokens (${r.reasoningTok.toLocaleString()} reasoning)`,
      `  prompt ${r.promptTok.toLocaleString()} tokens across requests`,
      `  model  ${shortModel(r)}`,
    ].join("\n");
    return new Text(theme.fg("dim", detail), 0, 0);
  });

  pi.registerCommand("turn-stats", {
    description: "Per-turn timing for this session, or `all` for per-model totals in this project",
    handler: async (args, ctx) => {
      const entries = await sessionTurnEntries(ctx);
      if (args.trim() === "all") {
        const rows = await projectTurnEntries(ctx);
        ctx.ui.notify(rows.length ? renderModelTotals(rows) : "No recorded turns in this project yet.", "info");
        return;
      }
      if (!entries.length) {
        ctx.ui.notify("No recorded turns in this session yet.", "info");
        return;
      }
      ctx.ui.notify(renderTurnTable(entries), "info");
    },
  });
}
