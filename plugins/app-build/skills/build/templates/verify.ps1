# 단일 검증 스크립트 양식 (build 스킬 M0). 저장소 루트에 복사하고 아래 "앱마다 채울 곳"만 고친다.
# 사용: powershell -File verify.ps1 [-Steps unit,build,checks,shots] [-Filter "<테스트 이름 일부>"] [-Accept]
# - 통과하면 단계별 요약 한 줄, 실패하면 오류 줄만 추려 보여 준다. 전체 로그는 build/verify/<단계>.log.
# - 매번 새로 돌린다. 캐시된 결과(UP-TO-DATE, cached)는 통과로 치지 않는다.
# - shots: 스크린샷 폴더의 축소 모아보기(_montage.png)와 지난 합격 대비 바뀐 화면 목록을 만든다.
#   비교 기준(_hashes.txt)은 -Accept를 붙일 때만 바뀐다. 조정자가 합격한 화면을 커밋할 때 붙인다.
#   에이전트는 바뀐 화면만 원본으로 읽고 나머지는 모아보기 한 장으로 본다.
# 한글이 들어 있으므로 UTF-8(BOM 포함)로 저장한다. Windows PowerShell 5.1이 BOM 없는 UTF-8 한글을 깨뜨린다.
param(
  [string[]]$Steps = @(),
  [string]$Filter = "",
  [switch]$Accept
)

# ===== 앱마다 채울 곳 =====
# 단계 이름 → 명령. {filter}는 -Filter 값으로 바뀐다(없으면 빈 문자열).
# 캐시를 끄는 옵션을 꼭 붙인다(예: gradle --rerun-tasks, vitest는 기본 캐시 없음).
$StepCommands = [ordered]@{
  "unit"  = "npx vitest run {filter}"
  "build" = "npx vite build"
  # "android" = "gradlew.bat testDebugUnitTest --rerun-tasks {filter}"
  # "e2e"   = "npx playwright test {filter}"
}
$DefaultSteps = @("unit", "build", "checks")
# 이전 단계의 [C] 항목: 코드에 있으면 안 되는 것(정규식)과 찾을 폴더. 하나라도 걸리면 실패.
$Checks = @(
  # @{ Name = "권한 추가 금지"; Pattern = "android.permission.INTERNET"; Path = "app/src/main" },
  # @{ Name = "포커스 요청 금지"; Pattern = "requestFocus\("; Path = "app/src/main" }
)
$ShotsDir = $env:VERIFY_SHOTS   # 스크린샷 폴더(테스트가 PNG를 쓰는 곳). 비우면 shots 단계를 건너뛴다.
# ===== 여기까지 =====

$ErrorActionPreference = "Continue"
Set-Location $PSScriptRoot
$logDir = Join-Path $PSScriptRoot "build\verify"
New-Item -ItemType Directory -Force $logDir | Out-Null
$script:skipped = @()
$env:CI = "1"; $env:NO_COLOR = "1"

function Invoke-Step($name, $cmd) {
  $log = Join-Path $logDir "$name.log"
  $start = Get-Date
  # gradle 데몬이 파이프를 물고 끝나지 않는 일을 막으려고 파이프 대신 파일로 리다이렉트한다.
  $p = Start-Process -FilePath "cmd.exe" -ArgumentList "/d /c ($cmd) > `"$log`" 2>&1" -NoNewWindow -Wait -PassThru
  $code = $p.ExitCode
  $sec = [int]((Get-Date) - $start).TotalSeconds
  $text = Get-Content $log -Raw -Encoding UTF8 -ErrorAction SilentlyContinue
  if ($null -eq $text) { $text = "" }
  $text = $text -replace "\x1b\[[0-9;]*m", ""
  if ($code -eq 0 -and $text -match "UP-TO-DATE|FROM-CACHE|\(cached\)" -and $text -notmatch "tests? (completed|passed)|Tests\s+\d") {
    Write-Host ("[실패] {0}: 캐시된 결과만 있음. 캐시를 끄는 옵션을 명령에 붙이세요. 로그: {1}" -f $name, $log)
    return $false
  }
  if ($code -eq 0) {
    $summary = ($text -split "`n" | Where-Object { $_ -match "Tests?\s+\d|passed|BUILD SUCCESSFUL|built in|Found 0 errors|tests completed" } | Select-Object -Last 2) -join " / "
    Write-Host ("[통과] {0} ({1}s) {2}" -f $name, $sec, $summary.Trim())
    return $true
  }
  Write-Host ("[실패] {0} (종료 코드 {1}, {2}s) 로그: {3}" -f $name, $code, $sec, $log)
  $lines = $text -split "`n" | Where-Object { $_ -match "error|Error|FAIL|failed|Expected|Received|expect\(|Exception|at .*:\d+" }
  if (-not $lines) { $lines = $text -split "`n" | Select-Object -Last 30 }
  $lines | Select-Object -First 60 | ForEach-Object { Write-Host ("  " + $_.TrimEnd()) }
  return $false
}

function Invoke-Checks {
  if ($Checks.Count -eq 0) { Write-Host "[건너뜀] checks (적어 둔 검사 없음)"; $script:skipped += "checks"; return $true }
  $bad = 0
  foreach ($c in $Checks) {
    if (-not (Test-Path $c.Path)) { Write-Host ("[실패] checks: 폴더 없음 {0}" -f $c.Path); $bad++; continue }
    $hits = Get-ChildItem $c.Path -Recurse -File | Select-String -Pattern $c.Pattern
    if ($hits) {
      $bad++
      Write-Host ("[실패] checks: {0}" -f $c.Name)
      $hits | Select-Object -First 10 | ForEach-Object { Write-Host ("  {0}:{1}: {2}" -f $_.Path, $_.LineNumber, $_.Line.Trim()) }
    }
  }
  if ($bad -eq 0) { Write-Host ("[통과] checks ({0}개)" -f $Checks.Count); return $true }
  return $false
}

