import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { Value } from "typebox/value";
import permissionSchema from "./mpi-permission.schema.json" with { type: "json" };
import {
  addRule,
  cycleRuleAction,
  evaluateExternalDirectoryPath,
  evaluateToolCall,
  evaluateToolCallDecisions,
  expandPatternVariables,
  type PatternContext,
  externalPathFromRaw,
  externalPathOf,
  extractSubject,
  isOutsideCwd,
  type LayeredConfig,
  loadPermissionConfig,
  matchesPattern,
  type PermissionConfig,
  parsePermissionConfig,
  removeRule,
  serializePermissionConfig,
  writePermissionConfig,
} from "./permission-core.js";
import { analyzeBashCommand } from "./bash-policy.js";

const CWD = "/project/myapp";
const HOME = "/home/alice";
const CTX: PatternContext = { home: HOME, cwd: CWD, env: {} };

/** Braced reference text for cases the lint rule would flag as a template string. */
function braced(body: string): string {
  return "$" + "{" + body + "}";
}

function parsed(raw: unknown): PermissionConfig {
  const result = parsePermissionConfig(raw);
  assert.equal(result.ok, true, `expected valid config: ${JSON.stringify(raw)}`);
  return (result as { ok: true; config: PermissionConfig }).config;
}

function layersOf(...configs: Array<[LayeredConfig["layer"], unknown]>): LayeredConfig[] {
  return configs.map(([layer, raw]) => ({ layer, config: parsed(raw) }));
}

function evaluate(layers: LayeredConfig[], toolName: string, input: Record<string, unknown>) {
  // Bash subjects come from the analysis `evaluateToolCallDecisions` supplies,
  // not from `extractSubject`.
  const bashAnalysis =
    toolName === "bash"
      ? analyzeBashCommand(typeof input.command === "string" ? input.command : "")
      : undefined;
  return evaluateToolCall({ layers, toolName, input, cwd: CWD, home: HOME, bashAnalysis });
}

/** Bash rule subjects for one command, as `analyzeBashCommand` reports them. */
function bashSegments(command: string): string[] {
  return analyzeBashCommand(command).segments;
}

// ─── wildcard matching ───────────────────────────────────────────────────────

test("matchesPattern: * spans any characters including separators", () => {
  assert.equal(matchesPattern("git *", "git status --porcelain"), true);
  assert.equal(matchesPattern("*.env", "/tmp/deep/dir/.env"), true);
  assert.equal(matchesPattern("git *", "gitx status"), false);
});

test("matchesPattern: ? matches exactly one character", () => {
  assert.equal(matchesPattern("v?", "v1"), true);
  assert.equal(matchesPattern("v?", "v12"), false);
  assert.equal(matchesPattern("v?", "v"), false);
});

test("matchesPattern: regex metacharacters are literal", () => {
  assert.equal(matchesPattern("a.b", "a.b"), true);
  assert.equal(matchesPattern("a.b", "axb"), false);
  assert.equal(matchesPattern("x(1)", "x(1)"), true);
});

test("expandPatternVariables: leading ~ and $HOME expand to home", () => {
  assert.deepEqual(expandPatternVariables("~/projects/*", CTX), {
    ok: true,
    pattern: "/home/alice/projects/*",
  });
  assert.deepEqual(expandPatternVariables("$HOME/projects/*", CTX), {
    ok: true,
    pattern: "/home/alice/projects/*",
  });
  assert.deepEqual(expandPatternVariables("~", CTX), { ok: true, pattern: "/home/alice" });
  assert.deepEqual(expandPatternVariables("a/~/b", CTX), { ok: true, pattern: "a/~/b" });
});

test("expandPatternVariables: bare and braced references expand anywhere from env and cwd", () => {
  const ctx: PatternContext = { home: HOME, cwd: CWD, env: { TMPDIR: "/tmp", X: "1" } };
  assert.deepEqual(expandPatternVariables("$TMPDIR/*", ctx), { ok: true, pattern: "/tmp/*" });
  assert.deepEqual(expandPatternVariables(`${braced("TMPDIR")}/a/$X/b`, ctx), {
    ok: true,
    pattern: "/tmp/a/1/b",
  });
  assert.deepEqual(expandPatternVariables("$PWD/src/*", ctx), {
    ok: true,
    pattern: "/project/myapp/src/*",
  });
  assert.deepEqual(expandPatternVariables(`${braced("PWD")}/src`, ctx), {
    ok: true,
    pattern: "/project/myapp/src",
  });
  assert.deepEqual(expandPatternVariables("cfg-$HOME-x", ctx), {
    ok: true,
    pattern: "cfg-/home/alice-x",
  });
});

