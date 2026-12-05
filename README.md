# Unified AI Quota Checker

A native Windows tray app for Codex, Antigravity, Gemini web, Cursor, and Kimi. Click the tray icon for remaining allowances and reset countdowns. Select **Token usage** to see input, output, cache reads, and cache writes where the data source returns them. The same account data is available from the CLI.

## Run it

1. Download and extract the Windows x64 ZIP. It includes `runtime\node.exe`. If Windows blocks extracted scripts, open the ZIP's Properties and choose **Unblock** before extracting. [Download the latest release](https://github.com/zzj0311/unified-quota-checker/releases/latest)
2. Double-click `Start-QuotaTray.vbs` in the extracted folder. If Windows puts the icon in the notification-area overflow, click **Show hidden icons**, then click **AI Quotas**.
3. Connect the accounts below. The tray polls every five minutes. **Refresh** checks immediately and **Quit** closes the tray and its worker.

When running from this source checkout, the launcher also looks for the portable runtime at `G:\build\unifiedQuotaChecker\runtime\node.exe`. Set `QUOTA_NODE_EXE` to override runtime selection. The fallback is Node.js 22.13 or later on `PATH` or the Node runtime from an installed Codex app.

## Update the app

Right-click the tray icon and choose **Check for updates**. If you accept a newer version, the app downloads the public GitHub Release, verifies its SHA-256 checksum, and starts the new portable copy alongside the old one. The updater carries over `accounts.json` and top-level `.mjs` provider extensions. Credential files under `%LOCALAPPDATA%` are shared across portable versions. The launcher in an earlier portable folder opens the active version in the same parent folder. Set `QUOTA_RELEASE_HOME` to choose a different updates directory.

```powershell
node src/cli.mjs show
node src/cli.mjs show --account cursor --json
node src/cli.mjs show --demo
powershell.exe -NoProfile -STA -ExecutionPolicy RemoteSigned -File .\QuotaTray.ps1 -Demo
```

## Connect your accounts

**Edit local credentials** in the tray menu opens `%LOCALAPPDATA%\UnifiedQuotaChecker\credentials.env`. The project folder can stay on Google Drive while this file stays local to Windows. Provide values there or set environment variables before launching. The worker rereads the file at refresh. `QUOTA_ENV_FILE` can point to a different local file.

| Provider | Setup | Usage shown |
| --- | --- | --- |
| Codex | Sign in to the Codex CLI with ChatGPT. Set `QUOTA_CODEX_EXE` if the CLI binary is outside `PATH`. | Subscription windows from the Codex app server. During a failed live check, the last measured window in a recent local session is marked **Last reading**. Recent token totals come from this profile's local session logs. If those are unavailable, the app can show the account activity total from the app server. |
| Antigravity | Install a current Antigravity CLI and sign in once with `agy`. `QUOTA_AGY_EXE` can point to the binary. | Signed-in CLI's `/usage` groups, including Gemini and Claude/GPT, with each reported 5-hour or weekly window. Supported local conversation databases supply token counts for this machine. |
| Gemini web | Set `QUOTA_GEMINI_COOKIE` to the value of the `Cookie` request header from your signed-in Gemini usage page. | 5-hour and weekly quotas when the Gemini app reports them. The usage page supplies percentages and resets. |
| Cursor | Set `QUOTA_CURSOR_COOKIE` to the value of the `Cookie` request header from your signed-in Cursor dashboard. | Billing-cycle allowances, Grok Bot's own reset or trial expiry, and account token totals from usage events. |
| Kimi | Set `KIMI_CODE_API_KEY` from Kimi Code, or set `QUOTA_KIMI_WEB_TOKEN` to the bare access token from your signed-in Kimi web account. Set `options.region` to `international` for credentials issued on `kimi.ai`. Use `options.source` of `web` to choose the web token if both credentials are present. | Kimi's shared monthly total where reported, plus any additional time windows the plan returns. Supported local Kimi Code logs supply token counters. |

To get a Gemini or Cursor session header, open the provider's official usage page in your browser and open **Developer Tools → Network**. Reload the page, select the Gemini `executeQuery` request with usage data or Cursor's `usage-summary` request, then copy the value under **Request Headers → Cookie** to the matching local setting. Copy the value alone. When the session expires, repeat the step after signing in. The checker makes requests directly and needs no browser extension or browser process at refresh time.

