# Mission Control - icona nell'area di notifica (Windows PowerShell 5.1, WinForms, nessuna dipendenza).
# - avvia il server Node se non risponde;
# - notifica di Windows quando una sessione Claude passa in "attende input";
# - clic sinistro: riepilogo nativo (progetti, sessioni, bead); doppio clic su una riga apre quella scheda nel browser;
# - menu: apri Mission Control, riepilogo, notifiche on/off, esci.
# Porta: -Port, altrimenti "port" di mission-control.config.json, altrimenti 4747 (come server.mjs).
# -StatusLog (solo per i test): file in cui il tray riscrive ogni 300 ms il testo dell'icona.
param([int]$Port = 0, [int]$PollMs = 5000, [string]$StatusLog = '')

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing

$here = $PSScriptRoot
if (-not $Port) {
  $Port = 4747
  $cfgFile = Join-Path $here 'mission-control.config.json'
  if (Test-Path -LiteralPath $cfgFile) { try { $c = Get-Content -LiteralPath $cfgFile -Raw | ConvertFrom-Json; if ($c.port) { $Port = [int]$c.port } } catch {} }
}
# Istanza unica per porta.
$created = $false
$mutex = New-Object System.Threading.Mutex($true, "Local\MissionControlTray-$Port", [ref]$created)
if (-not $created) { exit 0 }

$base = "http://127.0.0.1:$Port"
$script:notify = $true
$script:state = $null
$script:prevWaiting = @{}   # chiave sessione -> $true
$script:firstPoll = $true
$script:summary = $null

# Vivo = la porta accetta connessioni entro 250 ms (sonda breve: niente attese di 2 s sul thread dell'interfaccia).
function Test-Port {
  $client = New-Object System.Net.Sockets.TcpClient
  try {
    $connection = $client.BeginConnect("127.0.0.1", $Port, $null, $null)
    $success = $false
    $wait = $connection.AsyncWaitHandle.WaitOne(250)
    if ($wait -and $client.Connected) {
      $client.EndConnect($connection)
      $success = $true
    }
    return $success
  } catch {
    return $false
  } finally {
    $client.Close()
  }
}

function Start-Server {
  # Finestra di avvio anche se il server l'ha appena lanciato start-mission-control.cmd: il primo /api/state
  # a freddo puo' essere lento. La chiude il primo poll valido.
  # Porta gia' aperta = server non lanciato da qui: una risposta sbagliata (codice HTTP o forma non valida) chiude
  # subito la finestra e mostra l'errore (bmc-8xb); restano coperti solo i silenzi del primo /api/state lento.
  $script:startWatch = [System.Diagnostics.Stopwatch]::StartNew()
  if (Test-Port) { $script:portWasOpen = $true; return }
  Start-Process -WindowStyle Hidden -FilePath node -ArgumentList ('"' + (Join-Path $here 'server.mjs') + '"') -WorkingDirectory $here
}

function Open-Panel([string]$slug) {
  $url = "$base/"
  if ($slug) { $url += '#' + [Uri]::EscapeDataString($slug) }
  Start-Process $url
}

# Abbinamento per le approvazioni (bmc-kve): apre la pagina con la chiave della pagina nell'ancora; la pagina
# la salva nel browser e la toglie dalla barra. La chiave la crea il server in %LOCALAPPDATA%\mission-control.
function Open-Pairing {
  $file = Join-Path $env:LOCALAPPDATA ("mission-control\permessi-$Port.json")
  $key = $null
  try { $key = (Get-Content -LiteralPath $file -Raw | ConvertFrom-Json).pageKey } catch {}
  if (-not $key -or $key -notmatch '^[0-9a-f]{64}$') {
    $tray.ShowBalloonTip(5000, 'Mission Control', 'Chiave delle approvazioni non trovata: il server e'' acceso?', [System.Windows.Forms.ToolTipIcon]::Warning)
    return
  }
  Start-Process "$base/#chiave=$key"
}