test("expandPatternVariables: unresolved variables are reported, not matched literally", () => {
  const ctx: PatternContext = { home: HOME, cwd: CWD, env: { EMPTY: "" } };
  assert.deepEqual(expandPatternVariables("$TMPDIR/*", ctx), { ok: false, unresolved: ["TMPDIR"] });
  assert.deepEqual(expandPatternVariables(`${braced("EMPTY")}/*`, ctx), {
    ok: false,
    unresolved: ["EMPTY"],
  });
  assert.deepEqual(expandPatternVariables("$A/$B/$A", ctx), { ok: false, unresolved: ["A", "B"] });
  assert.deepEqual(expandPatternVariables("~/", ctx), { ok: true, pattern: "/home/alice/" });
});

test("expandPatternVariables: dangling or malformed dollars stay literal", () => {
  const ctx: PatternContext = { home: HOME, cwd: CWD, env: { X: "1" } };
  const patterns = ["a$1/b", "a$/b", "a" + braced("") + "b", "a$", braced("1") + "/x", "a$X-b"];
  for (const pattern of patterns) {
    const expected = pattern === "a$X-b" ? "a1-b" : pattern;
    assert.deepEqual(expandPatternVariables(pattern, ctx), { ok: true, pattern: expected });
  }
});

test("expandPatternVariables: a backslash escapes the dollar sign", () => {
  const ctx: PatternContext = { home: HOME, cwd: CWD, env: { TMPDIR: "/tmp" } };
  const escaped = "\\" + "$";
  assert.deepEqual(expandPatternVariables(`${escaped}TMPDIR/*`, ctx), {
    ok: true,
    pattern: "$TMPDIR/*",
  });
  assert.deepEqual(expandPatternVariables(`${escaped}{TMPDIR}/*`, ctx), {
    ok: true,
    pattern: braced("TMPDIR") + "/*",
  });
  // The escape has no effect where no reference follows, and an escaped
  // reference stays literal even when the variable resolves.
  assert.deepEqual(expandPatternVariables("a\\b", ctx), { ok: true, pattern: "a\\b" });
  assert.deepEqual(expandPatternVariables(`${escaped}TMPDIR/$TMPDIR/*`, ctx), {
    ok: true,
    pattern: "$TMPDIR//tmp/*",
  });
});

test("expandPatternVariables: substituted values are never rescanned", () => {
  const ctx: PatternContext = {
    home: "/home/u$SER/o",
    cwd: CWD,
    env: { A: "$B", SER: "REPLACED" },
  };
  // `~` expands in the same pass as variables, so a `$` inside the home path
  // never becomes a reference.
  assert.deepEqual(expandPatternVariables("~/y", ctx), {
    ok: true,
    pattern: "/home/u$SER/o/y",
  });
  assert.deepEqual(expandPatternVariables("$HOME/y", ctx), {
    ok: true,
    pattern: "/home/u$SER/o/y",
  });
  assert.deepEqual(expandPatternVariables("$A", ctx), { ok: true, pattern: "$B" });
});

// ─── config parsing ──────────────────────────────────────────────────────────

test("parse: root string shorthand applies to every tool", () => {
  const decision = evaluate(layersOf(["global", "deny"]), "bash", { command: "ls" });
  assert.equal(decision.action, "deny");
  assert.equal(decision.source?.tool, "*");
});

test("parse: per-tool string shorthand and pattern object", () => {
  const config = parsed({ read: "allow", bash: { "git *": "allow", "*": "ask" } });
  assert.deepEqual(
    config.entries.map((entry) => entry.tool),
    ["read", "bash"],
  );
  assert.equal(config.entries[1]!.rules.length, 2);
});

test("parse: fail loud on invalid action and bad shapes", () => {
  assert.equal(parsePermissionConfig({ bash: "maybe" }).ok, false);
  assert.equal(parsePermissionConfig({ bash: 42 }).ok, false);
  assert.equal(parsePermissionConfig({ bash: ["allow"] }).ok, false);
  assert.equal(parsePermissionConfig([]).ok, false);
  assert.equal(parsePermissionConfig("sometimes").ok, false);
  assert.equal(parsePermissionConfig({ doom_loop: { "*": "ask" } }).ok, false);
});

test("parse: an empty rules object adds no rules", () => {
  const raw = { "*": "allow", external_directory: {}, bash: {} };
  assert.equal(Value.Check(permissionSchema, raw), true);
  const config = parsed(raw);
  assert.deepEqual(
    config.entries.map((entry) => entry.tool),
    ["*"],
  );
  assert.deepEqual(serializePermissionConfig(config), { "*": "allow" });

  // Empty pattern names and effect objects are invalid.
  assert.equal(Value.Check(permissionSchema, { bash: { "": "ask" } }), false);
  assert.equal(parsePermissionConfig({ bash: { "": "ask" } }).ok, false);
});