The default token history window is seven days. Use `historyDays` in an account's `options` to set 1–30 days. Read/input means uncached input where the data source provides that split. Write/output is the provider's output counter. Cache writes and zero values are displayed only when the source reports them or its format uses omitted protobuf counters for zero. Local log totals describe activity on this machine, and subscription percentages measure the provider's allowance. Each reading includes its scope and time range. Partial histories and stale readings are labeled.

Gemini web is the consumer app. Google AI Studio is a developer workbench for trying models, prototyping applications, and managing Gemini API keys. The Gemini API has separate project-level quotas such as requests per minute, input tokens per minute, and requests per day. You can see them under AI Studio's active rate limits. [Google's Gemini API rate-limit documentation](https://aistudio.google.com/docs/rate-limits)

## Add an account or provider

Copy `accounts.example.json` to `accounts.json` to change the five defaults. Use unique account IDs. Multiple rows can use one provider with separate options. For example, use `cookieEnv` to assign different local environment variable names to two Gemini or Cursor accounts. Gemini supports a numeric `authUser` account index for Google multi-sign-in. Codex's `home` option selects the local CLI profile and its logs. Antigravity's `home` option selects the CLI home, and its usage report reflects the account signed in to that CLI. Kimi supports `apiKeyEnv`, `webTokenEnv`, and `historyHome`.

Add a trusted `.mjs` file under `plugins/`. The registry loads it automatically on restart. Set `defaultAccount: false` for a provider that should appear only if an account is configured. Both the tray and the CLI use the same extension contract.

```js
import { quota } from '../src/model.mjs';

export default {
  apiVersion: 1,
  id: 'my-provider',
  label: 'My Provider',
  async collect(account, { env, request }) {
    const data = await request('https://example.com/account/quota', {
      headers: { authorization: `Bearer ${env[account.options.tokenEnv]}` },
    });
    return {
      source: 'My Provider',
      quotas: [quota({
        id: 'weekly', pool: 'Plan', window: 'Weekly',
        durationMinutes: 10080, resetAt: data.resetAt,
        remainingPercent: data.remainingPercent,
      })],
    };
  },
};
```

An adapter returns `quotas` and optionally `tokenUsage`, `tokenNote`, and `message`. Use `makeTokenUsage` from `src/model.mjs` for reported token counters and `ProviderError` for user-facing errors. `request` supplies an abort signal and a per-request timeout. Extensions execute as local JavaScript with the app's permissions. An extension can define optional setup for future account types without changing the tray or CLI.

## Verify locally

```powershell
node --test
powershell.exe -NoProfile -STA -ExecutionPolicy RemoteSigned -File .\QuotaTray.ps1 -Verify
```

Build a portable ZIP and SHA-256 file outside the synced project folder.

```powershell
.\scripts\Build-Portable.ps1 -OutputDirectory G:\build\unifiedQuotaChecker -Verify
```

GitHub Actions runs the tests, builds the portable ZIP, and smoke-tests the bundled runtime on pushes and pull requests. A pushed `vX.Y.Z` tag that matches `package.json` publishes the ZIP and checksum as a GitHub Release. [Windows CI and release workflow](https://github.com/zzj0311/unified-quota-checker/actions/workflows/windows.yml)

## References

- Native dropdown inspiration and provider research. [CodexBar](https://github.com/steipete/CodexBar), [QuotaBar](https://github.com/QuotaBar/QuotaBar)
- Codex RPC and Antigravity CLI usage groups. [OpenAI app server](https://learn.chatgpt.com/docs/app-server), [Google Antigravity quota command](https://antigravity.google/docs/cli/commands/usage), [Antigravity Windows CLI response](https://github.com/Leopoldius/agy-plugin-manager/blob/main/docs/antigravity_usage.md)
- Gemini's web request and query signature discovery. [CodexBar Gemini app integration](https://github.com/steipete/CodexBar/blob/main/docs/gemini.md), [Gemini Usage](https://github.com/lobner/gemini-usage)
- Cursor's dashboard requests and Grok Bot window. [Cursor source notes](https://github.com/bcharleson/codexbar/blob/main/docs/cursor.md), [Cursor usage report](https://github.com/chocolatemale/cursor-usage)
- Kimi membership reporting and local token record fields. [Kimi provider notes](https://github.com/steipete/CodexBar/blob/main/docs/kimi.md), [Kimi Code usage record](https://github.com/chattymin/PokeTokenBar/issues/386)
- Antigravity conversation database format. [tokscale local reader](https://github.com/junhoyeo/tokscale/blob/main/crates/tokscale-core/src/sessions/antigravity_cli.rs)
