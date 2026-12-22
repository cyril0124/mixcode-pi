---
name: mpi-permission
description: Use to configure mpi-permission.json tool permissions.
disable-model-invocation: true
---

# Write mpi-permission.json

Write a valid `mpi-permission.json`.

Ask before writing when the policy is underspecified: which tools, allow vs ask vs deny, which paths or commands. An unspecified scope defaults to Project.

## 1. Pick the file

| Layer | Path | When |
|-------|------|------|
| Project | `<cwd>/.pi/mpi-permission.json` | Default; this workdir, trusted projects only |
| Global | `$PI_CODING_AGENT_DIR/mpi-permission.json` (default `~/.pi/agent/mpi-permission.json`) | Only when explicitly requested for all workdirs |

Read both layers before editing so existing rules and their precedence are understood. Write to the selected layer, preserving unrelated keys. If the project is untrusted, explain that its config will not apply until Pi trusts it; do not silently switch to Global.

Session rules live in memory (`/permission` overlay and "Always allow"). There is no session JSON file. `/permission list` prints them alongside the global and project layers. A pattern that expands to a different string shows `configured → expanded`; one whose variables cannot resolve shows `(unresolved: NAME)`.

## 2. Fail closed

A file that exists but is invalid JSON or an invalid shape **blocks every tool call** until it is fixed. After writing, the bytes must parse. The next agent turn reloads via `before_agent_start`. This turn still uses the cached config, so the new file is not live yet.

## 3. Shape

Root is `"allow"` / `"ask"` / `"deny"`, or an object.

| Form | Meaning |
|------|---------|
| `"<tool>": "allow" \| "ask" \| "deny"` | One action for every call of that tool |
| `"<tool>": { "<pattern>": action, ... }` | Pattern rules; **last matching rule wins**. Put `"*"` first, specific rules after |
| `"$schema": string` | Editor schema ref. Ignored at eval |
| `"<tool>": {}` | Equivalent to omitting the key; parsing drops it |

Keys: real tool names (`bash`, `read`, `edit`, `write`, `grep`, `find`, `ls`, any extension tool), `*` (fallback when the tool has no matching rule of its own), `external_directory`.

The root key `doom_loop` is invalid here. Configure repeated-call protection in global [mpi-stuck-guard.json](../../../mpi-stuck-guard/README.md#doom-loop).

`$schema` for the global file:

```text
extensions/mpi-permission/mpi-permission.schema.json
```

For a project file, use an absolute path to that schema, or omit `$schema`.

For a custom deny message, use `{ "action": "deny", "message": "Ask the user to push manually." }` as the pattern value. A `"*"` pattern applies the message to every call of that tool. See [Denial messages](../../README.md#denial-messages).

## 4. Matching

- `*` = any chars (including `/`), `?` = one char, else literal.
- `regex:<source>` evaluates as a full-subject JavaScript regex (`^(?:<source>)$`, dotAll `s`). Variable expansion is skipped so `$` stays a regex anchor; an empty or invalid regex fails config parsing.
- Patterns expand variables at match time: leading `~` and `$HOME` = home, `$PWD` = session cwd, `$NAME` / `${NAME}` = that environment variable, anywhere in the pattern. Values are inserted verbatim, so `*` inside a value still acts as a wildcard.
- A pattern whose variable is unset or empty matches nothing: the rule is skipped. `$` that starts no name stays literal (`a$1`, `a${}`).
- `\$` is a literal `$` and suppresses expansion, for patterns that target command text containing a reference (`rm \$TMPDIR/*` in JSON: `"rm \\$TMPDIR/*"`).
- Layers concatenate global → project → session. Last match wins across the whole list.
- Unmatched calls default to `allow`. Missing files are a no-op. The package does not intervene.

Per-tool subject:

| Tool | Matched against |
|------|-----------------|
| `bash` | Each AST-parsed command segment (quotes stripped, whitespace normalized, `sudo`/`env`/`command`/`builtin`/`exec` dropped). A compound command takes the most severe segment (`deny` > `ask` > `allow`). |
| `read` / `edit` / `write` / `ls` | Absolute path. Relative patterns match cwd-relative and absolute forms. |
| `grep` / `find` | The search `pattern` input. |
| any other tool | `JSON.stringify(input)`. String-form rules still apply. |

### `external_directory`

When a path-taking tool resolves outside cwd, also evaluate `external_directory` rules. Bash static path args of common file commands (`cd`, `ls`, `cat`, `rm`, `cp`, `mv`, `mkdir`, and related) are scanned too. Combine by severity. The guard is off while the key has no rules, whether absent or `{}`. `"*": "ask"` gates every detected external path. `"../"` matches the parent directory. `"../*"` matches content under it.

## Permission probe

Enable `permission_probe` for the current session with `/permission probe`. It validates the target input and predicts this package's permission decision without executing the target. Other extensions can still block probe calls or the target call. Activation and output details: [Permission probe](../../README.md#permission-probe).

## 5. Templates

Start from a template that matches the policy, then edit. Put `"*"` first in each pattern object. Templates omit the optional `$schema` so they work in project files; preserve an existing valid schema reference.

Default-allow, deny secrets and `git push`:

```json
{
  "*": "allow",
  "bash": { "*": "ask", "git *": "allow", "git push*": "deny" },
  "read": { "*": "allow", "*.env": "deny", "*.env.example": "allow" },
  "edit": { "*": "deny", "src/*": "allow" },
  "external_directory": { "*": "ask", "~/notes/**": "allow" }
}
```

Bash defaults to ask. Read-only git allowed:

```json
{
  "*": "allow",
  "bash": { "*": "ask", "git status*": "allow", "git diff*": "allow", "git log*": "allow" }
}
```

Restrict `edit` / `write` to `src/`:

```json
{
  "edit": { "*": "deny", "src/*": "allow" },
  "write": { "*": "deny", "src/*": "allow" }
}
```

Gate every external path:

```json
{
  "external_directory": { "*": "ask" }
}
```

Write 2-space JSON with a trailing newline. The loader accepts `//` line comments and `/* */` block comments (JSONC); the `/permission` overlay rewrites the file as plain JSON, dropping hand-written comments.