test("evaluate: an empty external_directory key leaves the guard off", () => {
  const emptyKey = layersOf(["global", { read: { "*": "allow" }, external_directory: {} }]);
  const omitted = layersOf(["global", { read: { "*": "allow" } }]);
  const withRules = layersOf([
    "global",
    { read: { "*": "allow" }, external_directory: { "*": "deny" } },
  ]);
  const externalRead = { path: "/etc/passwd" };
  assert.deepEqual(
    evaluate(emptyKey, "read", externalRead),
    evaluate(omitted, "read", externalRead),
  );
  assert.equal(evaluate(emptyKey, "read", externalRead).action, "allow");
  assert.equal(evaluate(withRules, "read", externalRead).action, "deny");
});

test("doom_loop is rejected with the stuck-guard configuration location", () => {
  for (const value of [
    "allow",
    "ask",
    "deny",
    { action: "deny", message: "Stop." },
    { "*": "ask" },
  ]) {
    const raw = { doom_loop: value };
    assert.equal(Value.Check(permissionSchema, raw), false);
    const result = parsePermissionConfig(raw);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.error, /doom_loop/);
      assert.match(result.error, /mpi-stuck-guard\.json/);
      assert.match(result.error, /doomLoop/);
    }
  }
});

test("$schema: accepted as string, preserved through mutations and file round-trip", () => {
  const config = parsed({ $schema: "./mpi-permission.schema.json", bash: { "git *": "allow" } });
  assert.equal(config.schemaRef, "./mpi-permission.schema.json");

  const mutated = addRule(config, "read", "*.env", "deny");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpi-permission-"));
  const file = path.join(dir, "mpi-permission.json");
  assert.equal(writePermissionConfig(file, mutated).ok, true);
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(Object.keys(raw)[0], "$schema");
  const loaded = loadPermissionConfig(file);
  assert.equal(loaded.ok, true);
  assert.equal(
    (loaded as { config: PermissionConfig }).config.schemaRef,
    "./mpi-permission.schema.json",
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test("$schema: non-string fails loud; evaluation ignores the key", () => {
  assert.equal(parsePermissionConfig({ $schema: { uri: "x" } }).ok, false);
  const layers = layersOf(["global", { $schema: "s", bash: { "rm *": "deny" } }]);
  assert.equal(evaluate(layers, "bash", { command: "rm -rf /" }).action, "deny");
  assert.equal(evaluate(layers, "bash", { command: "ls" }).action, "allow");
});

test("serialize: single * rule collapses to string, order preserved", () => {
  const config = parsed({
    read: "allow",
    bash: { "git *": "allow", "*": "ask" },
  });
  assert.deepEqual(serializePermissionConfig(config), {
    read: "allow",
    bash: { "git *": "allow", "*": "ask" },
  });
});

// ─── config file IO ──────────────────────────────────────────────────────────

test("load/write: round-trips through a real file; missing file reported", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpi-permission-"));
  const file = path.join(dir, "mpi-permission.json");
  const missing = loadPermissionConfig(file);
  assert.deepEqual(missing, { ok: true, config: null, path: file, missing: true });

  const config = parsed({ bash: { "git push *": "deny", "*": "ask" } });
  const written = writePermissionConfig(file, config);
  assert.equal(written.ok, true);
  const loaded = loadPermissionConfig(file);
  assert.equal(loaded.ok, true);
  assert.deepEqual((loaded as { config: PermissionConfig }).config, config);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("load: invalid JSON and invalid schema fail loud with the file path", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpi-permission-"));
  const file = path.join(dir, "mpi-permission.json");
  fs.writeFileSync(file, "{ nope", "utf8");
  const badJson = loadPermissionConfig(file);
  assert.equal(badJson.ok, false);
  assert.match((badJson as { error: string }).error, /invalid JSON/);

  fs.writeFileSync(file, JSON.stringify({ bash: "maybe" }), "utf8");
  const badSchema = loadPermissionConfig(file);
  assert.equal(badSchema.ok, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("load: // and /* */ comments are stripped, // inside strings kept", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mpi-permission-"));
  const file = path.join(dir, "mpi-permission.json");
  fs.writeFileSync(
    file,
    [
      "// top-level comment",
      "{",
      '  "$schema": "./mpi-permission.schema.json", /* block */',
      '  "read": {',
      '    "*.env": "deny" // trailing comment',
      "  },",
      '  "bash": { "curl http://x//y*": "ask" }',
      "}",
    ].join("\n"),
    "utf8",
  );
  const loaded = loadPermissionConfig(file);
  assert.equal(loaded.ok, true);
  const config = (loaded as { config: PermissionConfig }).config;
  const layers: LayeredConfig[] = [{ layer: "global", config }];
  assert.deepEqual(evaluate(layers, "read", { path: "a.env" }).action, "deny");
  // The // in the pattern is part of the string, not a comment.
  assert.deepEqual(evaluate(layers, "bash", { command: "curl http://x//y?q" }).action, "ask");
  fs.rmSync(dir, { recursive: true, force: true });
});

// ─── bash segmentation ───────────────────────────────────────────────────────

test("analyzeBashCommand: compound operators split into segments", () => {
  assert.deepEqual(bashSegments("git status && rm -rf / ; ls | wc -l"), [
    "git status",
    "rm -rf /",
    "ls",
    "wc -l",
  ]);
});

test("analyzeBashCommand: quotes collapse to single-space normalized tokens", () => {
  assert.deepEqual(bashSegments('git   commit -m "a b"'), ["git commit -m a b"]);
});

test("analyzeBashCommand: comments and heredoc bodies are not segments", () => {
  assert.deepEqual(bashSegments("ls # rm -rf /"), ["ls"]);
  assert.deepEqual(bashSegments("cat <<EOF\nrm -rf /\nEOF\necho done"), ["cat <<EOF", "echo done"]);
});

test("analyzeBashCommand: quoted or commented heredoc markers do not hide following commands", () => {
  assert.deepEqual(bashSegments("printf 'x <<EOF'\nrm -rf /"), ["printf x <<EOF", "rm -rf /"]);
  assert.deepEqual(bashSegments('printf "x <<EOF"\nrm -rf /'), ["printf x <<EOF", "rm -rf /"]);
  assert.deepEqual(bashSegments("echo hi # <<EOF\nrm -rf /"), ["echo hi", "rm -rf /"]);
  assert.deepEqual(bashSegments("cat <<< value\nrm -rf /"), ["cat <<< value", "rm -rf /"]);
});

test("analyzeBashCommand: leading assignments and transparent wrappers are stripped", () => {
  assert.deepEqual(bashSegments("FOO=1 sudo rm -rf /"), ["rm -rf /"]);
  assert.deepEqual(bashSegments("env FOO=1 git push"), ["git push"]);
  assert.deepEqual(bashSegments("$'rm' -rf /"), ["rm -rf /"]);
  assert.deepEqual(bashSegments("command rm -rf /"), ["rm -rf /"]);
  assert.deepEqual(bashSegments("builtin printf x"), ["printf x"]);
  assert.deepEqual(bashSegments("exec rm -rf /"), ["rm -rf /"]);
});

test("analyzeBashCommand: logical-or and pipe operators split independently", () => {
  assert.deepEqual(bashSegments("git status || rm -rf /"), ["git status", "rm -rf /"]);
  assert.deepEqual(bashSegments("printf x | wc -c"), ["printf x", "wc -c"]);
});

// ─── evaluation: tool rules ──────────────────────────────────────────────────

test("evaluate: last matching rule wins within one object", () => {
  const layers = layersOf([
    "global",
    { bash: { "*": "ask", "git *": "allow", "git push *": "deny" } },
  ]);
  assert.equal(evaluate(layers, "bash", { command: "git status" }).action, "allow");
  assert.equal(evaluate(layers, "bash", { command: "git push origin" }).action, "deny");
  assert.equal(evaluate(layers, "bash", { command: "npm install" }).action, "ask");
});

test("evaluate: later layers win over earlier layers (global -> project -> session)", () => {
  const layers = layersOf(
    ["global", { bash: { "git push *": "deny" } }],
    ["project", { bash: { "git push *": "ask" } }],
  );
  const decision = evaluate(layers, "bash", { command: "git push origin" });
  assert.equal(decision.action, "ask");
  assert.equal(decision.source?.layer, "project");

  const withSession = [
    ...layers,
    ...layersOf(["session", { bash: { "git push origin": "allow" } }]),
  ];
  assert.equal(evaluate(withSession, "bash", { command: "git push origin" }).action, "allow");
});

test("evaluate: * key is the fallback when the tool key has no match", () => {
  const layers = layersOf(["global", { "*": "ask", bash: { "git *": "allow" } }]);
  assert.equal(evaluate(layers, "bash", { command: "git status" }).action, "allow");
  assert.equal(evaluate(layers, "bash", { command: "npm install" }).action, "ask");
  assert.equal(evaluate(layers, "read", { path: "src/a.ts" }).action, "ask");
});

test("evaluate: unmatched call defaults to allow with no source", () => {
  const layers = layersOf(["global", { bash: { "rm *": "deny" } }]);
  const decision = evaluate(layers, "read", { path: "src/a.ts" });
  assert.deepEqual(decision, { action: "allow" });
});

test("evaluate: compound bash takes the most severe segment decision", () => {
  const layers = layersOf(["global", { bash: { "*": "allow", "rm *": "deny", "npm *": "ask" } }]);
  assert.equal(evaluate(layers, "bash", { command: "ls && npm install" }).action, "ask");
  const denied = evaluate(layers, "bash", { command: "ls && npm install && rm -rf /" });
  assert.equal(denied.action, "deny");
  assert.equal(denied.source?.subject, "rm -rf /");
});

test("evaluate: path rules match absolute, relative and bare glob patterns", () => {
  const layers = layersOf([
    "global",
    { read: { "*": "allow", "*.env": "deny" }, edit: { "src/generated/*": "deny" } },
  ]);
  assert.equal(evaluate(layers, "read", { path: ".env" }).action, "deny");
  assert.equal(evaluate(layers, "read", { path: "/etc/secrets/.env" }).action, "deny");
  assert.equal(evaluate(layers, "read", { path: "src/a.ts" }).action, "allow");
  assert.equal(evaluate(layers, "edit", { path: `${CWD}/src/generated/x.ts` }).action, "deny");
  assert.equal(evaluate(layers, "edit", { path: "src/other/x.ts" }).action, "allow");
});

test("evaluate: ~ patterns match home paths", () => {
  const layers = layersOf(["global", { read: { "~/secrets/*": "deny" } }]);
  assert.equal(evaluate(layers, "read", { path: `${HOME}/secrets/key` }).action, "deny");
  assert.equal(evaluate(layers, "read", { path: `${HOME}/public/key` }).action, "allow");
});

test("evaluate: grep/find match their search pattern; unknown tools match JSON input", () => {
  const layers = layersOf([
    "global",
    { grep: { "*secret*": "deny" }, my_tool: { "*dangerous*": "deny" }, other_tool: "deny" },
  ]);
  assert.equal(evaluate(layers, "grep", { pattern: "top secret", path: "src" }).action, "deny");
  assert.equal(evaluate(layers, "grep", { pattern: "hello" }).action, "allow");
  assert.equal(evaluate(layers, "my_tool", { mode: "dangerous" }).action, "deny");
  assert.equal(evaluate(layers, "my_tool", { mode: "safe" }).action, "allow");
  assert.equal(evaluate(layers, "other_tool", { anything: 1 }).action, "deny");
});

// ─── external_directory ──────────────────────────────────────────────────────

test("isOutsideCwd / externalPathOf: cwd containment", () => {
  assert.equal(isOutsideCwd(`${CWD}/src`, CWD), false);
  assert.equal(isOutsideCwd(`${CWD}/..foo`, CWD), false);
  assert.equal(isOutsideCwd(CWD, CWD), false);
  assert.equal(isOutsideCwd("/etc/passwd", CWD), true);
  assert.equal(externalPathOf("read", { path: "src/a.ts" }, CWD), null);
  assert.equal(externalPathOf("read", { path: "/etc/passwd" }, CWD), "/etc/passwd");
  assert.equal(externalPathOf("grep", { pattern: "x", path: "/etc" }, CWD), "/etc");
  assert.equal(externalPathOf("grep", { pattern: "x" }, CWD), null);
  assert.equal(externalPathOf("bash", { command: "cat /etc/passwd" }, CWD), null);
});

test("externalPathOf: resolves symlink escapes through the deepest existing ancestor", () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "mpi-permission-cwd-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "mpi-permission-outside-"));
  try {
    fs.writeFileSync(path.join(outside, "existing.txt"), "secret", "utf8");
    fs.symlinkSync(outside, path.join(cwd, "leak"));
    assert.equal(
      externalPathOf("read", { path: "leak/existing.txt" }, cwd),
      path.join(outside, "existing.txt"),
    );
    assert.equal(
      externalPathOf("write", { path: "leak/missing/child.txt" }, cwd),
      path.join(outside, "missing/child.txt"),
    );
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("evaluate: patterns expand environment variables at match time", () => {
  const previous = process.env.MPI_PERMISSION_TEST_TMPDIR;
  process.env.MPI_PERMISSION_TEST_TMPDIR = "/srv/data";
  try {
    const layers = layersOf([
      "global",
      { external_directory: { "*": "deny", "$MPI_PERMISSION_TEST_TMPDIR/*": "allow" } },
    ]);
    const decide = (externalPath: string) =>
      evaluateExternalDirectoryPath({ layers, externalPath, cwd: CWD, home: HOME }).action;
    assert.equal(decide("/srv/data/report.txt"), "allow");
    assert.equal(decide("/srv/other/report.txt"), "deny");
    // Bash-scanned static paths go through the same expander.
    const bash = (command: string) => {
      const decisions = evaluateToolCallDecisions({
        layers,
        toolName: "bash",
        input: { command },
        cwd: CWD,
        home: HOME,
      });
      return decisions.map((decision) => decision.action);
    };
    assert.deepEqual(bash("ls /srv/data/x"), ["allow", "allow"]);
    assert.deepEqual(bash("rm /srv/other/report.txt"), ["allow", "deny"]);
  } finally {
    if (previous === undefined) delete process.env.MPI_PERMISSION_TEST_TMPDIR;
    else process.env.MPI_PERMISSION_TEST_TMPDIR = previous;
  }
});

test("evaluate: braced home and $PWD references expand in path patterns", () => {
  const layers = layersOf([
    "global",
    { read: { "*": "ask", "${HOME}/*": "allow", "$PWD/src/*": "allow" } },
  ]);
  assert.equal(evaluate(layers, "read", { path: "/home/alice/notes.md" }).action, "allow");
  assert.equal(evaluate(layers, "read", { path: "src/a.ts" }).action, "allow");
  assert.equal(evaluate(layers, "read", { path: "test/a.ts" }).action, "ask");
  assert.equal(evaluate(layers, "read", { path: "/elsewhere/a.ts" }).action, "ask");
});

test("evaluate: a pattern with an unresolved variable never matches", () => {
  delete process.env.MPI_PERMISSION_TEST_UNSET;
  // The rule is skipped instead of matching a literal "$..." path, so the `*`
  // fallback decides under either ordering.
  const gated = layersOf([
    "global",
    { external_directory: { "$MPI_PERMISSION_TEST_UNSET/*": "deny", "*": "allow" } },
  ]);
  assert.equal(
    evaluateExternalDirectoryPath({
      layers: gated,
      externalPath: "/srv/x.txt",
      cwd: CWD,
      home: HOME,
    }).action,
    "allow",
  );
  const allowed = layersOf([
    "global",
    { external_directory: { "$MPI_PERMISSION_TEST_UNSET/*": "allow", "*": "deny" } },
  ]);
  assert.equal(
    evaluateExternalDirectoryPath({
      layers: allowed,
      externalPath: "/srv/x.txt",
      cwd: CWD,
      home: HOME,
    }).action,
    "deny",
  );
  assert.deepEqual(
    expandPatternVariables("$MPI_PERMISSION_TEST_UNSET/*", {
      home: HOME,
      cwd: CWD,
      env: process.env,
    }),
    { ok: false, unresolved: ["MPI_PERMISSION_TEST_UNSET"] },
  );
});

test("external_directory: trailing slash patterns match the directory itself without changing Bash rules", () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "mpi-permission-relative-"));
  try {
    const externalPath = externalPathFromRaw("..", cwd, HOME);
    assert.equal(externalPath, path.dirname(cwd));
    const decision = evaluateExternalDirectoryPath({
      layers: layersOf(["global", { external_directory: { "../": "ask" } }]),
      externalPath: externalPath!,
      cwd,
      home: HOME,
    });
    assert.equal(decision.action, "ask");
    assert.equal(decision.source?.pattern, "../");
    assert.equal(
      evaluate(layersOf(["global", { bash: { "echo /": "deny" } }]), "bash", { command: "echo" })
        .action,
      "allow",
    );
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("externalPathFromRaw: expands known home and cwd variables", () => {
  assert.equal(externalPathFromRaw("$HOME/notes", CWD, HOME), "/home/alice/notes");
  assert.equal(externalPathFromRaw("~/notes", CWD, HOME), "/home/alice/notes");
  assert.equal(externalPathFromRaw("$PWD/src", CWD, HOME), null);
});

test("evaluateToolCallDecisions: an escaped dollar targets literal Bash text", () => {
  const layers = layersOf(["global", { bash: { "*": "allow", "rm \\$TMPDIR/*": "deny" } }]);
  const decisions = evaluateToolCallDecisions({
    layers,
    toolName: "bash",
    input: { command: "rm $TMPDIR/x" },
    cwd: CWD,
    home: HOME,
  });
  // Bash segments keep the shell text verbatim, so the guard sees no path and
  // the deny comes from the Bash rule alone.
  assert.deepEqual(
    decisions.map((decision) => decision.action),
    ["deny"],
  );
  assert.equal(decisions[0]!.source?.pattern, "rm \\$TMPDIR/*");
  assert.deepEqual(expandPatternVariables(decisions[0]!.source!.pattern, CTX), {
    ok: true,
    pattern: "rm $TMPDIR/*",
  });
  assert.deepEqual(bashSegments("rm $TMPDIR/x"), ["rm $TMPDIR/x"]);
});

test("evaluateToolCallDecisions: bash file commands trigger external_directory", () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "mpi-permission-bash-path-"));
  try {
    const layers = layersOf(["global", { bash: "allow", external_directory: { "../": "ask" } }]);
    const decisions = evaluateToolCallDecisions({
      layers,
      toolName: "bash",
      input: { command: "ls -la .." },
      cwd,
      home: HOME,
    });
    assert.deepEqual(
      decisions.map((decision) => decision.action),
      ["allow", "ask"],
    );
    assert.equal(decisions[1]!.source?.kind, "external_directory");
    assert.equal(decisions[1]!.source?.subject, path.dirname(cwd));
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("evaluateToolCallDecisions: nested commands and symlinks cannot hide static external paths", () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "mpi-permission-bash-symlink-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "mpi-permission-bash-outside-"));
  try {
    fs.symlinkSync(outside, path.join(cwd, "leak"));
    const decisions = evaluateToolCallDecisions({
      layers: layersOf(["global", { external_directory: "deny" }]),
      toolName: "bash",
      input: { command: "echo $(cat leak/secret.txt)" },
      cwd,
      home: HOME,
    });
    assert.equal(
      decisions.some((decision) => decision.action === "deny"),
      true,
    );
    assert.equal(
      decisions.find((decision) => decision.action === "deny")?.source?.subject,
      path.join(outside, "secret.txt"),
    );
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("evaluateToolCallDecisions: wrappers, -- operands, and deep nesting do not bypass deny", () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "mpi-permission-bash-bypass-"));
  try {
    let nested = "ls ../secret";
    for (let i = 0; i < 12; i++) nested = `bash -c ${JSON.stringify(nested)}`;
    const commands = [
      "env -S 'ls ../secret'",
      "env -S 'ls' ../secret",
      "env -Sls ../secret",
      "env --split-string=ls ../secret",
      "bash -lc 'ls ../secret'",
      "cat -- -x/../../../etc/passwd",
      nested,
    ];
    for (const command of commands) {
      const decisions = evaluateToolCallDecisions({
        layers: layersOf(["global", { bash: "allow", external_directory: "deny" }]),
        toolName: "bash",
        input: { command },
        cwd,
        home: HOME,
      });
      assert.equal(
        decisions.some((decision) => decision.action === "deny"),
        true,
        `expected external deny for ${command}`,
      );
    }

    const bashDenied = evaluateToolCallDecisions({
      layers: layersOf(["global", { bash: "deny" }]),
      toolName: "bash",
      input: { command: "env -S 'ls ../secret'" },
      cwd,
      home: HOME,
    });
    assert.equal(bashDenied[0]!.action, "deny");
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("evaluate: external_directory combines with tool rules by severity", () => {
  const layers = layersOf([
    "global",
    { read: "allow", external_directory: { "*": "ask", "~/trusted/**": "allow" } },
  ]);
  assert.equal(evaluate(layers, "read", { path: "src/a.ts" }).action, "allow");
  const asked = evaluate(layers, "read", { path: "/etc/passwd" });
  assert.equal(asked.action, "ask");
  assert.equal(asked.source?.kind, "external_directory");
  assert.equal(evaluate(layers, "read", { path: `${HOME}/trusted/notes.md` }).action, "allow");
});

test("evaluate: external_directory has no * tool-key fallback and no default gate", () => {
  const layers = layersOf(["global", { read: "allow" }]);
  assert.equal(evaluate(layers, "read", { path: "/etc/passwd" }).action, "allow");
});

// ─── subject extraction ──────────────────────────────────────────────────────

test("extractSubject: per-tool subject kinds", () => {
  assert.deepEqual(extractSubject("read", { path: "src/a.ts" }, CWD), {
    kind: "path",
    path: `${CWD}/src/a.ts`,
  });
  assert.deepEqual(extractSubject("ls", {}, CWD), { kind: "path", path: CWD });
  assert.deepEqual(extractSubject("grep", { pattern: "foo" }, CWD), {
    kind: "pattern",
    pattern: "foo",
  });
  assert.deepEqual(extractSubject("custom", { a: 1 }, CWD), { kind: "raw", text: '{"a":1}' });
});

test("evaluateToolCall: bash subjects come from the supplied analysis", () => {
  const layers = layersOf(["global", { bash: { "ls *": "deny" } }]);
  const decision = evaluateToolCall({
    layers,
    toolName: "bash",
    input: { command: "ls -la && git status" },
    cwd: CWD,
    home: HOME,
    bashAnalysis: analyzeBashCommand("ls -la && git status"),
  });
  assert.equal(decision.action, "deny");
  assert.equal(decision.source?.pattern, "ls *");
});

// ─── mutation helpers ────────────────────────────────────────────────────────

test("addRule: appended rule wins by last-match; new keys go to the end", () => {
  const base = parsed({ bash: { "git *": "deny" } });
  const withAllow = addRule(base, "bash", "git status *", "allow");
  const layers: LayeredConfig[] = [{ layer: "session", config: withAllow }];
  assert.equal(evaluate(layers, "bash", { command: "git status --short" }).action, "allow");
  assert.equal(evaluate(layers, "bash", { command: "git push" }).action, "deny");

  const withNewKey = addRule(base, "read", "*.env", "deny");
  assert.deepEqual(
    withNewKey.entries.map((entry) => entry.tool),
    ["bash", "read"],
  );
});

test("removeRule: drops the rule and empty keys disappear", () => {
  const base = parsed({ bash: { "git *": "allow" }, read: "deny" });
  const next = removeRule(base, "bash", 0);
  assert.deepEqual(
    next.entries.map((entry) => entry.tool),
    ["read"],
  );
});

test("cycleRuleAction: full cycle", () => {
  const base = parsed({ bash: { "git *": "allow" } });
  const once = cycleRuleAction(base, "bash", 0);
  assert.equal(once.entries[0]!.rules[0]!.action, "ask");
  const twice = cycleRuleAction(once, "bash", 0);
  assert.equal(twice.entries[0]!.rules[0]!.action, "deny");
  assert.equal(cycleRuleAction(twice, "bash", 0).entries[0]!.rules[0]!.action, "allow");
});

// ─── regression: fail-closed behavior at the production entry ───────────────

test("evaluateToolCallDecisions: parse errors still apply bash tool rules to the raw command", () => {
  const layers = layersOf(["global", { bash: "deny" }]);
  const malformed = evaluateToolCallDecisions({
    layers,
    toolName: "bash",
    input: { command: "a=(1 2" },
    cwd: CWD,
    home: HOME,
  });
  assert.equal(malformed[0]!.action, "deny");
  const partial = evaluateToolCallDecisions({
    layers: layersOf(["global", { bash: { "echo hi": "ask" } }]),
    toolName: "bash",
    input: { command: "echo hi '" },
    cwd: CWD,
    home: HOME,
  });
  assert.equal(
    partial.some((decision) => decision.action === "ask"),
    true,
  );
});

test("evaluateToolCallDecisions: external deny applies to arithmetic-expansion commands", () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "mpi-permission-arith-"));
  try {
    const decisions = evaluateToolCallDecisions({
      layers: layersOf(["global", { bash: "allow", external_directory: "deny" }]),
      toolName: "bash",
      input: { command: "echo $(( $(cat ../secret) + 1 ))" },
      cwd,
      home: HOME,
    });
    assert.equal(
      decisions.some((decision) => decision.action === "deny"),
      true,
    );
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test("evaluateToolCallDecisions: depth-limit overflow surfaces as a deny under bash rules", () => {
  const decisions = evaluateToolCallDecisions({
    layers: layersOf(["global", { bash: "deny" }]),
    toolName: "bash",
    input: { command: "env -S ".repeat(1000) + "cat ../x" },
    cwd: CWD,
    home: HOME,
  });
  assert.equal(decisions[0]!.action, "deny");
});

// ─── regex: patterns ────────────────────────────────────────────────────────

test("matchesPattern and parsePermissionConfig: regex: patterns anchor full subject and fail loud on invalid syntax", () => {
  const rmTmp = "regex:rm -rf(?: /tmp/(?!\\.|/|\\*?(?:\\s|$))(?:(?!\\.\\.)\\S)+)+";
  assert.equal(matchesPattern(rmTmp, "rm -rf /tmp/a1 /tmp/b2 /tmp/c3"), true);
  assert.equal(matchesPattern(rmTmp, "rm -rf /tmp/a1 /home/user"), false);
  assert.equal(matchesPattern(rmTmp, "rm -rf /tmp/a1 /home/user /tmp/b2"), false);
  assert.equal(matchesPattern(rmTmp, "rm -rf /tmp/"), false);
  assert.equal(matchesPattern(rmTmp, "rm -rf /tmp/*"), false);
  assert.equal(matchesPattern(rmTmp, "rm -rf /tmp/../etc"), false);
  assert.equal(matchesPattern(rmTmp, "rm -rf /tmp/a/../b"), false);

  assert.equal(parsePermissionConfig({ bash: { [rmTmp]: "allow" } }).ok, true);
  assert.equal(parsePermissionConfig({ bash: { "regex:": "allow" } }).ok, false);
  assert.equal(parsePermissionConfig({ bash: { "regex:[unclosed": "allow" } }).ok, false);
  assert.equal(parsePermissionConfig({ bash: { "regex:a)|(?:b": "allow" } }).ok, false);
  assert.equal(matchesPattern("regex:a)|(?:b", "a extra"), false);
  assert.equal(matchesPattern("regex:", ""), false);
  assert.equal(matchesPattern("regex:[unclosed", "[unclosed"), false);
  assert.equal(matchesPattern("regex:foo.bar", "foo\nbar"), true);

  // `$` inside regex: stays a regex anchor and is not expanded as an env variable.
  assert.deepEqual(expandPatternVariables("regex:^foo$", CTX), {
    ok: true,
    pattern: "regex:^foo$",
  });

  const layers = layersOf([
    "project",
    {
      bash: {
        "rm -r*": "deny",
        [rmTmp]: "allow",
      },
    },
  ]);
  const allowed = evaluateToolCallDecisions({
    layers,
    toolName: "bash",
    input: { command: "rm -rf /tmp/audit_1 /tmp/audit_2 /tmp/audit_3.log" },
    cwd: CWD,
    home: HOME,
  });
  assert.equal(allowed[0]!.action, "allow");

  const denied = evaluateToolCallDecisions({
    layers,
    toolName: "bash",
    input: { command: "rm -rf /tmp/audit_1 /home/alice/repo /tmp/audit_2" },
    cwd: CWD,
    home: HOME,
  });
  assert.equal(denied[0]!.action, "deny");
});
