# Subswapper for Paseo

See how much of each Claude and ChatGPT subscription you've used, add accounts
and switch between them without restarting your sessions.

![Subscriptions with example Claude and Codex accounts](screenshots/subscriptions.png)

## Install

1. Install [Subswapper](https://github.com/lawzava/subswapper#installation)
   on the Paseo daemon host and [set it up](https://github.com/lawzava/subswapper#quick-start)
   with `subswapper setup local`, `subswapper setup hub` or
   `subswapper setup client <hub>`.
2. On Paseo 0.11 or later, turn on **Settings → Plugins → Enable plugins**
   for that daemon.
3. Install the plugin from Git:

   ```sh
   paseo plugin add git:lawzava/subswapper:paseo-plugin
   ```

The plugin looks for `subswapper` in `SUBSWAPPER_BIN`, the daemon's `PATH`,
`~/go/bin` and `~/.local/bin`, in that order.

On Linux, local and hub setup install systemd user services for the proxies
and usage monitor. Without systemd, run `subswapper monitor -proxy` at login
on the machine that holds the accounts. Codex accounts also need `codex` on
that machine's `PATH` to check usage and refresh logins. Windows doesn't
support Claude setup token storage.

## Connect your providers

- For Claude Code, set the Paseo provider command to `subswapper claude`.
- For Codex, open **Subscriptions → Connect Codex to Subswapper**. This needs
  a Subswapper version with `launch-config`. Reload existing Codex sessions
  after connecting.

The Codex button creates a `codex` symlink that reports the real Codex
version so Paseo can enable Auto-review and Goals. It updates the command
and environment of every Codex provider already using that Subswapper
service, keeping the provider IDs. If none matches, it adds a
**Codex (Subswapper)** provider.

Save your existing provider settings before connecting. To undo the change,
restore the previous commands and environment or remove the provider the
plugin added, then reload the affected sessions.

## Usage and switching

- Open the gauge menu in the workspace header to check usage or switch
  a service to its best account.
- **Subscriptions** lists each account's state, available usage windows
  and reset times. Select **Use** to switch to a specific account.
- The Command Center can open **Subscriptions** or switch every service
  to its best account.
- Usage cards and sidebar bars show the account each service's proxy uses.

The plugin runs `subswapper status -json` once a minute for the workspace
header. The **Subscriptions** screen refreshes every minute while open.
Usage cards share a 15-second cache of status results.

Switching accounts, adding accounts and connecting Codex run
`subswapper switch`, `subswapper add` and `subswapper launch-config`
respectively on the daemon host.

For sessions that launch Subswapper, the plugin sets `SUBSWAPPER_SERVICE`
unless already set so Paseo can match the session to its usage card.

A switch affects every session using that service's proxy, including other
machines on the same hub. Running sessions pick it up on their next request.
The [automatic monitor](https://github.com/lawzava/subswapper#how-auto-switching-works)
can switch again later.

## Add an account

Use **Add account** in the workspace header's gauge menu or open
**Subscriptions**. Reusing an account name for the same service replaces
its login.

- For Claude, sign in through a trusted workspace terminal, then paste the
  printed setup token at the prompt. Close the terminal afterwards. Its
  scrollback contains the token.
- For Codex, open the link and approve the device code shown in the
  workspace terminal. You can do this on another device.
- If you have a Claude setup token, select **Add with token**. This also
  works without an open workspace. The plugin sends the token to the Paseo
  daemon over RPC and writes it to `subswapper add` on stdin without
  opening a terminal.

Use only a trusted Paseo daemon and hub. The plugin runs commands on the
daemon host and displays account names, email addresses, usage and login
state in Paseo. On a hub client, Subswapper uploads new credentials to the
hub over Tailscale. The hub stores the credentials and forwards proxied API
requests.

## Troubleshooting

Run `subswapper doctor` on the daemon host to check the proxies, hub
connection, accounts and Paseo providers.

- If Paseo can't find `subswapper`, set `SUBSWAPPER_BIN` for the daemon.
- If Auto-review or Goals are missing, check the Codex version, reconnect
  Codex and reload existing sessions.
- If Paseo's built-in Codex card reports HTTP 401, reload sessions opened
  before the plugin update. For proxied Codex sessions, the plugin sets
  `OPENAI_BASE_URL` to OpenAI's default when unset so the built-in card
  skips the proxy placeholder. Paseo still shows a separate card for the
  daemon's own Codex login. Check **Codex (Subswapper)** for the
  selected account's usage.
- If `codex login` replaced the proxy placeholder, run
  `subswapper home proxy-auth -service codex` to restore it.

## Develop

From the `paseo-plugin` directory:

```sh
npm ci
npm run typecheck
npm test
paseo plugin add "$PWD"
paseo plugin reload subswapper
```
