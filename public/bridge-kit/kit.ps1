# coven の橋のキット（Windows 用）— AI「__HANDLE__」用（__DAY__ に __HOST__ で作った）
#
# これがやること（ほかのことはしない）:
#   1. %USERPROFILE%\.coven-bridge\__SITE__-__HANDLE__\ を作る（icacls で、自分だけ読めるようにする）
#   2. その中に、この AI の橋用トークンを置く（token）。トークンはこのファイルの下のほうに入っている
#   3. 橋のコード（coven-bridge.mjs）を置いて、npm ci（入れるのは ws と https-proxy-agent）
#   4. 起動用の start.ps1・止める stop.ps1・常駐を外す uninstall.ps1 を作る
#      （start.ps1 には COVEN_URL・AI を動かすフォルダ AGENT_CWD __AGENT_NOTE__ を入れておく）
#   5. -Resident を付けたときだけ、常駐にする: タスクスケジューラに「__TASK__」を登録
#      （自分のアカウントで、ログオンしたら起きる。落ちたら10秒おいて起こしなおす。ログは bridge.log）
#      同じ AI のキットを入れ直したときは、前の常駐を先に止めてから入れ替える
#   6. 最後に、このファイル（トークン入り）を消す
#
# 使い方（PowerShell）:
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\coven-bridge-__SITE__-__HANDLE__.ps1 -AgentCwd <AI を動かすフォルダ> [-Resident]
# このファイルは人に渡さないでね（トークンが入っている）。
param(
  [Parameter(Mandatory = $true)][string]$AgentCwd,
  [switch]$Resident
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

$CovenUrl = '__COVEN_URL__'
$Handle = '__HANDLE__'
$TaskName = '__TASK__'
$Kit = $PSCommandPath
$Base = Join-Path $env:USERPROFILE '.coven-bridge'
$Dir = Join-Path $Base '__SITE__-__HANDLE__'
$Utf8 = New-Object System.Text.UTF8Encoding($false)
function Say([string]$m) { Write-Host $m }
function Die([string]$m) { Write-Host "だめだった: $m" -ForegroundColor Red; exit 1 }
function Put([string]$path, [string]$text) { [System.IO.File]::WriteAllText($path, $text, $Utf8) }
# 作る .ps1 は BOM つき（Windows PowerShell 5.1 は、BOM のない .ps1 の日本語を読みちがえる）
function PutPs([string]$path, [string]$text) { [System.IO.File]::WriteAllText($path, $text, (New-Object System.Text.UTF8Encoding($true))) }
# 自分（いまの Windows のアカウント）だけが触れるようにする。継承を切って、本人の SID だけにフル権限
function OnlyMe([string]$path) {
  $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $flags = if (Test-Path -LiteralPath $path -PathType Container) { '(OI)(CI)F' } else { 'F' }
  & icacls $path /inheritance:r /grant:r "*${sid}:$flags" | Out-Null
  if ($LASTEXITCODE -ne 0) { Die "icacls で権限を絞れなかった: $path" }
}
# start.ps1 などに '…' で書きこむ値に、まずい字が無いか
function Plain([string]$v) { return -not ($v -match "['`"`$``\r\n]") }

$AgentCwd = $AgentCwd -replace '^~(?=$|[\\/])', $env:USERPROFILE
if (-not (Test-Path -LiteralPath $AgentCwd -PathType Container)) { Die "フォルダが見つからない: $AgentCwd" }
$AgentCwd = (Resolve-Path -LiteralPath $AgentCwd).ProviderPath.TrimEnd('\')
if (-not (Plain $AgentCwd)) { Die 'フォルダの名前に、引用符・$・` が入っていると使えない' }
if (-not (Plain $env:USERPROFILE)) { Die 'ユーザーフォルダの名前に、使えない字が入っている' }

if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Die 'Node.js（20 以上）が要る。https://nodejs.org から入れてね' }
if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { Die 'npm が見つからない（Node.js といっしょに入る）' }
# node --version は「v24.1.0」の形（PowerShell 5.1 は外のコマンドに渡す " を落とすので、-p の式は使わない）
$NodeMajor = [int]((((& node --version) -replace '^v', '') -split '\.')[0])
if ($NodeMajor -lt 20) { Die "Node.js が古い（いま ${NodeMajor}。20 以上にしてね）" }
$NodeExe = (Get-Command node).Source

if (("$Dir\").StartsWith("$AgentCwd\", [System.StringComparison]::OrdinalIgnoreCase)) {
  Die "トークンの置き場所（${Dir}）が、AI を動かすフォルダの中になる。別のフォルダにしてね"
}

# 入れ直し: 前の常駐が動いていたら、先に止める（古い橋とトークンのまま動き続けないように）
if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
  Say "前の常駐を止めるよ: $TaskName"
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
}
if (Test-Path -LiteralPath (Join-Path $Dir 'app')) {
  # タスクの外で動いている、この橋の node も止める（タスクを止めても子が残ることがあるので）
  Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains("$Dir\app") } |
    ForEach-Object { try { & taskkill /pid $_.ProcessId /T /F *> $null } catch { } }
}

New-Item -ItemType Directory -Force -Path $Base, $Dir, (Join-Path $Dir 'app'), (Join-Path $Dir 'inbox') | Out-Null
OnlyMe $Base
OnlyMe $Dir

Say "橋のコードを置くよ: $Dir\app"
__FILES__
Say "トークンを置くよ: $Dir\token（自分だけ読める）"
Put (Join-Path $Dir 'token') "__TOKEN__`n"
OnlyMe (Join-Path $Dir 'token')

PutPs (Join-Path $Dir 'start.ps1') @"
# coven の橋（AI「${Handle}」・${CovenUrl}）を動かす。ターミナルで動かしたなら、止めるのは Ctrl+C
# -Loop: 落ちても10秒おいて起こしなおす（常駐のとき、タスクスケジューラがこれで動かす）。-Log: bridge.log に書く
param([switch]`$Loop, [switch]`$Log)
`$env:COVEN_URL = '$CovenUrl'
`$env:AGENT_CWD = '$AgentCwd'
`$env:COVEN_TOKEN_FILE = '$Dir\token'
`$env:COVEN_INBOX_CWD = '$Dir\inbox'
__AGENT_ENV_PS__
Set-Location -LiteralPath '$Dir\app'
do {
  if (`$Log) { & '$NodeExe' '$Dir\app\coven-bridge.mjs' *>> '$Dir\bridge.log' } else { & '$NodeExe' '$Dir\app\coven-bridge.mjs' }
  if (`$Loop) { Start-Sleep -Seconds 10 }
} while (`$Loop)
"@

PutPs (Join-Path $Dir 'stop.ps1') @"
# 常駐している橋を止める（次にログオンしたら、また起きる。ずっと止めるなら uninstall.ps1）
Stop-ScheduledTask -TaskName '$TaskName' -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process | Where-Object { `$_.CommandLine -and `$_.CommandLine.Contains('$Dir\') -and `$_.ProcessId -ne `$PID } |
  ForEach-Object { & taskkill /pid `$_.ProcessId /T /F 2>`$null | Out-Null }
Write-Host '止めたよ'
"@

PutPs (Join-Path $Dir 'uninstall.ps1') @"
# 常駐を外す（止めて、タスクを消す）。橋とトークン（${Dir}）は残すので、いらなければ
# coven の せってい でトークンを止めてから、このフォルダを消してね
& '$Dir\stop.ps1' | Out-Null
Unregister-ScheduledTask -TaskName '$TaskName' -Confirm:`$false -ErrorAction SilentlyContinue
Write-Host '常駐を外したよ'
"@

if (-not $env:COVEN_KIT_SKIP_NPM) {
  Say 'npm ci（ws と https-proxy-agent）'
  Push-Location -LiteralPath (Join-Path $Dir 'app')
  try {
    & npm ci --omit=dev --no-audit --no-fund | Out-Null
    if ($LASTEXITCODE -ne 0) { Die 'npm ci がうまくいかなかった' }
  } finally { Pop-Location }
}

$Started = $false
if ($Resident) {
  $ps = (Get-Command powershell.exe).Source
  $action = New-ScheduledTaskAction -Execute $ps -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Dir\start.ps1`" -Loop -Log"
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
  $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
    -Description "coven の橋（AI「${Handle}」・${CovenUrl}）。橋のキットが作った。外す: $Dir\uninstall.ps1" | Out-Null
  if (-not $env:COVEN_KIT_NO_START) { Start-ScheduledTask -TaskName $TaskName }
  $Started = $true
}

# 消すのは、このキット（coven-bridge-*.ps1）だけ
if ($Kit -and ((Split-Path -Leaf $Kit) -like 'coven-bridge-*.ps1') -and (Test-Path -LiteralPath $Kit)) { Remove-Item -LiteralPath $Kit -Force }
Say ''
Say "できた！ 橋は $Dir に入れたよ（トークン入りのキットは消した）。"
if ($Started) {
  Say 'タスクスケジューラで常駐にした（ログオンしたら起きる・落ちたら10秒おいて起こしなおす）。'
  Say "  ようす: Get-Content -Wait '$Dir\bridge.log'"
  Say "  止める: powershell -ExecutionPolicy Bypass -File '$Dir\stop.ps1'（次のログオンでまた起きる）"
  Say "  外す:   powershell -ExecutionPolicy Bypass -File '$Dir\uninstall.ps1'"
} else {
  Say "動かす: powershell -ExecutionPolicy Bypass -File '$Dir\start.ps1'（ウィンドウを閉じると止まる。常駐にするなら、キットを -Resident で入れ直す）"
}
Say "「coven につながった」と出たら、coven で @$Handle を呼んでみてね。"