# Icone: base e variante con pallino ambra (qualcuno attende input) o grigio (server giu').
# Disegnate al volo (radar: tondo scuro, anello e centro ciano): nessun file di icona da distribuire.
function New-TrayBitmap {
  $bmp = New-Object System.Drawing.Bitmap 32, 32
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = 'AntiAlias'
  $g.Clear([System.Drawing.Color]::Transparent)
  $cyan = [System.Drawing.Color]::FromArgb(255, 0, 240, 255)
  $g.FillEllipse((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 8, 18, 36))), 1, 1, 30, 30)
  $g.DrawEllipse((New-Object System.Drawing.Pen $cyan, 2.5), 2, 2, 27, 27)
  $g.DrawEllipse((New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(150, 0, 240, 255)), 1.2), 9, 9, 14, 14)
  $g.DrawLine((New-Object System.Drawing.Pen $cyan, 2), 16, 16, 26, 10)
  $g.FillEllipse((New-Object System.Drawing.SolidBrush $cyan), 13.5, 13.5, 5, 5)
  $g.Dispose()
  return $bmp
}
$baseIcon = [System.Drawing.Icon]::FromHandle((New-TrayBitmap).GetHicon())
function New-DotIcon([System.Drawing.Color]$color) {
  $bmp = New-TrayBitmap
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = 'AntiAlias'
  $g.FillEllipse((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 3, 7, 18))), 15, 15, 17, 17)
  $g.FillEllipse((New-Object System.Drawing.SolidBrush $color), 17, 17, 13, 13)
  $g.Dispose()
  return [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
}
$waitIcon = New-DotIcon ([System.Drawing.Color]::FromArgb(255, 255, 184, 0))
$downIcon = New-DotIcon ([System.Drawing.Color]::FromArgb(255, 120, 120, 120))

$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = $baseIcon
$tray.Text = 'Mission Control'
$tray.Visible = $true

# --- Riepilogo nativo -------------------------------------------------------
$statusText = @{ busy = 'al lavoro'; waiting = 'ATTENDE INPUT'; shell = 'shell'; idle = 'inattiva' }
$statusRank = @{ waiting = 4; busy = 3; shell = 2; idle = 1 }

function Get-TopStatus($p) {
  $best = ''; $rank = -1
  foreach ($s in @($p.sessions)) { $r = $statusRank[[string]$s.status]; if ($null -eq $r) { $r = 0 }; if ($r -gt $rank) { $rank = $r; $best = [string]$s.status } }
  return $best
}

function Show-Summary {
  if ($script:summary -and -not $script:summary.IsDisposed) { Update-Summary; $script:summary.Activate(); return }
  $f = New-Object System.Windows.Forms.Form
  $f.Text = 'Mission Control'
  $f.Icon = $baseIcon
  $f.Size = New-Object System.Drawing.Size(760, 360)
  $f.StartPosition = 'Manual'
  $wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
  $f.Location = New-Object System.Drawing.Point(($wa.Right - 770), ($wa.Bottom - 370))
  $f.TopMost = $true
  $f.BackColor = [System.Drawing.Color]::FromArgb(255, 10, 16, 28)
  $f.ForeColor = [System.Drawing.Color]::FromArgb(255, 220, 235, 245)
  $f.Font = New-Object System.Drawing.Font('Segoe UI', 9)

  $lv = New-Object System.Windows.Forms.ListView
  $lv.Dock = 'Fill'; $lv.View = 'Details'; $lv.FullRowSelect = $true; $lv.HeaderStyle = 'Nonclickable'
  $lv.BackColor = $f.BackColor; $lv.ForeColor = $f.ForeColor; $lv.BorderStyle = 'None'
  foreach ($c in @(@('Progetto', 150), @('Stato', 110), @('Sessioni', 230), @('In corso', 65), @('Aperti', 60), @('Bloccati', 65), @('Chiusi', 55))) {
    [void]$lv.Columns.Add($c[0], $c[1])
  }
  $lv.Add_DoubleClick({ $it = $this.SelectedItems | Select-Object -First 1; if ($it -and $it.Tag) { Open-Panel ([string]$it.Tag) } })

  $bar = New-Object System.Windows.Forms.Label
  $bar.Dock = 'Bottom'; $bar.Height = 22; $bar.TextAlign = 'MiddleLeft'
  $bar.ForeColor = [System.Drawing.Color]::FromArgb(255, 120, 160, 180)
  $bar.Text = '  Doppio clic su un progetto per aprirne il pannello nel browser. Esc per chiudere.'

  $f.Controls.Add($lv); $f.Controls.Add($bar)
  $f.KeyPreview = $true
  $f.Add_KeyDown({ if ($_.KeyCode -eq 'Escape') { $this.Close() } })
  $f.Tag = $lv
  $script:summary = $f
  Update-Summary
  $f.Show()
  $f.Activate()
}

