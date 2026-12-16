param([switch]$Demo, [switch]$Verify, [string]$PreviewPath)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()

$root = $PSScriptRoot
. (Join-Path $root 'scripts\TrayStartup.ps1')
$appVersion = (Get-Content -Raw -LiteralPath (Join-Path $root 'package.json') | ConvertFrom-Json).version
function Find-NodeRuntime {
    if ($env:QUOTA_NODE_EXE) { return $env:QUOTA_NODE_EXE }
    $portablePaths = @((Join-Path $root 'runtime\node.exe'), 'G:\build\unifiedQuotaChecker\runtime\node.exe')
    foreach ($portable in $portablePaths) {
        if ([IO.File]::Exists($portable)) { return $portable }
    }
    $nodeCommand = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($nodeCommand) { return $nodeCommand.Source }
    $package = try { Get-AppxPackage -Name 'OpenAI.CodexPrimaryRuntime' -ErrorAction Stop | Select-Object -First 1 } catch { $null }
    if ($package) { return (Join-Path $package.InstallLocation 'dependencies\node\bin\node.exe') }
}
$nodePath = Find-NodeRuntime
if (-not $nodePath -or -not [IO.File]::Exists($nodePath)) {
    $message = "The portable runtime was not found.`r`n`r`nPlace a standalone Node.js 22.13+ node.exe in G:\build\unifiedQuotaChecker\runtime or set QUOTA_NODE_EXE to its location."
    if ($Verify -or $PreviewPath) { throw $message }
    [void][Windows.Forms.MessageBox]::Show($message, 'AI Quotas')
    exit 1
}

function Color([string]$Hex) { [Drawing.ColorTranslator]::FromHtml($Hex) }
$background = Color '#10141D'
$cardColor = Color '#1B2230'
$trackColor = Color '#303B50'
$primaryText = Color '#F3F6FC'
$secondaryText = Color '#AAB7CF'
$accent = Color '#82E8CE'
$warningColor = Color '#FFD08B'
$lowColor = Color '#FB9CA4'
$font = [Drawing.Font]::new('Segoe UI', 10)
$fontSmall = [Drawing.Font]::new('Segoe UI', 9)
$fontStrong = [Drawing.Font]::new('Segoe UI Semibold', 11)
$fontTitle = [Drawing.Font]::new('Segoe UI Semibold', 20)
$fontNumber = [Drawing.Font]::new('Segoe UI Semibold', 13)
$dot = ' ' + [char]0x00B7 + ' '
$unknown = [string][char]0x2014
$script:worker = $null
$script:pending = $null
$script:updateWorker = $null
$script:updatePending = $null
$script:updateMode = $null
$script:nextLauncher = $null
$script:cleanupPending = $false
$script:snapshot = $null
$script:lastError = $null
$script:browserNotice = $null
$script:activeView = 'quota'
$script:nextRefresh = [DateTime]::UtcNow
$script:resetLabels = [Collections.Generic.List[Windows.Forms.Label]]::new()

function New-Label([string]$Text, $Font, $Color, [int]$X, [int]$Y, [int]$Width, [int]$Height) {
    $label = [Windows.Forms.Label]::new()
    $label.Text = $Text
    $label.Font = $Font
    $label.ForeColor = $Color
    $label.AutoEllipsis = $true
    $label.SetBounds($X, $Y, $Width, $Height)
    return $label
}

function New-Button([string]$Text, [int]$X, [int]$Y, [int]$Width, [int]$Height) {
    $button = [Windows.Forms.Button]::new()
    $button.Text = $Text
    $button.SetBounds($X, $Y, $Width, $Height)
    $button.FlatStyle = 'Flat'
    $button.FlatAppearance.BorderColor = $trackColor
    $button.FlatAppearance.MouseOverBackColor = $trackColor
    $button.BackColor = $cardColor
    $button.ForeColor = $primaryText
    $button.Font = $fontSmall
    $button.Cursor = [Windows.Forms.Cursors]::Hand
    return $button
}

