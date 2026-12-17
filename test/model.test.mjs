import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveModel } from "../plugins/memory-companion/dist/model.js";

const preferred = "gpt-6.1-terra";

function catalog(t) {
  const home = mkdtempSync(join(tmpdir(), "companion-models-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, "models_cache.json");
  const env = { CODEX_HOME: home };
  return {
    env, path,
    select(models) {
      writeFileSync(path, JSON.stringify({ models }));
      return resolveModel(env).model;
    },
  };
}

function listed(slug, priority = 0) {
  return { slug, priority, visibility: "list", supported_in_api: true };
}

test("an explicit model wins; whitespace alone does not override the catalog", t => {
  const { env, select } = catalog(t);
  assert.equal(select([listed("gpt-6-luna")]), "gpt-6-luna");
  assert.equal(resolveModel({ ...env, COMPANION_MODEL: "  custom-model " }).model, "custom-model");
  assert.equal(resolveModel({ ...env, COMPANION_MODEL: "  " }).model, "gpt-6-luna");
});

test("missing, corrupt and empty catalogs attempt the built-in Terra", t => {
  const { env, path, select } = catalog(t);
  assert.equal(resolveModel(env).model, preferred);
  for (const raw of ["{", "null", '{"models":{}}']) {
    writeFileSync(path, raw);
    assert.equal(resolveModel(env).model, preferred);
  }
  assert.equal(select([]), preferred);
});

test("exact Terra, other Terra, Luna and lightweight models are distinct tiers", t => {
  const { select } = catalog(t);
  const light = listed("gpt-5.3-codex-spark", 1);
  const luna = listed("gpt-6.1-luna", 10);
  const terra = listed("gpt-6-terra", 20);
  assert.equal(select([light, luna, terra, listed(preferred, 50)]), preferred);
  assert.equal(select([light, luna, terra]), terra.slug);
  assert.equal(select([light, luna]), luna.slug);
  assert.equal(select([light]), light.slug);
});

test("priority then slug break ties independently of catalog order", t => {
  const { select } = catalog(t);
  const items = [listed("gpt-4-mini", 5), listed("gpt-5-nano", 2), listed("gpt-5-mini", 2)];
  assert.equal(select(items), "gpt-5-mini");
  assert.equal(select(items.reverse()), "gpt-5-mini");
  assert.equal(select([listed("gpt-5-nano", 1), listed("gpt-4-mini", 9)]), "gpt-5-nano");
});

test("a populated catalog cannot resurrect a hidden, retired or non-API model", t => {
  const { env, select } = catalog(t);
  const excluded = [
    { ...listed(preferred), visibility: "hide" },
    { ...listed("gpt-6-terra"), supported_in_api: false },
    { ...listed("gpt-6-luna"), retirement_at: "2000-01-01T00:00:00Z" },
    listed("gpt-6.1"), listed("gpt-6.1-pro"), listed("gpt-6-terrain"), listed("miniature"),
    null, { slug: preferred }, { ...listed(""), slug: 1 },
  ];
  assert.equal(select(excluded), undefined);
  assert.equal(resolveModel(env).reason, "no-eligible-model");
  assert.equal(select([...excluded, listed("gpt-5-mini")]), "gpt-5-mini");
});
