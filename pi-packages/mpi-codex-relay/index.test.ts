import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Bun caches homedir() at startup, so each scenario needs its own process.
function runScenario(scenario: string) {
  const home = mkdtempSync(join(tmpdir(), "mpi-codex-relay-"));
  const setup = `
    import assert from "node:assert/strict";
    import { mkdirSync, rmSync, writeFileSync } from "node:fs";
    import { homedir } from "node:os";
    import { join } from "node:path";
    import load from "./index.ts";

    assert.equal(homedir(), process.env.HOME);
    const dir = join(homedir(), ".codex");
    const config = join(dir, "config.toml");
    const auth = join(dir, "auth.json");
    const providers = [];
    const api = { registerProvider(id, options) { providers.push([id, options.baseUrl]); } };
  `;
  try {
    const result = spawnSync(process.execPath, ["-e", setup + scenario], {
      cwd: import.meta.dir,
      env: { ...process.env, HOME: home, USERPROFILE: home },
      encoding: "utf8",
      timeout: 10_000,
    });
    if (result.error) throw result.error;
    expect(result.status, result.stderr).toBe(0);
    return result.stderr.trim().split("\n").filter(Boolean);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("skips credentials without a top-level relay URL", () => {
  const warnings = runScenario(`
    load(api);
    mkdirSync(dir);
    writeFileSync(auth, "invalid JSON");
    load(api);
    writeFileSync(config, 'model = "example"');
    load(api);
    writeFileSync(config, '[profile]\\nopenai_base_url = "https://nested.example"');
    load(api);
    assert.deepEqual(providers, []);
  `);
  expect(warnings).toEqual([]);
});

test("warns once across tabs and resets after registration or disabling the relay", () => {
  const warnings = runScenario(`
    mkdirSync(dir);
    writeFileSync(
      join(homedir(), "codex"),
      "#!/bin/sh\\nprintf 'codex-cli 1.0.0\\\\n'\\n",
      { mode: 0o755 },
    );
    process.env.PATH = homedir();

    const relay = 'openai_base_url = "https://relay.example/"';
    writeFileSync(config, relay);
    for (let tab = 0; tab < 4; tab++) load(api);
    assert.deepEqual(providers, []);

    writeFileSync(auth, JSON.stringify({ tokens: { access_token: "test", account_id: "example" } }));
    load(api);
    assert.deepEqual(providers, [["codex-relay", "https://relay.example"]]);
    rmSync(auth);
    load(api);
    rmSync(config);
    load(api);
    writeFileSync(config, relay);
    load(api);
    assert.equal(providers.length, 1);
  `);
  expect(warnings).toHaveLength(3);
  for (const warning of warnings) expect(warning).toContain("no Codex credentials");
});

test("reports distinct configuration errors before checking credentials", () => {
  const warnings = runScenario(`
    mkdirSync(dir);
    writeFileSync(config, "[invalid");
    load(api);
    writeFileSync(config, 'openai_base_url = "http://relay.example"');
    load(api);
    load(api);
    assert.deepEqual(providers, []);
  `);
  expect(warnings).toHaveLength(2);
  expect(warnings[0]).toContain("not valid TOML");
  expect(warnings[1]).toContain("absolute HTTPS URL");
});