function Invoke-Shots {
  if (-not $ShotsDir) { Write-Host "[건너뜀] shots (VERIFY_SHOTS 없음)"; $script:skipped += "shots"; return $true }
  if (-not (Test-Path $ShotsDir)) { Write-Host "[실패] shots: 폴더 없음 $ShotsDir"; return $false }
  Add-Type -AssemblyName System.Drawing
  $files = @(Get-ChildItem $ShotsDir -Filter *.png -File | Where-Object { $_.Name -ne "_montage.png" } | Sort-Object Name)
  if ($files.Count -eq 0) { Write-Host "[건너뜀] shots (PNG 없음)"; $script:skipped += "shots"; return $true }
  # 지난 합격의 해시와 비교해 바뀐 화면을 고른다.
  $manifest = Join-Path $ShotsDir "_hashes.txt"
  $old = @{}
  if (Test-Path $manifest) { Get-Content $manifest | ForEach-Object { $k, $v = $_ -split "`t", 2; if ($v) { $old[$k] = $v } } }
  $changed = @(); $lines = @()
  foreach ($f in $files) {
    $h = (Get-FileHash $f.FullName -Algorithm SHA256).Hash
    $lines += "$($f.Name)`t$h"
    if ($old[$f.Name] -ne $h) { $changed += $f.Name }
  }
  $first = -not (Test-Path $manifest)
  if ($Accept -or $first) { $lines | Set-Content $manifest -Encoding UTF8 }
  # 축소 모아보기: 칸 240px 폭, 4열, 칸마다 파일 이름.
  $cell = 240; $cols = 4; $label = 18
  $thumbs = foreach ($f in $files) {
    $img = [System.Drawing.Image]::FromFile($f.FullName)
    $hgt = [int]($img.Height * $cell / [math]::Max(1, $img.Width))
    [pscustomobject]@{ Img = $img; H = [math]::Min($hgt, $cell * 3); Name = $f.Name }
  }
  $rows = [math]::Ceiling($files.Count / $cols)
  $rowH = @(for ($r = 0; $r -lt $rows; $r++) { ($thumbs | Select-Object -Skip ($r * $cols) -First $cols | Measure-Object H -Maximum).Maximum + $label })
  $bmp = New-Object System.Drawing.Bitmap ($cell * $cols), ([int]($rowH | Measure-Object -Sum).Sum)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.Clear([System.Drawing.Color]::White)
  $font = New-Object System.Drawing.Font "Malgun Gothic", 9
  $y = 0
  for ($r = 0; $r -lt $rows; $r++) {
    for ($c = 0; $c -lt $cols; $c++) {
      $i = $r * $cols + $c
      if ($i -ge $thumbs.Count) { break }
      $t = $thumbs[$i]
      $g.DrawImage($t.Img, $c * $cell, $y + $label, $cell, $t.H)
      $mark = if ($changed -contains $t.Name) { "* " } else { "" }
      $g.DrawString($mark + $t.Name, $font, [System.Drawing.Brushes]::Black, ($c * $cell + 2), ($y + 2))
    }
    $y += $rowH[$r]
  }
  $out = Join-Path $ShotsDir "_montage.png"
  $bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose(); $bmp.Dispose(); $thumbs | ForEach-Object { $_.Img.Dispose() }
  Write-Host ("[통과] shots {0}장, 모아보기 {1}" -f $files.Count, $out)
  if ($first) { Write-Host "  비교 기준이 없어 지금 화면을 기준으로 정함" }
  elseif ($Accept) { Write-Host ("  비교 기준을 지금 화면으로 바꿈(바뀐 화면 {0})" -f $changed.Count) }
  elseif ($changed.Count) { Write-Host ("  바뀐 화면({0}): {1}" -f $changed.Count, ($changed -join ", ")) } else { Write-Host "  바뀐 화면 없음" }
  return $true
}

# -File로 부르면 "unit,build"가 한 문자열로 오므로 쉼표로 다시 나눈다.
if ($Steps.Count -eq 0) { $Steps = $DefaultSteps }
$Steps = @($Steps | ForEach-Object { $_ -split "," } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
$allOk = $true
foreach ($s in $Steps) {
  $ok = switch ($s) {
    "checks" { Invoke-Checks }
    "shots"  { Invoke-Shots }
    default {
      if ($StepCommands.Contains($s)) { Invoke-Step $s ($StepCommands[$s] -replace "\{filter\}", $Filter) }
      else { Write-Host "알 수 없는 단계: $s"; $false }
    }
  }
  if (-not $ok) { $allOk = $false; break }
}
if ($allOk) {
  $left = @(@($StepCommands.Keys) + "checks", "shots" | Where-Object { $Steps -notcontains $_ })
  $note = @()
  if ($script:skipped.Count) { $note += "건너뜀: " + ($script:skipped -join ", ") }
  if ($left.Count) { $note += "돌리지 않음: " + ($left -join ", ") }
  Write-Host ("모두 통과" + $(if ($note.Count) { " (" + ($note -join " / ") + ")" })); exit 0
} else { exit 1 }
