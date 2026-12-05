import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { ProviderError } from './model.mjs';
import { childEnvironment } from './process.mjs';

const exec = promisify(execFile);
const desktopListeners = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$daemon = Join-Path $env:QUOTA_AGY_HOME '.gemini\antigravity\daemon'
$processes = Get-CimInstance Win32_Process -Filter "Name = 'agy.exe' OR Name LIKE 'language_server%.exe'"
$found = 0
$listeners = @(
  foreach ($process in $processes) {
    if ($process.ExecutablePath -notmatch '(?i)[\\/]Antigravity(?:[ _-]IDE|[ _-]App)?[\\/]' -or -not $process.CommandLine) { continue }
    if ($process.Name -eq 'agy.exe' -and $process.CommandLine -notmatch '(?:^|\s)--hub(?:\s|$)') { continue }
    $owner = Invoke-CimMethod -InputObject $process -MethodName GetOwnerSid -ErrorAction SilentlyContinue
    if ($owner.Sid -ne $sid) { continue }
    $found += 1
    $sockets = @(Get-NetTCPConnection -State Listen -OwningProcess $process.ProcessId -ErrorAction SilentlyContinue |
      Where-Object { $_.LocalAddress -in @('127.0.0.1','0.0.0.0','::') })
    $registered = @{}
    foreach ($port in ($sockets | Where-Object LocalAddress -eq '127.0.0.1' | Select-Object -ExpandProperty LocalPort -Unique)) {
      $path = Join-Path $daemon "hub_$port.json"
      try {
        $file = Get-Item -LiteralPath $path
        if ($file.PSIsContainer -or $file.Length -gt 64KB -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
        $hub = Get-Content -Raw -LiteralPath $path | ConvertFrom-Json
      } catch { continue }
      if ($hub.pid -ne $process.ProcessId -or $hub.httpPort -ne $port -or $hub.csrfToken -notmatch '^[A-Za-z0-9._~+/=-]{6,512}$') { continue }
      $registered[[int]$port] = $true
      @{ pid = $process.ProcessId; port = $port; token = $hub.csrfToken }
    }
    foreach ($flags in @(@('hub-port','csrf_token'), @('extension_server_port','extension_server_csrf_token'), @('extension_server_port','csrf_token'))) {
      $portMatch = [Regex]::Match($process.CommandLine, ('(?:^|\s)--' + $flags[0] + '(?:=|\s+)"?([0-9]{1,5})(?="|\s|$)'))
      $tokenMatch = [Regex]::Match($process.CommandLine, ('(?:^|\s)--' + $flags[1] + '(?:=|\s+)"?([A-Za-z0-9._~+/=-]{6,512})(?="|\s|$)'))
      if (-not $portMatch.Success -or -not $tokenMatch.Success) { continue }
      $port = [int]$portMatch.Groups[1].Value
      if ($port -lt 1 -or $port -gt 65535 -or $registered.ContainsKey($port)) { continue }
      if ($sockets.LocalPort -contains $port) { @{ pid = $process.ProcessId; port = $port; token = $tokenMatch.Groups[1].Value } }
    }
  }
)
ConvertTo-Json -InputObject @{ processes = $found; listeners = $listeners } -Compress
`;

export async function desktopAntigravity({ env, home, signal, request, parse }) {
  if (process.platform !== 'win32') throw new ProviderError('The Antigravity desktop source is available on Windows.');
  const powershell = join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  let discovery;
  try {
    const { stdout } = await exec(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand',
      Buffer.from(desktopListeners, 'utf16le').toString('base64')], {
      env: childEnvironment(env, { QUOTA_AGY_HOME: home }), windowsHide: true, signal, timeout: 6000, maxBuffer: 64 * 1024,
    });
    discovery = JSON.parse(stdout.trim());
  } catch { throw new ProviderError('Windows could not check the Antigravity desktop quota service.'); }
  if (!discovery.processes) throw new ProviderError('Open the signed-in Antigravity desktop app and leave it running while refreshing.');
  const candidates = discovery.listeners.filter(item => Number.isInteger(item?.port)
    && item.port > 0 && item.port <= 65535 && /^[A-Za-z0-9._~+/=-]{6,512}$/.test(item.token ?? '')).slice(0, 8);
  if (!candidates.length) throw new ProviderError('Antigravity is running, but the tray could not find its local quota connection.');
  const results = await Promise.allSettled(candidates.map(async ({ pid, port, token }) => {
    const result = await request(`http://127.0.0.1:${port}/exa.language_server_pb.LanguageServerService/RetrieveUserQuotaSummary`, {
      method: 'POST', body: { metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en', ideVersion: 'unknown' } },
      headers: { 'x-codeium-csrf-token': token, 'connect-protocol-version': '1' }, timeoutMs: 3000,
    });
    return { pid, quotas: parse(result) };
  }));
  const sources = new Map(results.flatMap(result => result.value?.quotas.length ? [[result.value.pid, result.value.quotas]] : []));
  if (sources.size === 1) return sources.values().next().value;
  if (sources.size > 1) throw new ProviderError('Multiple Antigravity desktop profiles answered. Close the other profiles and refresh.');
  throw new ProviderError('The running Antigravity app did not return quota. Check the app’s Models panel and refresh.');
}
