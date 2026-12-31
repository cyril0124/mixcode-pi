---
name: mpi-bg-compact
description: Configure persistent background compaction or change the summary model for one Pi session.
---

Use /bg-compact config to save On or Off for the current and future sessions. Explain that background requests may cost tokens. Do not enable them without consent.

For direct edits, use mpi-bg-compact.json under PI_CODING_AGENT_DIR (default ~/.pi/agent). The entire file is {"enabled":true} or {"enabled":false}. A missing file means Off. Reload extensions to apply file edits. Do not overwrite malformed settings without confirmation.

/bg-compact on and /bg-compact off affect only this session. The default model follows the session. Before using /bg-compact model provider/model, confirm the provider may receive conversation history. Run /bg-compact on after changing models. Pi auto-compaction must be enabled.
