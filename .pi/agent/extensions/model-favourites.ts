/**
 * pi-model-favourites: alt+p opens model switching plus Add/Remove favourite
 * actions. Saved entries remain in the remove list when a model is offline.
 *
 * An entry is { provider, model, thinking?, label? }. Picking one switches
 * the session model and then pins the entry's thinking level, if it has one.
 *
 * alt+p rather than alt+shift+p: shift+alt+letter has no legacy terminal
 * encoding. It arrives as ESC P and matches nothing unless the terminal
 * reports the shift modifier (Kitty protocol or modifyOtherKeys), so a failed
 * protocol negotiation would make the key silently dead.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext, type KeybindingsManager, type Theme } from "@earendil-works/pi-coding-agent";
import { Container, Input, Spacer, Text, fuzzyFilter, getSelectPageIndex, type Focusable, type TUI } from "@earendil-works/pi-tui";

type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

const THINKING_LEVELS = new Set<ThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const SEARCH_HINT = "type to search · up/down · enter · esc";

interface Favourite {
  provider: string;
  model: string;
  thinking?: ThinkingLevel;
  label?: string;
}

function isFavourite(value: unknown): value is Favourite {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.provider === "string" && entry.provider.trim().length > 0
    && typeof entry.model === "string" && entry.model.trim().length > 0
    && (entry.thinking === undefined || THINKING_LEVELS.has(entry.thinking as ThinkingLevel))
    && (entry.label === undefined || typeof entry.label === "string");
}

function loadFavourites(ctx: ExtensionContext): Favourite[] {
  const path = join(getAgentDir(), "model-favourites.json");
  if (!existsSync(path)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf-8"));
  } catch (error) {
    ctx.ui.notify(`${path}: ${error instanceof Error ? error.message : String(error)}`, "error");
    return [];
  }
  if (!Array.isArray(parsed)) {
    ctx.ui.notify(`${path}: expected a JSON array of { provider, model }`, "error");
    return [];
  }
  const favourites: Favourite[] = [];
  const ids = new Set<string>();
  for (let index = 0; index < parsed.length; index++) {
    const entry = parsed[index];
    if (!isFavourite(entry)) {
      ctx.ui.notify(`${path}: skipping invalid entry ${index}`, "warning");
      continue;
    }
    const id = `${entry.provider}/${entry.model}`;
    if (ids.has(id)) {
      ctx.ui.notify(`${path}: skipping duplicate favourite ${id}`, "warning");
      continue;
    }
    ids.add(id);
    favourites.push({
      provider: entry.provider,
      model: entry.model,
      ...(entry.thinking ? { thinking: entry.thinking } : {}),
      ...(entry.label ? { label: entry.label } : {}),
    });
  }
  return favourites;
}

function saveFavourites(ctx: ExtensionContext, favourites: Favourite[]): boolean {
  const path = join(getAgentDir(), "model-favourites.json");
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify(favourites, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
    return true;
  } catch (error) {
    ctx.ui.notify(`Could not save favourites: ${error instanceof Error ? error.message : String(error)}`, "error");
    try { unlinkSync(temporary); } catch { /* best effort cleanup */ }
    return false;
  }
}

function favouriteName(favourite: Favourite): string {
  const name = favourite.label || `${favourite.provider}/${favourite.model}`;
  return `${name}${favourite.thinking ? ` (${favourite.thinking})` : ""}`;
}

function uniqueLabels(labels: string[]): string[] {
  const used = new Set<string>();
  return labels.map((label) => {
    let unique = label;
    let suffix = 2;
    while (used.has(unique)) unique = `${label} (${suffix++})`;
    used.add(unique);
    return unique;
  });
}

const MAX_VISIBLE_CHOICES = 10;

interface SearchChoice {
  index: number;
  label: string;
  search: string;
}

class FuzzySearch extends Container implements Focusable {
  private searchInput: Input;
  private listContainer: Container;
  private title: string;
  private titleText: Text;
  private hintText: Text;
  private choices: SearchChoice[];
  private filteredChoices: SearchChoice[];
  private selectedIndex = 0;
  private tui: TUI;
  private theme: Theme;
  private keybindings: KeybindingsManager;
  private done: (choice: SearchChoice | undefined) => void;
  private _focused = false;
  readonly capturesViewportInput = true;