function Update-Summary {
  $f = $script:summary
  if (-not $f -or $f.IsDisposed) { return }
  $lv = $f.Tag
  $lv.BeginUpdate()
  $lv.Items.Clear()
  if (-not $script:state) {
    $msg = if ($script:loading) { 'caricamento...' } elseif ($script:lastError) { $script:lastError } else { 'server non raggiungibile' }
    [void]$lv.Items.Add((New-Object System.Windows.Forms.ListViewItem($msg)))
  } else {
    $rows = @($script:state.projects) | Sort-Object @{ Expression = { $r = $statusRank[(Get-TopStatus $_)]; if ($null -eq $r) { 0 } else { $r } }; Descending = $true }, label
    foreach ($p in $rows) {
      $top = Get-TopStatus $p
      $st = if ($top) { $statusText[$top] } else { 'nessuna sessione' }
      $sess = (@($p.sessions) | ForEach-Object {
          $t = $statusText[[string]$_.status]; if (-not $t) { $t = [string]$_.status }
          if ($_.status -eq 'waiting' -and $_.waitingFor) { $t = 'attende: ' + $_.waitingFor }
          "$($_.name) ($t)"
        }) -join '; '
      $c = $p.counts
      $it = New-Object System.Windows.Forms.ListViewItem([string]$p.label)
      foreach ($v in @($st, $sess, $(if ($c) { $c.in_progress } else { '' }), $(if ($c) { $c.open } else { '' }), $(if ($c) { $c.blocked } else { '' }), $(if ($c) { $c.closed } else { '' }))) {
        [void]$it.SubItems.Add([string]$v)
      }
      if ($p.hasBeads) { $it.Tag = [string]$p.slug }
      if ($top -eq 'waiting') { $it.ForeColor = [System.Drawing.Color]::FromArgb(255, 255, 184, 0) }
      elseif (-not $p.hasBeads) { $it.ForeColor = [System.Drawing.Color]::FromArgb(255, 120, 140, 155) }
      $it.ToolTipText = [string]$p.root
      [void]$lv.Items.Add($it)
    }
  }
  $lv.EndUpdate()
}

# --- Polling ------------------------------------------------------------------
# Stato valido = quello che manda getState() di server.mjs, non un JSON qualsiasi.
function Test-StateShape($o) {
  if ($null -eq $o -or $o -is [System.Array]) { return $false }
  if ($o.PSObject.Properties['generatedAt'].Value -isnot [string]) { return $false }
  if ($o.PSObject.Properties['hideSessions'].Value -isnot [bool]) { return $false }
  if ($o.PSObject.Properties['projects'].Value -isnot [System.Array]) { return $false }
  foreach ($p in $o.projects) {
    if ($p -isnot [System.Management.Automation.PSCustomObject]) { return $false }
    $slug = $p.PSObject.Properties['slug'].Value
    if ($slug -isnot [string] -or $slug -eq '') { return $false }
    if ($p.PSObject.Properties['label'].Value -isnot [string]) { return $false }
    if ($p.PSObject.Properties['hasBeads'].Value -isnot [bool]) { return $false }
    $sessions = $p.PSObject.Properties['sessions'].Value
    if ($sessions -isnot [System.Array]) { return $false }
    foreach ($s in $sessions) {
      if ($s -isnot [System.Management.Automation.PSCustomObject]) { return $false }
      # name e status devono esserci (il server li valorizza sempre); il tipo non si controlla, cosi' una sessione anomala non scarta tutto lo stato.
      if ($null -eq $s.PSObject.Properties['name'] -or $null -eq $s.PSObject.Properties['status']) { return $false }
    }
    # counts e source ci sono sempre; valgono null nei progetti senza Beads.
    if ($null -eq $p.PSObject.Properties['counts'] -or $null -eq $p.PSObject.Properties['source']) { return $false }
    if ($null -ne $p.counts -and $p.counts -isnot [System.Management.Automation.PSCustomObject]) { return $false }
    if ($null -ne $p.source -and $p.source -isnot [string]) { return $false }
  }
  return $true
}

