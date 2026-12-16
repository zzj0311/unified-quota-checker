function Sync-TrayStartup {
    param(
        [Parameter(Mandatory)][string]$Launcher,
        [Parameter(Mandatory)][string]$StartupDirectory,
        [Parameter(Mandatory)][string]$StateDirectory,
        [Nullable[bool]]$Enabled = $null
    )

    $shortcutPath = Join-Path $StartupDirectory 'UnifiedQuotaChecker.lnk'
    $disabledPath = Join-Path $StateDirectory 'startup-disabled'
    if ($Enabled -eq $false) {
        [void][IO.Directory]::CreateDirectory($StateDirectory)
        [IO.File]::WriteAllText($disabledPath, '')
    }
    if ($Enabled -ne $true -and [IO.File]::Exists($disabledPath)) {
        if ([IO.File]::Exists($shortcutPath)) { [IO.File]::Delete($shortcutPath) }
        return $false
    }

    $Launcher = [IO.Path]::GetFullPath($Launcher)
    if (-not [IO.File]::Exists($Launcher)) { throw 'The tray launcher was not found.' }
    [void][IO.Directory]::CreateDirectory($StartupDirectory)
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut($shortcutPath)
    $wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
    $arguments = '//Nologo "' + $Launcher + '"'
    $workingDirectory = [IO.Path]::GetDirectoryName($Launcher)
    if ($shortcut.TargetPath -ne $wscript -or $shortcut.Arguments -ne $arguments -or $shortcut.WorkingDirectory -ne $workingDirectory) {
        $shortcut.TargetPath = $wscript
        $shortcut.Arguments = $arguments
        $shortcut.WorkingDirectory = $workingDirectory
        $shortcut.Description = 'Start AI Quotas when you sign in'
        $shortcut.Save()
    }
    if ($Enabled -eq $true -and [IO.File]::Exists($disabledPath)) { [IO.File]::Delete($disabledPath) }
    return $true
}
