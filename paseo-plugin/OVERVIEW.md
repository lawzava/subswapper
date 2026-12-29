[Subswapper](https://github.com/lawzava/subswapper) lets you check Claude
and ChatGPT subscription usage and switch accounts from Paseo without
restarting Claude Code or Codex.

![Subscriptions showing usage and reset times for example Claude and Codex accounts](screenshots/subscriptions.png)

## Features

- Open the gauge menu in the workspace header to check usage or see
  every account's limits and reset times under **Subscriptions**.
- Pick an account yourself or let Subswapper choose the best one.
- Add accounts through a workspace terminal or paste a Claude setup token.
- See the selected accounts in Paseo's usage cards and sidebar.

## Getting started

Requires Paseo 0.11 or later.
[Install and set up Subswapper](https://github.com/lawzava/subswapper#quick-start)
on the Paseo daemon host. Codex accounts need the `codex` CLI on the
machine that holds them. Windows doesn't support Claude setup token storage.

Set the Claude Code provider command to `subswapper claude`. For Codex,
open **Subscriptions → Connect Codex to Subswapper**. This creates a local
symlink and adds or updates Codex provider settings. Reload existing Codex
sessions.

For sessions that launch Subswapper, the plugin sets `SUBSWAPPER_SERVICE`
to match usage to the right service. For Codex, it also sets
`OPENAI_BASE_URL` to OpenAI's default so Paseo's built-in usage card skips
the proxy placeholder. Both settings leave existing values alone.

Use only a trusted daemon and hub. The plugin runs `subswapper` on the
daemon host and shows account names, email addresses and usage in Paseo.
Claude setup tokens appear in terminal scrollback during sign-in or pass
through the daemon if you paste one directly. Hub clients upload credentials
to the hub over Tailscale. Reusing an account name replaces its login.
Switching affects every session sharing that service's proxy.