  constructor(title: string, choices: SearchChoice[], tui: TUI, theme: Theme, keybindings: KeybindingsManager, done: (choice: SearchChoice | undefined) => void) {
    super();
    this.title = title;
    this.choices = choices;
    this.filteredChoices = choices;
    this.tui = tui;
    this.theme = theme;
    this.keybindings = keybindings;
    this.done = done;
    this.searchInput = new Input({ placeholder: "Search by name or ID" });
    this.listContainer = new Container();
    this.titleText = new Text(theme.fg("accent", title), 0, 0);
    this.hintText = new Text(theme.fg("dim", SEARCH_HINT), 0, 0);
    this.addChild(this.titleText);
    this.addChild(new Spacer(1));
    this.addChild(this.searchInput);
    this.addChild(new Spacer(1));
    this.addChild(this.listContainer);
    this.addChild(new Spacer(1));
    this.addChild(this.hintText);
    this.updateList();
  }

  get focused(): boolean {
    return this._focused;
  }

  set focused(value: boolean) {
    this._focused = value;
    this.searchInput.focused = value;
  }

  override invalidate(): void {
    super.invalidate();
    this.titleText.setText(this.theme.fg("accent", this.title));
    this.hintText.setText(this.theme.fg("dim", SEARCH_HINT));
    this.updateList();
  }

  private updateList(): void {
    this.listContainer.clear();
    if (this.filteredChoices.length === 0) {
      this.listContainer.addChild(new Text(this.theme.fg("muted", "No matching choices"), 0, 0));
      return;
    }
    const start = Math.max(0, Math.min(
      this.selectedIndex - Math.floor(MAX_VISIBLE_CHOICES / 2),
      this.filteredChoices.length - MAX_VISIBLE_CHOICES,
    ));
    const end = Math.min(start + MAX_VISIBLE_CHOICES, this.filteredChoices.length);
    for (let index = start; index < end; index++) {
      const choice = this.filteredChoices[index];
      if (!choice) continue;
      const selected = index === this.selectedIndex;
      const line = `${selected ? "→ " : "  "}${choice.label}`;
      this.listContainer.addChild(new Text(selected ? this.theme.fg("accent", line) : line, 0, 0));
    }
    if (start > 0 || end < this.filteredChoices.length) {
      this.listContainer.addChild(new Text(this.theme.fg("muted", `(${this.selectedIndex + 1}/${this.filteredChoices.length})`), 0, 0));
    }
  }

  private filter(query: string): void {
    this.filteredChoices = query.trim()
      ? fuzzyFilter(this.choices, query, (choice) => choice.search)
      : this.choices;
    this.selectedIndex = 0;
    this.updateList();
  }

  handleInput(data: string): void {
    const pageIndex = this.filteredChoices.length > 0
      ? getSelectPageIndex(this.keybindings, data, this.selectedIndex, this.filteredChoices.length, MAX_VISIBLE_CHOICES)
      : undefined;
    if (pageIndex !== undefined) {
      this.selectedIndex = pageIndex;
      this.updateList();
    } else if (this.keybindings.matches(data, "tui.select.up")) {
      if (this.filteredChoices.length > 0) {
        this.selectedIndex = (this.selectedIndex + this.filteredChoices.length - 1) % this.filteredChoices.length;
        this.updateList();
      }
    } else if (this.keybindings.matches(data, "tui.select.down")) {
      if (this.filteredChoices.length > 0) {
        this.selectedIndex = (this.selectedIndex + 1) % this.filteredChoices.length;
        this.updateList();
      }
    } else if (this.keybindings.matches(data, "tui.select.confirm")) {
      const choice = this.filteredChoices[this.selectedIndex];
      if (choice) this.done(choice);
    } else if (this.keybindings.matches(data, "tui.select.cancel")) {
      this.done(undefined);
    } else {
      const previous = this.searchInput.getValue();
      this.searchInput.handleInput(data);
      if (this.searchInput.getValue() !== previous) this.filter(this.searchInput.getValue());
    }
    this.tui.requestRender();
  }
}

