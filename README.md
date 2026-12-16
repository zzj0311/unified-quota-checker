# Unified AI Quota Checker

A native Windows tray app for Codex, Antigravity, Gemini web, Cursor, and Kimi. Click the tray icon for remaining allowances and reset countdowns. Select **Token usage** to see input, output, cache reads, and cache writes where the data source returns them. The same account data is available from the CLI.

## Run it

1. Download the Windows x64 ZIP and its matching `.zip.sha256` file. Run `Get-FileHash -Algorithm SHA256 -LiteralPath '<path to the ZIP>'` in PowerShell and compare the hash with the first value in the checksum file. [Download the latest release](https://github.com/zzj0311/unified-quota-checker/releases/latest)
2. On the verified ZIP, right-click **Properties**, select **Unblock** if shown, and click **Apply**. Then extract it into a folder you can write to. The ZIP includes `runtime\node.exe`.
3. Double-click `Start-QuotaTray.vbs` in the extracted folder. If Windows puts the icon in the notification-area overflow, click **Show hidden icons**, then click **AI Quotas**.
4. Connect the accounts below. The tray polls every five minutes. **Refresh** checks immediately and **Quit** closes the tray and its worker.

The first normal launch of the portable release enables **Start with Windows** for the current user. The tray opens in the notification area at sign-in. Right-click the tray icon to change this setting. After moving the portable folder, open the launcher at its new location to update the startup shortcut.

When running from this source checkout, the launcher also looks for the portable runtime at `G:\build\unifiedQuotaChecker\runtime\node.exe`. Set `QUOTA_NODE_EXE` to override runtime selection. The fallback is Node.js 22.13 or later on `PATH` or the Node runtime from an installed Codex app.

## Update the app

Right-click the tray icon and choose **Check for updates**. If you accept a newer version, the app downloads the public GitHub Release, verifies its SHA-256 checksum, and starts the new portable copy alongside the old one. The updater carries over `accounts.json` and top-level `.mjs` provider extensions. Credential files under `%LOCALAPPDATA%` are shared across portable versions. Set `QUOTA_RELEASE_HOME` to choose a different updates directory.

After the updated tray starts and its worker responds, it sends superseded copies of the same app in the same folder to the Recycle Bin. It keeps copies that have files missing from the active version, different local settings or extensions, or linked directories. Use the launcher in the current version’s folder. The built-in Windows startup shortcut follows the active version.

If an already-extracted copy from the official release reports a blocked PowerShell installer, choose **Yes** to open its Properties, select **Unblock**, and retry the update. You can also open **Properties** for `scripts\Install-PortableUpdate.ps1` in Explorer. If the tray itself will not open, follow the manual install steps above to extract the verified ZIP again.

```powershell
node src/cli.mjs show
node src/cli.mjs show --account cursor --json
node src/cli.mjs show --demo
powershell.exe -NoProfile -STA -ExecutionPolicy RemoteSigned -File .\QuotaTray.ps1 -Demo
```

## Connect your accounts

The tray refreshes every five minutes while it is running. **Refresh** checks immediately. Each account shows when its displayed reading was updated, or when it was last checked if no reading is available. The app version appears next to **AI Quotas**.

Right-click **AI Quotas → Connect with Chrome**, choose an account, and sign in on the provider’s website. Close the dedicated Chrome windows after signing in, then click **Refresh**. The tray starts Chrome only when refreshing configured profiles. It keeps browser profiles under `%LOCALAPPDATA%\UnifiedQuotaChecker\ChromeProfiles`, outside Google Drive. The default accounts share one dedicated profile. Additional account IDs each get their own profile.

The tray reads usage in Chrome over a private process pipe. Chrome manages the sign-ins. Set `QUOTA_CHROME_EXE` to an absolute path if Chrome is installed in a nonstandard location. **Edit local settings** opens `%LOCALAPPDATA%\UnifiedQuotaChecker\credentials.env` for optional settings, and `QUOTA_ENV_FILE` can point to another local file.

| Provider | Setup | Usage shown |
| --- | --- | --- |
| Codex | The default account uses an existing ChatGPT sign-in from Codex’s `auth.json` if present. For Chrome, choose **Connect with Chrome**, sign in, and open the [Codex Usage tab](https://chatgpt.com/codex/cloud/settings/analytics#usage). Close that window and refresh. | Codex subscription windows. During a failed live check, a recent local reading is marked **Last reading**. Supported local Codex session logs supply token history. |
| Antigravity | Leave the signed-in Antigravity desktop app running on Windows while the tray refreshes. It reads the desktop app’s local quota connection for the default account. | The Gemini and Claude/GPT pools and each reported reset window. Supported local conversation databases supply token counts for this machine. |
| Gemini web | Connect with Chrome and sign in to the Gemini web app. | 5-hour and weekly quotas when the Gemini app reports them. The usage page supplies percentages and resets. |
| Cursor | Connect with Chrome and sign in on the Cursor dashboard. | Billing-cycle and Grok Bot allowances, separate token totals, and estimated total tokens for each included allowance when Cursor reports enough data. |
| Kimi | Connect with Chrome, or set `KIMI_CODE_API_KEY` from Kimi Code. Set `options.region` to `international` for `kimi.ai`. Set `options.source` to `chrome` to choose Chrome when a key is present. | Kimi's shared monthly total where reported, plus any additional time windows the plan returns. Supported local Kimi Code logs supply token counters. |

For terminal setup, `node src/cli.mjs connect --account gemini` opens the corresponding dedicated sign-in window. Legacy options are available in `accounts.json` when needed. Set `options.source` to `cli` for Codex or Antigravity to use their installed CLIs, `cookie` for an existing Gemini or Cursor session header, or `web` for an existing Kimi web token.

### API Balances

Open **Edit local settings** from the tray menu and set `MOONSHOT_CN_API_KEY` for the Kimi China Open Platform or `DEEPSEEK_API_KEY` for DeepSeek. **API Balances** shows the account balance associated with each key. The Kimi Code subscription uses `KIMI_CODE_API_KEY` in **Remaining quota**. [Kimi China balance API](https://platform.kimi.com/docs/api/balance) [DeepSeek balance API](https://api-docs.deepseek.com/api/get-user-balance/)

Use `show --account kimi-cn-balance` or `show --account deepseek-balance` with the CLI to check a single balance. A balance account can use `options.apiKeyEnv` to read a different variable from local settings.

The default token history window is seven days. Use `historyDays` in an account's `options` to set 1–30 days. Read/input means uncached input where the data source provides that split. Write/output is the provider's output counter. Cache writes and zero values are displayed only when the source reports them or its format uses omitted protobuf counters for zero. Local log totals describe activity on this machine, and subscription percentages measure the provider's allowance. Each reading includes its scope and time range. Partial histories and stale readings are labeled.

Cursor defaults to the active billing cycle for Cursor plan tokens and the active week for Grok Bot tokens, when the dashboard supplies those dates. `historyDays` overrides the displayed history window. The dashboard supplies the total for each product. The sampled usage events supply the input, output, and cache breakdown, which can cover fewer events. The estimate uses the dashboard’s included token total divided by the used fraction for the same allowance and period. It varies with the mix of models and token types. [Cursor's explanation of the two allowances](https://forum.cursor.com/t/does-grok-bot-consume-cursor-quota/171742/5)

Codex estimates its active subscription windows using input and output tokens from local Codex events with the same reset time. The tray marks those estimates as partial because other devices, cloud tasks, or shared ChatGPT usage can also affect the allowance. The estimate appears when an active window reports some usage and still has allowance remaining. [OpenAI's guide to usage limits](https://help.openai.com/en/articles/20001625-understanding-chatgpt-and-codex-usage-limits)

Gemini web is the consumer app. Google AI Studio is a developer workbench for trying models, prototyping applications, and managing Gemini API keys. The Gemini API has separate project-level quotas such as requests per minute, input tokens per minute, and requests per day. You can see them under AI Studio's active rate limits. [Google's Gemini API rate-limit documentation](https://aistudio.google.com/docs/rate-limits)

## Add an account or provider

Copy `accounts.example.json` to `accounts.json` to change the default accounts. Use unique account IDs. Multiple rows can use one provider with separate options. Gemini supports a numeric `authUser` account index for Google multi-sign-in. Codex's `home` option selects the local history and the CLI profile if CLI mode is selected. Antigravity's `home` option selects the local history root and the CLI home in CLI mode. Kimi supports `apiKeyEnv`, `webTokenEnv`, and `historyHome`. Legacy Gemini or Cursor cookie mode supports `cookieEnv`.

For Codex, `options.source: "auth"` uses the existing sign-in in `options.home` (or `CODEX_HOME`, which defaults to `~/.codex`). The tray reads the current access token and sends it only to ChatGPT’s Codex usage endpoint. Codex remains responsible for renewing the sign-in. `options.source: "chrome"` uses the dedicated Chrome profile and briefly opens a regular Chrome window during checks. An account using keyring-only storage can use the Chrome option. [Codex credential storage](https://developers.openai.com/codex/auth)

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

An adapter returns `quotas` and optionally `tokenUsage`, `tokenUsageGroups`, `tokenNote`, and `message`. Each token usage group has a `label` and can supply `tokenUsage` or a `tokenNote`. Use `makeTokenUsage` from `src/model.mjs` for reported token counters and `ProviderError` for user-facing errors. `request` supplies an abort signal and a per-request timeout. A `browserEntry(account)` function adds a Chrome connection menu item. During collection, `browser.withPage` can make same-origin requests or read responses for explicitly selected paths in the account's dedicated profile. Extensions execute as local JavaScript with the app's permissions.

A provider with `kind: 'balance'` appears in **API Balances**. It returns `quotas: []` and a `balances` array with `currency`, `total`, and labeled `components` for each balance. The registry adds default balance providers to older configurations. Set `defaultAccount: false` for a balance extension that requires an explicit account entry.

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

To build with Authenticode signatures, pass `-SigningCertificateThumbprint` for a trusted code-signing certificate with a private key in `Cert:\CurrentUser\My` and `-SigningTimestampServer` for its publisher's Authenticode timestamp URL. The build signs and validates the packaged PowerShell scripts before creating the ZIP and its checksum. [PowerShell script signing](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.core/about/about_signing)

## References

- Native dropdown inspiration and provider research. [CodexBar](https://github.com/steipete/CodexBar), [QuotaBar](https://github.com/QuotaBar/QuotaBar)
- Codex RPC and Antigravity CLI usage groups. [OpenAI app server](https://learn.chatgpt.com/docs/app-server), [Google Antigravity quota command](https://antigravity.google/docs/cli/commands/usage), [Antigravity Windows CLI response](https://github.com/Leopoldius/agy-plugin-manager/blob/main/docs/antigravity_usage.md)
- Gemini's web request and query signature discovery. [CodexBar Gemini app integration](https://github.com/steipete/CodexBar/blob/main/docs/gemini.md), [Gemini Usage](https://github.com/lobner/gemini-usage)
- Cursor's dashboard requests and Grok Bot window. [Cursor source notes](https://github.com/bcharleson/codexbar/blob/main/docs/cursor.md), [Cursor usage report](https://github.com/chocolatemale/cursor-usage)
- Kimi membership reporting and local token record fields. [Kimi provider notes](https://github.com/steipete/CodexBar/blob/main/docs/kimi.md), [Kimi Code usage record](https://github.com/chattymin/PokeTokenBar/issues/386)
- Antigravity conversation database format. [tokscale local reader](https://github.com/junhoyeo/tokscale/blob/main/crates/tokscale-core/src/sessions/antigravity_cli.rs)
