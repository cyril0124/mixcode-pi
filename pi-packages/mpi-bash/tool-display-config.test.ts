// The flag mpi-bash reads from mpi-tool-display decides whether bash demands a `description`.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { compactBashCallRowEnabled, TOOL_DISPLAY_CONFIG_FILENAME } from "./tool-display-config.js";

function withAgentDir(config: string | undefined, run: (agentDir: string) => void): void {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "mpi-bash-compact-flag-"));
  try {
    if (config !== undefined) {
      fs.writeFileSync(path.join(agentDir, TOOL_DISPLAY_CONFIG_FILENAME), config);
    }
    run(agentDir);
  } finally {
    fs.rmSync(agentDir, { recursive: true, force: true });
  }
}

test("an absent display config keeps the compact row's label requirement on", () => {
  withAgentDir(undefined, (agentDir) => {
    assert.equal(compactBashCallRowEnabled(agentDir), true);
  });
});

test("a config the display panel wrote keeps the label requirement", () => {
  // The panel writes every key that package accepts, so the mirror has to accept them too.
  withAgentDir(
    '{"compactMode": false, "showRawToolArguments": false, "compactBashCallRow": true, "compactBashCommandHint": true}\n',
    (agentDir) => {
      assert.equal(compactBashCallRowEnabled(agentDir), true);
    },
  );
});

test("the display config decides the requirement", () => {
  withAgentDir('{"compactMode": false, "compactBashCallRow": false}\n', (agentDir) => {
    assert.equal(compactBashCallRowEnabled(agentDir), false, "turning both off drops the label");
  });
  withAgentDir('{"compactBashCallRow": false}\n', (agentDir) => {
    assert.equal(
      compactBashCallRowEnabled(agentDir),
      true,
      "omitted compactMode defaults to on and still displays the bash label",
    );
  });
  withAgentDir('{"compactMode": false}\n', (agentDir) => {
    assert.equal(
      compactBashCallRowEnabled(agentDir),
      true,
      "omitted compactBashCallRow defaults to on and still displays the bash label",
    );
  });
  withAgentDir('{"compactMode": true, "compactBashCallRow": false}\n', (agentDir) => {
    assert.equal(
      compactBashCallRowEnabled(agentDir),
      true,
      "global compact mode also displays the bash label",
    );
  });
  withAgentDir('{"showRawToolArguments": true, "compactBashCallRow": true}\n', (agentDir) => {
    assert.equal(compactBashCallRowEnabled(agentDir), true);
  });
  withAgentDir('{"showRawToolArguments": true}\n', (agentDir) => {
    assert.equal(
      compactBashCallRowEnabled(agentDir),
      true,
      "a missing key uses the owner's default",
    );
  });
});

test("an unreadable or malformed display config leaves the requirement off", () => {
  // The owner rejects unknown keys, so it renders no compact row and bash asks for no label.
  withAgentDir('{"compactBashCallRow": true, "bogus": 1}', (agentDir) => {
    assert.equal(compactBashCallRowEnabled(agentDir), false);
  });
  for (const config of [
    "",
    "{",
    '["compactBashCallRow"]',
    '{"compactBashCallRow": "yes"}',
    '{"compactMode": "yes"}',
  ]) {
    withAgentDir(config, (agentDir) => {
      assert.equal(
        compactBashCallRowEnabled(agentDir),
        false,
        `unusable config ${JSON.stringify(config)} must not demand a label`,
      );
    });
  }
  // A directory in the config's place fails the read with EISDIR, not ENOENT.
  withAgentDir(undefined, (agentDir) => {
    fs.mkdirSync(path.join(agentDir, TOOL_DISPLAY_CONFIG_FILENAME));
    assert.equal(compactBashCallRowEnabled(agentDir), false);
  });
});