function New-QuotaIcon {
    $bitmap = [Drawing.Bitmap]::new(32, 32)
    $graphics = [Drawing.Graphics]::FromImage($bitmap)
    $ink = [Drawing.SolidBrush]::new($accent)
    $face = [Drawing.SolidBrush]::new((Color '#25314B'))
    $png = [IO.MemoryStream]::new()
    try {
        $graphics.SmoothingMode = 'AntiAlias'
        $graphics.FillEllipse($face, 0, 0, 32, 32)
        $graphics.FillRectangle($ink, 7, 17, 4, 7)
        $graphics.FillRectangle($ink, 14, 12, 4, 12)
        $graphics.FillRectangle($ink, 21, 7, 4, 17)
        $bitmap.Save($png, [Drawing.Imaging.ImageFormat]::Png)
        $stream = [IO.MemoryStream]::new()
        $writer = [IO.BinaryWriter]::new($stream)
        try {
            $writer.Write([uint16]0)
            $writer.Write([uint16]1)
            $writer.Write([uint16]1)
            $writer.Write([byte[]]@(32, 32, 0, 0))
            $writer.Write([uint16]1)
            $writer.Write([uint16]32)
            $writer.Write([uint32]$png.Length)
            $writer.Write([uint32]22)
            $writer.Write($png.ToArray())
            $stream.Position = 0
            $icon = [Drawing.Icon]::new($stream)
            try { return $icon.Clone() } finally { $icon.Dispose() }
        } finally { $writer.Dispose() }
    } finally { $png.Dispose(); $ink.Dispose(); $face.Dispose(); $graphics.Dispose(); $bitmap.Dispose() }
}

$form = [Windows.Forms.Form]::new()
$form.Text = 'AI Quotas'
$form.FormBorderStyle = 'None'
$form.ShowInTaskbar = $false
$form.StartPosition = 'Manual'
$form.TopMost = $true
$form.ClientSize = [Drawing.Size]::new(438, 640)
$form.BackColor = $background
$form.Font = $font
$form.KeyPreview = $true
$tooltip = [Windows.Forms.ToolTip]::new()

$title = New-Label 'AI Quotas' $fontTitle $primaryText 16 9 135 43
$form.Controls.Add($title)
$versionLabel = New-Label "v$appVersion" $fontSmall $secondaryText 151 18 110 28
$versionLabel.TextAlign = 'MiddleLeft'
$form.Controls.Add($versionLabel)
$refreshButton = New-Button 'Refresh' 338 16 83 29
$form.Controls.Add($refreshButton)
$summaryLabel = New-Label 'Checking accounts...' $fontSmall $secondaryText 18 51 402 21
$form.Controls.Add($summaryLabel)
$quotaButton = New-Button 'Remaining quota' 17 83 123 29
$tokenButton = New-Button 'Token usage' 146 83 105 29
$balanceButton = New-Button 'API Balances' 257 83 108 29
$viewButtons = @{ quota = $quotaButton; tokens = $tokenButton; balances = $balanceButton }
$form.Controls.AddRange(@($quotaButton, $tokenButton, $balanceButton))

$list = [Windows.Forms.FlowLayoutPanel]::new()
$list.FlowDirection = 'TopDown'
$list.WrapContents = $false
$list.AutoScroll = $true
$list.SetBounds(12, 123, 421, 508)
$list.Anchor = 'Top,Bottom,Left,Right'
$list.Padding = [Windows.Forms.Padding]::new(5, 1, 5, 5)
$form.Controls.Add($list)

function Get-Instant($Value) {
    if ($Value -is [DateTime]) { return [DateTimeOffset]$Value }
    if ($Value) { return [DateTimeOffset]::Parse($Value, [Globalization.CultureInfo]::InvariantCulture) }
    return $null
}

function Update-ResetLabel($Label) {
    $target = Get-Instant $Label.Tag.At
    if ($null -eq $target) { $Label.Text = 'Reset time unavailable'; return }
    $tooltip.SetToolTip($Label, $target.LocalDateTime.ToString('ddd, MMM d, yyyy HH:mm:ss zzz'))
    $minutes = [int][Math]::Ceiling(($target - [DateTimeOffset]::Now).TotalMinutes)
    if ($minutes -le 0) {
        $Label.Text = if ($Label.Tag.Expiry) { 'Trial expired' } else { 'Reset time passed ' + $dot.Trim() + ' refresh for a new reading' }
        return
    }
    $days = [Math]::Floor($minutes / 1440)
    $hours = [Math]::Floor(($minutes % 1440) / 60)
    $time = if ($days) { "${days}d ${hours}h" } elseif ($hours) { "${hours}h $($minutes % 60)m" } else { "${minutes}m" }
    $Label.Text = if ($Label.Tag.Expiry) { "Expires in $time" } else { "Resets in $time" }
}

