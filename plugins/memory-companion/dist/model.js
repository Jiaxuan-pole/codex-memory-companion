import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { record } from "./home.js";
const preferred = "gpt-6.1-terra";
function tier(slug) {
    if (slug === preferred)
        return 0;
    const parts = slug.toLowerCase().split("-");
    if (parts.includes("terra"))
        return 1;
    if (parts.includes("luna"))
        return 2;
    if (parts.some(part => part === "mini" || part === "nano" || part === "spark"))
        return 3;
    return undefined;
}
export function resolveModel(env) {
    const override = env.COMPANION_MODEL?.trim();
    if (override)
        return { model: override, reason: "explicit-model" };
    const home = env.CODEX_HOME || join(homedir(), ".codex");
    let cache;
    try {
        cache = JSON.parse(readFileSync(join(home, "models_cache.json"), "utf8"));
    }
    catch (error) {
        if (error instanceof SyntaxError)
            return { model: preferred, reason: "invalid-catalog" };
        if (error instanceof Error && "code" in error)
            return { model: preferred, reason: "unavailable-catalog" };
        throw error;
    }
    if (!record(cache) || !Array.isArray(cache.models))
        return { model: preferred, reason: "invalid-catalog" };
    const models = cache.models;
    if (!models.length)
        return { model: preferred, reason: "empty-catalog" };
    // A populated catalog is authoritative: never revive a hidden or retired default.
    const eligible = [];
    const now = Date.now();
    for (const entry of models) {
        if (!record(entry) || entry.visibility !== "list" || entry.supported_in_api !== true ||
            typeof entry.slug !== "string")
            continue;
        if (typeof entry.retirement_at === "string" && Date.parse(entry.retirement_at) <= now)
            continue;
        const slug = entry.slug.trim();
        const group = tier(slug);
        if (group === undefined)
            continue;
        const priority = typeof entry.priority === "number" ? entry.priority : Number.MAX_SAFE_INTEGER;
        eligible.push({ slug, tier: group, priority });
    }
    eligible.sort((a, b) => a.tier - b.tier || a.priority - b.priority ||
        (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
    const selected = eligible[0];
    if (!selected)
        return { model: undefined, reason: "no-eligible-model" };
    return { model: selected.slug, reason: selected.slug === preferred ? "catalog-preferred" : "catalog-lightweight" };
}
