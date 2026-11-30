# Providers, models, and accounts

Dalang runs the official coding-agent CLIs with the accounts you sign into on your machine. Each provider’s plan and usage limits still apply.

## Install and sign in

| Provider | Install | Sign in |
| --- | --- | --- |
| Claude Code | [Claude Code setup](https://code.claude.com/docs/en/setup) | `claude auth login` |
| Codex CLI | [Codex CLI setup](https://developers.openai.com/codex/cli) | `codex login` |
| Antigravity CLI | [Antigravity CLI setup](https://antigravity.google/docs/cli/overview) | Run `agy` and follow the interactive sign-in. |

Use the same terminal environment where you will start Dalang. Run `dalang doctor` after signing in. From the team room, use `/config` to recheck CLI status. In the browser, use **Config → Agents → Refresh CLI status**. If using WSL 2, install and sign in inside WSL.

Docker ships the three CLIs and keeps their sign-ins inside the container. [Docker sign-in commands](INSTALL.md#run-with-docker)

### Native Windows providers

Start Dalang from PowerShell after [installing it on Windows](INSTALL.md#native-windows). Install and sign in to Windows provider CLIs in Windows; WSL logins belong to the separate Linux environment. Dalang searches the Windows PATH for native `.exe` and `.com` binaries, including paths containing spaces. It also checks the native executable in Claude Code's standard npm installation directory. Arbitrary `.cmd` and `.ps1` launchers are not supported by the native runner; use a native provider executable or WSL 2.

Use `Get-Command claude,codex,agy -All` to inspect installed launchers, then `dalang doctor` to confirm what Dalang can run. The Linux desktop-keyring opt-in described below applies to Linux confinement. Windows task execution uses the separate unconfined consent control.

## Update provider CLIs

Use `/update clis` (or `/update all`) in the terminal room, `dalang update --clis` (or `dalang update --all`) from the shell, or **Config → Agents → Update CLI** in the browser on an installed provider. Dalang runs `claude update`, `codex update`, or `agy update` on every connected CLI (`installed && loggedIn`) and refreshes the displayed versions. Let active turns finish (or stop them with `Esc` / `/stop`) before updating. If your CLI installation is managed by a package manager that requires separate updates or elevated permissions, update it through that package manager and refresh its status in Dalang.

For browser chat images, select Claude Code or Codex in the composer. [Attach images](USAGE.md#attach-images)

### Antigravity CLI on Linux

The Linux sandbox needs `xdg-dbus-proxy` and an active desktop session to connect Antigravity to the Secret Service. Install the package with `sudo apt install xdg-dbus-proxy` or `sudo dnf install xdg-dbus-proxy`. In **Config → Security**, enable **Allow Antigravity to read the desktop keyring** only if you want to grant this access. The service exposes the full desktop keyring. With access disabled, tasks can route to their configured fallback. [Antigravity keyring details](SANDBOX.md#antigravity-keyring-exposure-opt-in)

## Choose a model and route tasks

1. In **Config → Team**, edit a profile or create one. Choose the provider and a model from that CLI. Set reasoning effort if the model supports it.
2. Keep the default parallel limits initially or adjust **Max parallel tasks** to fit the account. The profile also controls role instructions, permissions, and timeouts.
3. In **Config → Task routing**, match a task role and complexity to a primary profile. Put specific rules above broader rules because Dalang uses the first match. A task can also name a profile override in **Plan**.
4. Set a fallback provider, model, and effort on the profile or the routing rule. For example, match low-complexity engineering tasks to a Codex profile, high-complexity engineering tasks to a Claude Code profile, and set a backup for either rule if you have another signed-in account.

Model and effort options come from the CLI. If a saved model is marked **(unavailable)**, refresh status and choose a model the CLI still reports. Some models offer a context variant, such as **Use 1M context**, on the same profile. Use `/model` in the terminal or the model chip in the browser to choose a CLI, model, and reasoning effort for the Lead. Use `/config` in the terminal for team models and effort. The terminal team editor also sets a fallback provider, model, effort, and account directory for each role. The browser additionally exposes task routing.

### Configure fallbacks for all roles

Set each role's fallback in the terminal under **/config → Agent team → role → Fallback**, or edit its profile in the browser under **Config → Agents → Team**. Choose a provider, model, effort, and optional account directory, or turn the fallback off. Ask and Auto use the Lead's fallback when Claude reports a quota limit, Codex reports HTTP 429 or a usage limit. The Lead tries its selected provider first, even if a cached usage reading is exhausted. The fallback receives the saved conversation. Choose a different provider or a separately signed-in account directory. Sonnet and Opus on the same Claude account share the account quota. The session keeps its preferred provider for the next question.

## Use separate accounts

Create a profile per account and give it a dedicated **Account config directory**. Sign in using that same directory before you select the profile in Dalang.

```bash
CLAUDE_CONFIG_DIR="$HOME/.claude-work" claude auth login
CODEX_HOME="$HOME/.codex-work" codex login
AGY_CONFIG_DIR="$HOME/.agy-work" XDG_CONFIG_HOME="$HOME/.agy-work" agy
```

Run the line for your provider. Enter the corresponding directory in the profile. If you want to use this account as a fallback, select the directory on the fallback target for that provider.

For Windows, run the corresponding login in a separate PowerShell terminal, then enter that absolute account directory in the profile. Close the login terminal afterward so these temporary environment variables do not affect the terminal used to launch Dalang.

```powershell
$env:CLAUDE_CONFIG_DIR = Join-Path $env:USERPROFILE '.claude-work'
claude auth login

$env:CODEX_HOME = Join-Path $env:USERPROFILE '.codex-work'
codex login

$env:AGY_CONFIG_DIR = Join-Path $env:USERPROFILE '.agy-work'
$env:XDG_CONFIG_HOME = $env:AGY_CONFIG_DIR
agy
```

Dalang keeps quota readings, cooldowns, and parallel slots separate for each provider and account directory. The sandbox lets the CLI write to its config directory to maintain login state. Use a dedicated folder because Dalang rejects broad or sensitive directories, including the home directory, credential folders, and Git checkouts. [Sandbox and permissions](SANDBOX.md)

## Read quota and cost figures

The terminal header shows the 5-hour and weekly quota left for each available CLI. Use `/config` to change the refresh interval. In the browser, open **Details** on the limits bar to see any reported reset times and **Config → Agents** to refresh status or clear a cooldown. [Settings and statistics](USAGE.md#settings-and-statistics)

Open **Statistics** to compare providers and projects by runtime, failures, fallbacks, and captured tokens. **Runs (L / E / F / R)** breaks the total down into Lead, execution, fix, and review runs. Lead turns include Ask, Quick planning, and Full discussion and planning. Dalang can recover historical Lead usage from saved technical logs when those logs are available and readable. The CLI may omit some usage fields.

A Codex turn's tokens are the sum of every model request in that turn, with cached input counted apart. Builds before this fix kept only the last request of an interactive Codex session, so their stored Codex token counts and cost estimates are far too low. Those stored numbers are not recalculated. The fix is on `main` and not yet released.

Dalang shows costs on an API-equivalent basis using reported amounts or reference model rates. Check your provider account for actual subscription charges.