function New-QuotaCard($Account) {
    $card = [Windows.Forms.Panel]::new()
    $card.BackColor = $cardColor
    $card.Width = 385
    $card.Margin = [Windows.Forms.Padding]::new(0, 0, 0, 9)
    $heading = New-Label $Account.label $fontStrong $primaryText 13 10 251 27
    $card.Controls.Add($heading)
    $y = 39
    if ($Account.status -ne 'ok') {
        $statusText = switch ($Account.status) { 'stale' { 'Last reading' } 'partial' { 'Limited data' } default { 'Unavailable' } }
        $status = New-Label $statusText $fontSmall $warningColor 252 13 119 24
        $status.TextAlign = 'MiddleRight'
        $card.Controls.Add($status)
    }
    $checkedAt = Get-Instant $Account.checkedAt
    if ($checkedAt) {
        $prefix = if ($Account.status -eq 'unavailable') { 'Checked' } else { 'Updated' }
        $localTime = $checkedAt.ToLocalTime()
        $timestamp = New-Label "$prefix $($localTime.ToString('MMM d, HH:mm'))" $fontSmall $secondaryText 13 $y 358 22
        $tooltip.SetToolTip($timestamp, "$prefix $($localTime.ToString('yyyy-MM-dd HH:mm:ss zzz'))")
        $card.Controls.Add($timestamp)
        $y += 28
    }
    if ($Account.message) {
        $message = New-Label $Account.message $fontSmall $warningColor 13 $y 358 39
        $tooltip.SetToolTip($message, $Account.message)
        $card.Controls.Add($message)
        $y += 46
    }
    if ($Account.kind -eq 'balance') {
        foreach ($balance in $Account.balances) {
            $total = "$($balance.currency) $($balance.total)"
            $card.Controls.Add((New-Label 'Available balance' $fontSmall $secondaryText 13 $y 358 21))
            $card.Controls.Add((New-Label $total $fontNumber $accent 13 ($y + 21) 358 30))
            $y += 56
            foreach ($part in $balance.components) {
                $card.Controls.Add((New-Label "$($part.label) $($balance.currency) $($part.amount)" $fontSmall $secondaryText 13 $y 358 22))
                $y += 23
            }
            $y += 8
        }
        if ($Account.apiAvailable -is [bool]) {
            $availability = if ($Account.apiAvailable) { 'API calls available' } else { 'API calls unavailable' }
            $availabilityColor = if ($Account.apiAvailable) { $secondaryText } else { $warningColor }
            $card.Controls.Add((New-Label $availability $fontSmall $availabilityColor 13 $y 358 22))
            $y += 24
        }
    } elseif ($script:activeView -eq 'tokens') {
        $groups = if ($Account.tokenUsageGroups) { @($Account.tokenUsageGroups) } else { @($Account) }
        foreach ($group in $groups) {
            if ($Account.tokenUsageGroups) {
                $card.Controls.Add((New-Label $group.label $fontStrong $primaryText 13 $y 355 26))
                $y += 28
            }
            $tokens = $group.tokenUsage
            if ($null -ne $tokens) {
                $sourceText = $tokens.scope
                $dashboardTotal = $tokens.dashboardTotalTokens
                if ($tokens.partial -and $null -eq $dashboardTotal) { $sourceText += $dot + 'Partial' }
                $card.Controls.Add((New-Label $sourceText $fontSmall $secondaryText 13 $y 355 25))
                $y += 23
                if ($tokens.startAt -and $tokens.endAt) {
                    $from = (Get-Instant $tokens.startAt).LocalDateTime.ToString('MMM d, HH:mm')
                    $to = (Get-Instant $tokens.endAt).LocalDateTime.ToString('MMM d, HH:mm')
                    $card.Controls.Add((New-Label "$from to $to" $fontSmall $secondaryText 13 $y 350 24))
                    $y += 31
                }
                if ($null -ne $dashboardTotal) {
                    $totalText = 'Dashboard total {0:N0} tokens' -f $dashboardTotal
                    $card.Controls.Add((New-Label $totalText $fontStrong $primaryText 13 $y 358 26))
                    $y += 30
                }
                $pairs = [ordered]@{ 'Read / input' = $tokens.input; 'Write / output' = $tokens.output; 'Cache read' = $tokens.cacheRead; 'Cache write' = $tokens.cacheWrite }
                if ($null -ne $tokens.aggregateTokens) { $pairs = [ordered]@{ 'Total tokens' = $tokens.aggregateTokens } }
                if ($null -ne $dashboardTotal -and @($pairs.Values | Where-Object { $null -ne $_ }).Count -eq 0) { $pairs.Clear() }
                $column = 0
                foreach ($name in $pairs.Keys) {
                    $x = 13 + 179 * $column
                    $value = if ($null -eq $pairs[$name]) { $unknown } else { '{0:N0}' -f $pairs[$name] }
                    $card.Controls.Add((New-Label $name $fontSmall $secondaryText $x $y 165 21))
                    $card.Controls.Add((New-Label $value $fontNumber $primaryText $x ($y + 19) 165 27))
                    $column = 1 - $column
                    if ($column -eq 0) { $y += 53 }
                }
                if ($column -ne 0) { $y += 53 }
                if ($tokens.note) {
                    $card.Controls.Add((New-Label $tokens.note $fontSmall $secondaryText 13 $y 357 37))
                    $y += 43
                }
            } elseif ($group.tokenNote) {
                $card.Controls.Add((New-Label $group.tokenNote $fontSmall $secondaryText 13 $y 357 42))
                $y += 45
            }
        }
    } else {
        foreach ($q in $Account.quotas) {
            $rowTitle = if ($q.pool -eq $Account.label) { $q.window } else { $q.pool + $dot + $q.window }
            $rowName = New-Label $rowTitle $font $primaryText 13 $y 260 24
            $tooltip.SetToolTip($rowName, $rowTitle)
            $card.Controls.Add($rowName)
            $known = $null -ne $q.remainingPercent
            $percentage = if ($known) { [double]$q.remainingPercent } else { 0.0 }
            $shade = if (-not $known) { $secondaryText } elseif ($percentage -le 20) { $lowColor } elseif ($percentage -le 40) { $warningColor } else { $accent }
            $metric = if ($known) { ('{0:0.#}%' -f $percentage) } else { $unknown }
            $remaining = New-Label $metric $fontStrong $shade 270 $y 102 24
            $remaining.TextAlign = 'MiddleRight'
            if ($null -ne $q.remaining) { $tooltip.SetToolTip($remaining, "$($q.remaining) of $($q.limit) $($q.unit) remaining") }
            $card.Controls.Add($remaining)
            $track = [Windows.Forms.Panel]::new()
            $track.SetBounds(13, ($y + 28), 358, 5)
            $track.BackColor = $trackColor
            if ($percentage -gt 0) {
                $fill = [Windows.Forms.Panel]::new()
                $fill.SetBounds(0, 0, [Math]::Max(1, [Math]::Round(358 * $percentage / 100)), 5)
                $fill.BackColor = $shade
                $track.Controls.Add($fill)
            }
            $card.Controls.Add($track)
            $reset = New-Label '' $fontSmall $secondaryText 13 ($y + 38) 358 21
            $reset.Tag = @{ At = $(if ($q.expiresAt) { $q.expiresAt } else { $q.resetAt }); Expiry = [bool]$q.expiresAt }
            Update-ResetLabel $reset
            $script:resetLabels.Add($reset)
            $card.Controls.Add($reset)
            $y += 68
            if ($null -ne $q.estimatedTotalTokens) {
                $estimateText = 'Estimated total {0:N0} tokens' -f $q.estimatedTotalTokens
                if ($q.estimatePartial) { $estimateText += $dot + 'Partial history' }
                $estimate = New-Label $estimateText $fontSmall $secondaryText 13 ($y - 7) 358 24
                $estimateNote = if ($q.estimateNote) { $q.estimateNote } else { 'Included tokens recorded this period divided by the used fraction. The estimate depends on the mix of models and token types.' }
                $tooltip.SetToolTip($estimate, $estimateNote)
                $card.Controls.Add($estimate)
                $y += 26
            }
        }
    }
    $card.Height = [Math]::Max(58, $y + 4)
    return $card
}