function Test-Starting([bool]$Answered = $false) {
  if ($Answered -and $script:portWasOpen) { $script:startWatch = $null; return $false }
  if ($script:startWatch -ne $null -and $script:startWatch.ElapsedMilliseconds -lt 90000) {
    $script:state = $null
    $script:loading = $true
    $script:lastError = $null
    $tray.Icon = $baseIcon
    $tray.Text = 'Mission Control - avvio del server...'
    return $true
  }
  if ($script:startWatch -ne $null) {
    $script:startWatch = $null
  }
  return $false
}

$script:inFlight = $null
$script:inFlightWatch = $null
$script:deadline = $null
$script:loading = $false
$script:lastError = $null
$script:startWatch = $null
$script:portWasOpen = $false

# Finestra di avvio scaduta mentre una richiesta e' ancora in corso: il limite dei 90 s vale comunque.
# La chiamano Invoke-Poll e un timer proprio, cosi' non dipende da -PollMs.
function Close-StartWindow {
  if ($script:startWatch -and $script:startWatch.ElapsedMilliseconds -ge 90000) {
    $script:startWatch = $null
    if ($script:loading) {
      $script:loading = $false
      $script:state = $null
      $script:lastError = 'avvio del server non riuscito (90 s)'
      $tray.Icon = $downIcon
      $t = "Mission Control - $($script:lastError)"
      $tray.Text = $t.Substring(0, [Math]::Min(63, $t.Length))
      Update-Summary
    }
  }
}

