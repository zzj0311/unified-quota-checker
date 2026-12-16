import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

test('Windows startup shortcut follows portable releases and preserves the disabled choice', { skip: process.platform !== 'win32' }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'quota-startup-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = String.raw`
    $ErrorActionPreference = 'Stop'
    . $env:QUOTA_TEST_STARTUP_SCRIPT
    $startup = Join-Path $env:QUOTA_TEST_DIR 'Startup'
    $state = Join-Path $env:QUOTA_TEST_DIR 'State'
    $first = Join-Path $env:QUOTA_TEST_DIR 'First release\Start-QuotaTray.vbs'
    $next = Join-Path $env:QUOTA_TEST_DIR 'Next release\Start-QuotaTray.vbs'
    foreach ($launcher in @($first, $next)) {
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($launcher))
        [IO.File]::WriteAllText($launcher, 'Fixture only')
    }
    $link = Join-Path $startup 'UnifiedQuotaChecker.lnk'
    $shell = New-Object -ComObject WScript.Shell
    function Confirm-Launcher([string]$Launcher) {
        $shortcut = $shell.CreateShortcut($link)
        $expected = '//Nologo "' + [IO.Path]::GetFullPath($Launcher) + '"'
        if ($shortcut.Arguments -ne $expected) {
            throw "Expected shortcut arguments [$expected]. Found [$($shortcut.Arguments)]."
        }
        if ($shortcut.TargetPath -ne (Join-Path $env:SystemRoot 'System32\wscript.exe')) {
            throw "Unexpected shortcut target [$($shortcut.TargetPath)]."
        }
    }
    if (-not (Sync-TrayStartup $first $startup $state)) { throw 'Expected startup to default to enabled.' }
    Confirm-Launcher $first
    if (-not (Sync-TrayStartup $next $startup $state)) { throw 'Expected startup to remain enabled.' }
    Confirm-Launcher $next
    if (@(Get-ChildItem -LiteralPath $startup -Filter '*.lnk').Count -ne 1) { throw 'Expected a single shortcut.' }
    if ((Sync-TrayStartup $next $startup $state -Enabled $false) -or [IO.File]::Exists($link)) { throw 'The shortcut was not removed.' }
    if ((Sync-TrayStartup $first $startup $state) -or [IO.File]::Exists($link)) { throw 'The disabled choice was lost.' }
    if (-not (Sync-TrayStartup $next $startup $state -Enabled $true)) { throw 'Could not re-enable startup.' }
    Confirm-Launcher $next
    'Startup verified'
  `;
  const { stdout } = await promisify(execFile)(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-Command', script], {
    windowsHide: true, timeout: 10000, env: {
      ...process.env, QUOTA_TEST_DIR: directory,
      QUOTA_TEST_STARTUP_SCRIPT: fileURLToPath(new URL('../scripts/TrayStartup.ps1', import.meta.url)),
    },
  }).catch(error => assert.fail(error.stderr?.trim() || error.message));
  assert.match(stdout, /Startup verified/);
});