function Get-ViewAccounts {
    $balances = $script:activeView -eq 'balances'
    $script:snapshot.accounts | Where-Object { ($_.kind -eq 'balance') -eq $balances }
}

function Update-Summary {
    $refreshButton.Enabled = $null -eq $script:pending
    if ($connectMenu) { $connectMenu.Enabled = ($null -eq $script:pending -and $connectMenu.DropDownItems.Count -gt 0) }
    if ($script:pending) { $summaryLabel.Text = 'Checking accounts...'; return }
    if ($script:lastError) { $summaryLabel.Text = $script:lastError; $tooltip.SetToolTip($summaryLabel, $script:lastError); return }
    if ($script:browserNotice) { $summaryLabel.Text = $script:browserNotice; $tooltip.SetToolTip($summaryLabel, $script:browserNotice); return }
    if ($script:snapshot) {
        $time = (Get-Instant $script:snapshot.generatedAt).LocalDateTime.ToString('HH:mm')
        $accounts = @(Get-ViewAccounts)
        $readable = @($accounts | Where-Object { $_.status -eq 'ok' }).Count
        $label = if ($script:snapshot.demo) { 'Sample data' } else { "$readable of $($accounts.Count) accounts current" }
        $summaryLabel.Text = $label + $dot + "Checked $time"
        $tooltip.SetToolTip($summaryLabel, '')
    }
}