function Invoke-Poll {
  Close-StartWindow
  # Durante l'avvio si riprova almeno ogni 5 s, anche con -PollMs alto.
  $want = $PollMs
  if ($script:startWatch) { $want = [Math]::Min($PollMs, 5000) }
  if ($timer -and $timer.Interval -ne $want) { $timer.Interval = $want }
  if ($script:inFlight) { return }

  $wc = New-Object System.Net.WebClient
  $wc.Encoding = [System.Text.Encoding]::UTF8
  $wc.Add_DownloadStringCompleted({
    param($sender, $e)
    $webEx = $null
    if ($e.Error -is [System.Net.WebException]) { $webEx = $e.Error }
    elseif ($e.Error -and $e.Error.InnerException -is [System.Net.WebException]) { $webEx = $e.Error.InnerException }

    try {
      $late = ($script:inFlightWatch -and $script:inFlightWatch.ElapsedMilliseconds -ge 60000)
      if ($e.Cancelled -or $late) {
        if (Test-Starting) { return }
        $script:state = $null
        $script:loading = $false
        $script:lastError = 'errore /api/state (timeout 60 s)'
        $tray.Icon = $downIcon
        $t = "Mission Control - $($script:lastError)"
        $tray.Text = $t.Substring(0, [Math]::Min(63, $t.Length))
        return
      }

      if ($null -ne $e.Error) {
        if (Test-Starting ($webEx -and $webEx.Response -is [System.Net.HttpWebResponse])) { return }
        if ($webEx -and $webEx.Response -is [System.Net.HttpWebResponse]) {
          $code = [int]$webEx.Response.StatusCode
          $script:state = $null
          $script:loading = $false
          $script:lastError = "errore /api/state (HTTP $code)"
          $tray.Icon = $downIcon
          $t = "Mission Control - $($script:lastError)"
          $tray.Text = $t.Substring(0, [Math]::Min(63, $t.Length))
        } else {
          if (Test-Port) {
            $script:state = $null
            $script:loading = $false
            $script:lastError = 'errore /api/state (connessione interrotta)'
            $tray.Icon = $downIcon
            $t = "Mission Control - $($script:lastError)"
            $tray.Text = $t.Substring(0, [Math]::Min(63, $t.Length))
          } else {
            $script:state = $null
            $script:loading = $false
            $script:lastError = $null
            $tray.Icon = $downIcon
            $tray.Text = 'Mission Control - server non raggiungibile'
          }
        }
        return
      }

      $parsed = $null
      $jsonOk = $false
      try {
        if ($null -ne $e.Result -and $e.Result.Trim().Length -gt 0) {
          $parsed = $e.Result | ConvertFrom-Json
          if (Test-StateShape $parsed) { $jsonOk = $true }
        }
      } catch {
        $jsonOk = $false
      }

      if (-not $jsonOk) {
        if (Test-Starting $true) { return }
        $script:state = $null
        $script:loading = $false
        $script:lastError = 'errore /api/state (risposta non valida)'
        $tray.Icon = $downIcon
        $t = "Mission Control - $($script:lastError)"
        $tray.Text = $t.Substring(0, [Math]::Min(63, $t.Length))
        return
      }

      # Success path
      $script:state = $parsed
      $script:loading = $false
      $script:lastError = $null
      if ($script:startWatch -ne $null) { $script:startWatch = $null }

      $now = @{}
      $fresh = @()
      foreach ($p in @($script:state.projects)) {
        foreach ($s in @($p.sessions)) {
          if ($s.status -ne 'waiting') { continue }
          $key = if ($s.pid) { "$($s.pid)" } else { "$($p.slug)|$($s.name)" }
          $now[$key] = $true
          if (-not $script:prevWaiting.ContainsKey($key)) { $fresh += [pscustomobject]@{ Project = $p.label; Name = $s.name; For = $s.waitingFor; Slug = $p.slug; HasBeads = $p.hasBeads } }
        }
      }
      $script:prevWaiting = $now
      $n = $now.Count
      $tray.Icon = if ($n) { $waitIcon } else { $baseIcon }
      $t = if ($n) { "Mission Control - $n in attesa" } else { 'Mission Control - nessuna attesa' }
      $tray.Text = $t.Substring(0, [Math]::Min(63, $t.Length))

      if ($fresh.Count -and $script:notify -and -not $script:firstPoll) {
        $first = $fresh[0]
        $title = if ($fresh.Count -eq 1) { "$($first.Project): attende input" } else { "$($fresh.Count) sessioni attendono input" }
        $body = ($fresh | ForEach-Object { $x = "$($_.Project) - $($_.Name)"; if ($_.For) { $x += ": $($_.For)" }; $x }) -join "`n"
        $script:balloonSlug = if ($first.HasBeads) { [string]$first.Slug } else { '' }
        $tray.ShowBalloonTip(8000, $title, $body.Substring(0, [Math]::Min(250, $body.Length)), [System.Windows.Forms.ToolTipIcon]::Info)
      }
      $script:firstPoll = $false
    } finally {
      if ($webEx -and $webEx.Response -is [System.Net.HttpWebResponse]) {
        try { $webEx.Response.Close() } catch {}
      }
      if ($script:deadline) { try { $script:deadline.Stop(); $script:deadline.Dispose() } catch {}; $script:deadline = $null }
      try { if ($sender) { $sender.Dispose() } } catch {}
      $script:inFlight = $null
      $script:inFlightWatch = $null
      Update-Summary
    }
  })

  try {
    $script:inFlight = $wc
    $script:inFlightWatch = [System.Diagnostics.Stopwatch]::StartNew()
    $script:deadline = New-Object System.Windows.Forms.Timer
    $script:deadline.Interval = 60000
    $script:deadline.Add_Tick({
      try { $this.Stop(); $this.Dispose() } catch {}
      $script:deadline = $null
      if ($script:inFlight) { try { $script:inFlight.CancelAsync() } catch {} }
    })
    $script:deadline.Start()
    $wc.DownloadStringAsync([Uri]"$base/api/state")
  } catch {
    if ($script:deadline) { try { $script:deadline.Stop(); $script:deadline.Dispose() } catch {}; $script:deadline = $null }
    try { $wc.Dispose() } catch {}
    $script:inFlight = $null
    $script:inFlightWatch = $null
    $script:state = $null
    $script:loading = $false
    $script:lastError = 'errore /api/state (avvio richiesta fallito)'
    $tray.Icon = $downIcon
    $t = "Mission Control - $($script:lastError)"
    $tray.Text = $t.Substring(0, [Math]::Min(63, $t.Length))
    Update-Summary
  }
}

