---
name: mpi-bg-compact
description: Configure the default background compaction switch and summary model across Pi sessions.
---

Open /bg-compact config. Enabled by default controls startup. Summary model lets you search by provider or model, choose a fixed model, or return to Follow session. Each choice saves immediately. Confirm that the provider may receive conversation history and that the user accepts background request costs.

For direct edits, use mpi-bg-compact.json under PI_CODING_AGENT_DIR (default ~/.pi/agent). Example: {"enabled":true,"model":"provider/model-id"}. Omit model to follow the session. A missing file means Off. Reload extensions after edits. Do not overwrite malformed settings without confirmation.

/bg-compact on and /bg-compact off override the switch only for this session. Pi auto-compaction must be enabled.