async function chooseWithSearch(ctx: ExtensionContext, title: string, choices: SearchChoice[]): Promise<SearchChoice | undefined> {
  if (ctx.mode === "tui") {
    return await ctx.ui.custom<SearchChoice | undefined>(
      (tui, theme, keybindings, done) => new FuzzySearch(title, choices, tui, theme, keybindings, done),
      { blocked: { kind: "question", message: title } },
    );
  }
  if (!ctx.hasUI) return undefined;
  const query = await ctx.ui.input(`${title}: search`, "name or ID");
  if (query === undefined) return undefined;
  const matches = query.trim()
    ? fuzzyFilter(choices, query, (choice) => choice.search)
    : choices;
  if (matches.length === 0) {
    ctx.ui.notify("No matching choices", "info");
    return undefined;
  }
  const labels = uniqueLabels(matches.map((choice) => choice.label));
  const choice = await ctx.ui.select(title, labels);
  if (choice === undefined) return undefined;
  return matches[labels.indexOf(choice)];
}

function favouriteChoices(favourites: Favourite[]): SearchChoice[] {
  const labels = uniqueLabels(favourites.map(favouriteName));
  return favourites.map((favourite, index) => ({
    index,
    label: labels[index] ?? favouriteName(favourite),
    search: `${favouriteName(favourite)} ${favourite.provider}/${favourite.model}`,
  }));
}

async function addFavourite(ctx: ExtensionContext, favourites: Favourite[]): Promise<void> {
  const saved = new Set(favourites.map((favourite) => `${favourite.provider}/${favourite.model}`));
  const candidates = ctx.modelRegistry.getAvailable()
    .filter((model) => !saved.has(`${model.provider}/${model.id}`))
    .sort((a, b) => `${a.provider}/${a.id}`.localeCompare(`${b.provider}/${b.id}`));
  if (candidates.length === 0) {
    ctx.ui.notify("No available models to add", "info");
    return;
  }
  const choices = candidates.map((model, index) => ({
    index,
    label: `${model.provider}/${model.id}`,
    search: `${model.name} ${model.id} ${model.provider} ${model.label ?? ""}`,
  }));
  const choice = await chooseWithSearch(ctx, "Add favourite", choices);
  if (!choice) return;
  const model = candidates[choice.index];
  if (!model) return;
  const favourite = { provider: model.provider, model: model.id };
  if (!saveFavourites(ctx, [...favourites, favourite])) return;
  ctx.ui.notify(`Added ${favourite.provider}/${favourite.model}`, "info");
}

async function removeFavourite(ctx: ExtensionContext, favourites: Favourite[]): Promise<void> {
  if (favourites.length === 0) {
    ctx.ui.notify("No favourites to remove", "info");
    return;
  }
  const choice = await chooseWithSearch(ctx, "Remove favourite", favouriteChoices(favourites));
  if (!choice) return;
  const index = choice.index;
  const remaining = favourites.filter((_, entryIndex) => entryIndex !== index);
  if (!saveFavourites(ctx, remaining)) return;
  ctx.ui.notify(`Removed ${favourites[index].provider}/${favourites[index].model}`, "info");
}

export default function (pi: ExtensionAPI) {
  pi.registerShortcut("alt+p", {
    description: "Switch models and manage favourites",
    handler: async (ctx) => {
      const favourites = loadFavourites(ctx);

      const current = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
      const actionCount = favourites.length > 0 ? 2 : 1;
      const labels = uniqueLabels([
        "Add favourite",
        ...(favourites.length > 0 ? ["Remove favourite"] : []),
        ...favourites.map((favourite) => {
          const mark = `${favourite.provider}/${favourite.model}` === current ? "● " : "  ";
          return `${mark}${favouriteName(favourite)}`;
        }),
      ]);

      const choices = labels.map((label, index) => {
        const favourite = favourites[index - actionCount];
        return {
          index,
          label,
          search: favourite ? `${label} ${favourite.provider}/${favourite.model}` : label,
        };
      });
      const choice = await chooseWithSearch(ctx, "Models and favourites", choices);
      if (!choice) return;
      const selectedIndex = choice.index;
      if (selectedIndex === 0) {
        await addFavourite(ctx, favourites);
        return;
      }
      if (selectedIndex === 1 && favourites.length > 0) {
        await removeFavourite(ctx, favourites);
        return;
      }
      const favourite = favourites[selectedIndex - actionCount];
      if (!favourite) return;

      const model = ctx.modelRegistry.find(favourite.provider, favourite.model);
      if (!model) {
        ctx.ui.notify(`Unknown model: ${favourite.provider}/${favourite.model}`, "error");
        return;
      }
      if (!(await pi.setModel(model))) {
        ctx.ui.notify(`No credentials for provider ${favourite.provider}`, "error");
        return;
      }
      if (favourite.thinking) pi.setThinkingLevel(favourite.thinking);
    },
  });
}