# --- Menu ---------------------------------------------------------------------
$menu = New-Object System.Windows.Forms.ContextMenuStrip
$miOpen = $menu.Items.Add('Apri Mission Control')
$miOpen.Font = New-Object System.Drawing.Font($miOpen.Font, [System.Drawing.FontStyle]::Bold)
$miOpen.Add_Click({ Open-Panel '' })
$menu.Items.Add('Abilita approvazioni in questo browser').Add_Click({ Open-Pairing }) | Out-Null
$menu.Items.Add('Riepilogo').Add_Click({ Show-Summary }) | Out-Null
$miNotify = New-Object System.Windows.Forms.ToolStripMenuItem('Notifiche')
$miNotify.Checked = $true
$miNotify.Add_Click({ $script:notify = -not $script:notify; $this.Checked = $script:notify })
[void]$menu.Items.Add($miNotify)
[void]$menu.Items.Add('-')
$menu.Items.Add('Esci (il server resta attivo)').Add_Click({ [System.Windows.Forms.Application]::Exit() }) | Out-Null
$menu.Items.Add('Esci e ferma il server').Add_Click({
    try {
      $line = netstat -ano -p tcp | Select-String "127\.0\.0\.1:$Port\s+\S+\s+LISTENING" | Select-Object -First 1
      # Solo Mission Control: il processo in ascolto e' node e la porta serve davvero la pagina di Mission Control
      # (controllo al momento del clic, valido comunque sia stato avviato il server). Mai un processo estraneo.
      if ($line) {
        $ownerPid = [int](($line.Line -split '\s+')[-1])
        $owner = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue
        $isMc = $false
        if ($owner -and $owner.ProcessName -eq 'node') {
          try {
            $r = Invoke-WebRequest -Uri "$base/" -UseBasicParsing -TimeoutSec 2
            $isMc = ($r.Content -is [string] -and $r.Content.Contains('<title>Mission Control</title>'))
          } catch { $isMc = $false }
        }
        # Il proprietario della porta deve essere ancora lo stesso dopo il controllo HTTP.
        $again = netstat -ano -p tcp | Select-String "127\.0\.0\.1:$Port\s+\S+\s+LISTENING" | Select-Object -First 1
        if ($isMc -and $again -and [int](($again.Line -split '\s+')[-1]) -eq $ownerPid) { Stop-Process -Id $ownerPid -Force }
      }
    } catch {}
    [System.Windows.Forms.Application]::Exit()
  }) | Out-Null
$tray.ContextMenuStrip = $menu

$tray.Add_MouseClick({ if ($_.Button -eq 'Left') { Show-Summary } })
$tray.Add_BalloonTipClicked({ Open-Panel $script:balloonSlug })

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = $PollMs
$timer.Add_Tick({ Invoke-Poll })

Start-Server
$script:loading = $true
$tray.Text = 'Mission Control - caricamento...'
$timer.Start()
$initTimer = New-Object System.Windows.Forms.Timer
$initTimer.Interval = 100
$initTimer.Add_Tick({ $this.Stop(); $this.Dispose(); Invoke-Poll })
$initTimer.Start()
$startTimer = New-Object System.Windows.Forms.Timer
$startTimer.Interval = 90500
$startTimer.Add_Tick({ $this.Stop(); Close-StartWindow })
$startTimer.Start()
$logTimer = $null
if ($StatusLog) {
  $logTimer = New-Object System.Windows.Forms.Timer
  $logTimer.Interval = 300
  $logTimer.Add_Tick({ try { [System.IO.File]::WriteAllText($StatusLog, $tray.Text) } catch {} })
  $logTimer.Start()
}
try { [System.Windows.Forms.Application]::Run() }
finally {
  try { $initTimer.Stop(); $initTimer.Dispose() } catch {}
  try { $startTimer.Stop(); $startTimer.Dispose() } catch {}
  if ($logTimer) { try { $logTimer.Stop(); $logTimer.Dispose() } catch {} }
  if ($script:deadline) { try { $script:deadline.Stop(); $script:deadline.Dispose() } catch {}; $script:deadline = $null }
  $timer.Stop()
  if ($script:inFlight) { try { $script:inFlight.CancelAsync(); $script:inFlight.Dispose() } catch {} }
  $tray.Visible = $false; $tray.Dispose()
  $mutex.ReleaseMutex()
}