function Show-Snapshot {
    foreach ($view in $viewButtons.Keys) {
        $selected = $view -eq $script:activeView
        $viewButtons[$view].ForeColor = if ($selected) { $accent } else { $primaryText }
        $viewButtons[$view].AccessibleDescription = if ($selected) { 'Selected view' } else { '' }
    }
    $scroll = -$list.AutoScrollPosition.Y
    $list.SuspendLayout()
    try {
        foreach ($control in @($list.Controls)) { $control.Dispose() }
        $script:resetLabels.Clear()
        foreach ($account in (Get-ViewAccounts)) { $list.Controls.Add((New-QuotaCard $account)) }
    } finally { $list.ResumeLayout($true) }
    $list.AutoScrollPosition = [Drawing.Point]::new(0, $scroll)
    Update-Summary
}

function Start-Worker {
    if ($script:worker) { $script:worker.Dispose() }
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $nodePath
    $info.WorkingDirectory = $root
    $info.Arguments = 'src/cli.mjs worker'
    if ($Demo -or $Verify -or $PreviewPath) { $info.Arguments += ' --demo' }
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardInput = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = [Text.Encoding]::UTF8
    $script:worker = [Diagnostics.Process]::Start($info)
    $script:worker.BeginErrorReadLine()
}

function Send-WorkerCommand([string]$Command) {
    if ($script:pending) { return }
    $script:nextRefresh = [DateTime]::UtcNow.AddMinutes(5)
    $script:browserNotice = $null
    try {
        if (-not $script:worker -or $script:worker.HasExited) { Start-Worker }
        $script:worker.StandardInput.WriteLine($Command)
        $script:worker.StandardInput.Flush()
        $script:pending = $script:worker.StandardOutput.ReadLineAsync()
        $timer.Interval = 150
    } catch { $script:lastError = 'Could not start the quota worker.' }
    Update-Summary
}

function Request-Refresh([bool]$Force) {
    Send-WorkerCommand $(if ($Force) { 'refresh' } else { 'cached' })
}

function Update-ConnectMenu {
    if (-not $connectMenu) { return }
    foreach ($item in @($connectMenu.DropDownItems)) { $item.Dispose() }
    foreach ($account in $script:snapshot.accounts) {
        if (-not $account.canConnect) { continue }
        $item = [Windows.Forms.ToolStripMenuItem]::new([string]$account.label)
        $item.Tag = $account.id
        $item.Add_Click({ param($sender, $eventArgs) Send-WorkerCommand ('connect ' + $sender.Tag) })
        [void]$connectMenu.DropDownItems.Add($item)
    }
}

