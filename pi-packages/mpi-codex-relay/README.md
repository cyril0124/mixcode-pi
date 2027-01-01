# Codex Relay

The `codex-relay` provider sends requests to the configured relay using the access token from `~/.codex/auth.json`. Use a relay you trust to receive that token.

1. Put `codex` on `PATH` and log in with the Codex CLI.
2. Set the top-level `openai_base_url` in `~/.codex/config.toml` to your relay's absolute HTTPS base URL.
3. Start Pi and select a model from `codex-relay`.

If `config.toml` is missing or has no top-level `openai_base_url`, the extension skips registration without reading credentials or logging a warning.

An unreadable or malformed configuration, an invalid URL, or missing or invalid credentials prevent registration. Tabs in the same process share one warning for consecutive identical failures per configuration file. Successful registration or disabling the relay resets that warning.
