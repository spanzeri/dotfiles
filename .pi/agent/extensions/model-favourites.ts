/**
 * pi-model-favourites: alt+p opens a picker of the models listed in
 * ~/.pi/agent/model-favourites.json.
 *
 * An entry is { provider, model, thinking?, label? }. Picking one switches
 * the session model and then pins the entry's thinking level, if it has one.
 *
 * alt+p rather than alt+shift+p: shift+alt+letter has no legacy terminal
 * encoding. It arrives as ESC P and matches nothing unless the terminal
 * reports the shift modifier (Kitty protocol or modifyOtherKeys), so a failed
 * protocol negotiation would make the key silently dead.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

interface Favourite {
  provider: string;
  model: string;
  thinking?: ThinkingLevel;
  label?: string;
}

function isFavourite(value: unknown): value is Favourite {
  const entry = value as Favourite | null;
  return typeof entry?.provider === "string" && typeof entry.model === "string";
}

/** Read the favourites file, reporting the path when it is missing or unreadable. */
function loadFavourites(ctx: ExtensionContext): Favourite[] {
  const path = join(getAgentDir(), "model-favourites.json");
  if (!existsSync(path)) {
    ctx.ui.notify(`No favourites file: ${path}`, "warning");
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
    if (!Array.isArray(parsed)) throw new Error("expected a JSON array of { provider, model }");
    const favourites = parsed.filter(isFavourite);
    if (favourites.length !== parsed.length) {
      ctx.ui.notify(`${path}: ignored ${parsed.length - favourites.length} entry without provider+model`, "warning");
    }
    return favourites;
  } catch (error) {
    ctx.ui.notify(`${path}: ${error instanceof Error ? error.message : String(error)}`, "error");
    return [];
  }
}

export default function (pi: ExtensionAPI) {
  pi.registerShortcut("alt+p", {
    description: "Switch to a favourite model",
    handler: async (ctx) => {
      const favourites = loadFavourites(ctx);
      if (favourites.length === 0) return;

      const current = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
      const labels = favourites.map((favourite) => {
        const name = favourite.label ?? `${favourite.provider}/${favourite.model}`;
        const level = favourite.thinking ? ` (${favourite.thinking})` : "";
        const mark = `${favourite.provider}/${favourite.model}` === current ? "● " : "  ";
        return `${mark}${name}${level}`;
      });

      const choice = await ctx.ui.select("Switch model", labels);
      if (choice === undefined) return;
      const favourite = favourites[labels.indexOf(choice)];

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