function Receive-Refresh {
    if (-not $script:pending -or -not $script:pending.IsCompleted) { return }
    $pending = $script:pending
    $script:pending = $null
    $timer.Interval = 2500
    try {
        $line = $pending.GetAwaiter().GetResult()
        if (-not $line) { throw 'The quota worker stopped.' }
        $result = ConvertFrom-Json -InputObject $line
        if ($result.error) { $script:lastError = $result.error; Update-Summary; return }
        $script:lastError = $null
        if ($result.browserOpened) {
            $script:browserNotice = 'Sign in, close the dedicated Chrome window, then refresh.'
            Update-Summary
            return
        }
        $script:snapshot = $result
        Update-ConnectMenu
        Show-Snapshot
        if ($script:cleanupPending) {
            $script:cleanupPending = $false
            $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
            $cleanup = Join-Path $root 'scripts\Remove-OldPortableReleases.ps1'
            try {
                Start-Process -FilePath $powershell -ArgumentList ('-NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File "' + $cleanup + '"') -WindowStyle Hidden
            } catch { Write-Verbose 'Could not start portable release cleanup.' }
        }
    } catch {
        if ($Verify -or $PreviewPath) { throw }
        $script:lastError = 'Could not read the quota worker response.'
        Update-Summary
    }
}

function Start-ReleaseAction([string]$Mode, [string]$Version = '') {
    if ($script:updateWorker) { return }
    if ($Mode -eq 'install' -and $Version -notmatch '^\d+\.\d+\.\d+$') { return }
    $info = [Diagnostics.ProcessStartInfo]::new()
    $info.FileName = $nodePath
    $info.WorkingDirectory = $root
    $info.Arguments = "src/release.mjs $Mode $Version"
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.StandardOutputEncoding = [Text.Encoding]::UTF8
    try {
        $script:updateWorker = [Diagnostics.Process]::Start($info)
        $script:updateMode = $Mode
        $script:updatePending = $script:updateWorker.StandardOutput.ReadLineAsync()
        $updateItem.Text = if ($Mode -eq 'install') { 'Downloading update...' } else { 'Checking for updates...' }
        $updateItem.Enabled = $false
        $timer.Interval = 200
    } catch {
        if ($script:updateWorker) { $script:updateWorker.Dispose(); $script:updateWorker = $null }
        [void][Windows.Forms.MessageBox]::Show('Could not start the GitHub update check.', 'AI Quotas')
    }
}

function Receive-ReleaseAction {
    if (-not $script:updatePending -or -not $script:updatePending.IsCompleted) { return }
    try {
        $line = $script:updatePending.GetAwaiter().GetResult()
        if (-not $line) { throw 'The GitHub update worker stopped.' }
        $result = ConvertFrom-Json -InputObject $line
    } catch { $result = @{ error = 'The GitHub updater did not return a usable response.' } }
    $script:updatePending = $null
    $script:updateWorker.Dispose()
    $script:updateWorker = $null
    $updateItem.Text = 'Check for updates...'
    $updateItem.Enabled = $true
    $timer.Interval = if ($script:pending) { 150 } else { 2500 }
    if ($result.installerBlocked) {
        $message = $result.error + "`r`n`r`nOpen the installer Properties now?"
        $choice = [Windows.Forms.MessageBox]::Show($message, 'AI Quotas', 'YesNo', 'Warning', 'Button2')
        if ($choice -eq 'Yes') {
            $installer = Join-Path $root 'scripts\Install-PortableUpdate.ps1'
            try {
                $shell = New-Object -ComObject Shell.Application
                $folder = $shell.NameSpace([IO.Path]::GetDirectoryName($installer))
                $folder.ParseName([IO.Path]::GetFileName($installer)).InvokeVerb('properties')
            } catch {
                [void][Windows.Forms.MessageBox]::Show("Open Properties for this file in Explorer.`r`n`r`n$installer", 'AI Quotas')
            }
        }
    } elseif ($result.error) {
        [void][Windows.Forms.MessageBox]::Show($result.error, 'AI Quotas')
    } elseif ($script:updateMode -eq 'install') {
        if ($result.launcher -and [IO.File]::Exists($result.launcher)) {
            $script:nextLauncher = $result.launcher
            $context.ExitThread()
        } else { [void][Windows.Forms.MessageBox]::Show('The updated tray launcher was not found.', 'AI Quotas') }
    } elseif ($result.available) {
        $answer = [Windows.Forms.MessageBox]::Show("Version $($result.available) is available. Download it and restart the tray?", 'AI Quotas', 'YesNo', 'Question')
        if ($answer -eq 'Yes') { Start-ReleaseAction 'install' $result.available }
    } else {
        [void][Windows.Forms.MessageBox]::Show("No newer release is available. Current version $($result.current).", 'AI Quotas')
    }
}

function Show-Popup {
    $pos = [Windows.Forms.Cursor]::Position
    $screen = [Windows.Forms.Screen]::FromPoint($pos)
    $area = $screen.WorkingArea
    $form.Height = [Math]::Min(680, $area.Height - 14)
    $x = [Math]::Max($area.Left + 6, [Math]::Min($pos.X - $form.Width + 30, $area.Right - $form.Width - 6))
    $bottom = $pos.Y -ge ($area.Top + $area.Height / 2)
    $y = if ($bottom) { [Math]::Min($pos.Y - 8, $area.Bottom - 6) - $form.Height } else { $area.Top + 6 }
    $form.Location = [Drawing.Point]::new($x, [Math]::Max($area.Top + 6, $y))
    $form.Show()
    $form.Activate()
    if ([DateTime]::UtcNow -ge $script:nextRefresh) { Request-Refresh $false }
}

$refreshButton.Add_Click({ Request-Refresh $true })
foreach ($view in $viewButtons.Keys) {
    $button = $viewButtons[$view]
    $button.Tag = $view
    $button.Add_Click({ param($sender, $eventArgs)
        if ($script:activeView -eq $sender.Tag) { return }
        $script:activeView = $sender.Tag
        $list.AutoScrollPosition = [Drawing.Point]::Empty
        Show-Snapshot
    })
}
$form.Add_Deactivate({ $form.Hide() })
$form.Add_KeyDown({ param($sender, $eventArgs) if ($eventArgs.KeyCode -eq 'Escape') { $form.Hide() } })
$form.Add_FormClosing({ param($sender, $eventArgs) if ($eventArgs.CloseReason -eq 'UserClosing') { $eventArgs.Cancel = $true; $form.Hide() } })

$timer = [Windows.Forms.Timer]::new()
$timer.Interval = 200
$script:nextCountdown = [DateTime]::UtcNow
$timer.Add_Tick({
    Receive-Refresh
    Receive-ReleaseAction
    $at = [DateTime]::UtcNow
    if ($at -ge $script:nextRefresh) { Request-Refresh $false }
    if ($form.Visible -and $at -ge $script:nextCountdown) {
        foreach ($label in $script:resetLabels) { Update-ResetLabel $label }
        $script:nextCountdown = $at.AddSeconds(15)
    }
})

$tray = $null
$menu = $null
$connectMenu = $null
$context = $null
$mutex = $null
$trayIcon = $null
try {
    $trayIcon = New-QuotaIcon
    if ($Verify -or $PreviewPath) {
        Request-Refresh $true
        if (-not $script:pending -or -not $script:pending.Wait(6000)) { throw 'Demo worker timed out.' }
        Receive-Refresh
        if ($script:lastError) { throw $script:lastError }
        if ($list.Controls.Count -ne 5) { throw "The quota view rendered $($list.Controls.Count) of five demo accounts." }
        if ($PreviewPath) {
            $form.Location = [Drawing.Point]::new(-10000, -10000)
            $form.TopMost = $false
            $form.Show()
            [Windows.Forms.Application]::DoEvents()
            $form.PerformLayout()
            $bitmap = [Drawing.Bitmap]::new($form.Width, $form.Height)
            try { $form.DrawToBitmap($bitmap, [Drawing.Rectangle]::new(0, 0, $bitmap.Width, $bitmap.Height)); $bitmap.Save($PreviewPath) }
            finally { $bitmap.Dispose(); $form.Hide() }
        }
        $script:activeView = 'tokens'
        Show-Snapshot
        if ($list.Controls.Count -ne 5) { throw 'The token view did not render all five demo accounts.' }
        $script:activeView = 'balances'
        Show-Snapshot
        $balanceText = @($list.Controls | ForEach-Object { $_.Controls } | ForEach-Object { $_.Text })
        if ($list.Controls.Count -ne 2 -or $balanceText -notcontains 'CNY 49.58894' -or $balanceText -notcontains 'USD 0.00' -or
            $balanceText -notcontains 'Cash CNY -3.00001' -or $balanceText -notcontains 'API calls available') {
            throw 'The API Balances view did not render the demo amounts.'
        }
        Write-Output "Tray smoke check passed using $nodePath"
        return
    }
    $created = $false
    $mutex = [Threading.Mutex]::new($true, 'Local\UnifiedQuotaChecker.Tray', [ref]$created)
    if (-not $created) { return }
    $context = [Windows.Forms.ApplicationContext]::new()
    $menu = [Windows.Forms.ContextMenuStrip]::new()
    [void]$menu.Items.Add('Open AI Quotas', $null, { Show-Popup })
    [void]$menu.Items.Add('Refresh now', $null, { Request-Refresh $true })
    $connectMenu = [Windows.Forms.ToolStripMenuItem]::new('Connect with Chrome')
    $connectMenu.Enabled = $false
    [void]$menu.Items.Add($connectMenu)
    $updateItem = $menu.Items.Add('Check for updates...', $null, { Start-ReleaseAction 'check' })
    [void]$menu.Items.Add('Edit local settings', $null, {
        try {
            $credentialFile = if ($env:QUOTA_ENV_FILE) { $env:QUOTA_ENV_FILE } else { Join-Path $env:LOCALAPPDATA 'UnifiedQuotaChecker\credentials.env' }
            $credentialFile = [IO.Path]::GetFullPath($credentialFile)
            [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($credentialFile))
            if (-not [IO.File]::Exists($credentialFile)) { [IO.File]::Copy((Join-Path $root '.env.example'), $credentialFile) }
            Start-Process -FilePath 'notepad.exe' -ArgumentList ('"' + $credentialFile + '"')
        } catch { [void][Windows.Forms.MessageBox]::Show('Could not open the local credentials file.', 'AI Quotas') }
    })
    if (-not $Demo -and [IO.File]::Exists((Join-Path $root 'portable-release.json'))) {
        $startupOptions = @{
            Launcher = Join-Path $root 'Start-QuotaTray.vbs'
            StartupDirectory = [Environment]::GetFolderPath('Startup')
            StateDirectory = Join-Path $env:LOCALAPPDATA 'UnifiedQuotaChecker'
        }
        $startupItem = $menu.Items.Add('Start with Windows', $null, {
            param($sender, $eventArgs)
            try { $sender.Checked = Sync-TrayStartup @startupOptions -Enabled (-not $sender.Checked) }
            catch { [void][Windows.Forms.MessageBox]::Show('Could not update the Windows startup shortcut.', 'AI Quotas') }
        })
        try {
            $startupItem.Checked = Sync-TrayStartup @startupOptions
            $script:cleanupPending = [IO.File]::Exists((Join-Path $root '.installed-sha256'))
        }
        catch { $startupItem.ToolTipText = 'Could not configure the Windows startup shortcut.' }
    }
    [void]$menu.Items.Add([Windows.Forms.ToolStripSeparator]::new())
    [void]$menu.Items.Add('Quit', $null, { $context.ExitThread() })
    $tray = [Windows.Forms.NotifyIcon]::new()
    $tray.Icon = $trayIcon
    $tray.Text = "AI Quotas v$appVersion"
    $tray.ContextMenuStrip = $menu
    $tray.Add_MouseClick({ param($sender, $eventArgs) if ($eventArgs.Button -eq 'Left') { Show-Popup } })
    $tray.Visible = $true
    $timer.Start()
    Request-Refresh $true
    [Windows.Forms.Application]::Run($context)
} finally {
    $timer.Dispose()
    if ($tray) { $tray.Visible = $false; $tray.Dispose() }
    if ($trayIcon) { $trayIcon.Dispose() }
    if ($menu) { $menu.Dispose() }
    if ($context) { $context.Dispose() }
    if ($mutex) { if ($created) { $mutex.ReleaseMutex() }; $mutex.Dispose() }
    if ($script:worker) {
        try {
            if (-not $script:worker.HasExited) {
                $script:worker.StandardInput.Close()
                if (-not $script:worker.WaitForExit(500)) { $script:worker.Kill() }
            }
        } finally { $script:worker.Dispose() }
    }
    if ($script:updateWorker) {
        try { if (-not $script:updateWorker.HasExited) { $script:updateWorker.Kill() } }
        finally { $script:updateWorker.Dispose() }
    }
    $tooltip.Dispose()
    $form.Dispose()
    foreach ($item in @($font, $fontSmall, $fontStrong, $fontTitle, $fontNumber)) { $item.Dispose() }
}
if ($script:nextLauncher) {
    $wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
    Start-Process -FilePath $wscript -ArgumentList ('//Nologo "' + $script:nextLauncher + '"') -WindowStyle Hidden
}
