[CmdletBinding()]
param(
  [int]$Port = 4173,
  [switch]$NoBrowser,
  [switch]$Check
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

function Fail([string]$Message) {
  Write-Host ""
  Write-Host $Message -ForegroundColor Red
  if (-not $Check) { Read-Host "按回车退出" | Out-Null }
  exit 1
}

$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCommand) {
  Fail "未找到 Node.js。请安装 Node.js >= 22.11.0：https://nodejs.org/"
}

$nodeVersion = (& node -v).Trim().TrimStart('v')
if ([version]$nodeVersion -lt [version]'22.11.0') {
  Fail "需要 Node.js >= 22.11.0，当前为 $nodeVersion。"
}

if (-not (Test-Path (Join-Path $root 'node_modules'))) {
  Write-Host "首次启动：正在安装依赖（npm ci）..."
  & npm ci
  if ($LASTEXITCODE -ne 0) { Fail "依赖安装失败，请在仓库根目录手动执行 npm ci。" }
}

function Test-PortFree([int]$Candidate) {
  $listener = $null
  try {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $Candidate)
    $listener.Start()
    return $true
  } catch {
    return $false
  } finally {
    if ($listener) { $listener.Stop() }
  }
}

$chosenPort = $null
for ($candidate = $Port; $candidate -lt ($Port + 20); $candidate++) {
  if (Test-PortFree $candidate) { $chosenPort = $candidate; break }
}
if (-not $chosenPort) { Fail "端口 $Port-$($Port + 19) 均被占用，无法启动。" }

if ($Check) {
  Write-Host "OK node=$nodeVersion port=$chosenPort root=$root"
  exit 0
}

$baseUrl = "http://127.0.0.1:$chosenPort/"
Write-Host "启动 MEMA 参考宿主（演示/开发模式）..."
Write-Host "仅监听本机回环地址；关闭本窗口或按 Ctrl+C 停止。"

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = $env:ComSpec
$psi.Arguments = "/d /s /c `"npm run shell -- --port $chosenPort`""
$psi.WorkingDirectory = $root
$psi.UseShellExecute = $false
$process = [System.Diagnostics.Process]::Start($psi)

try {
  $ready = $false
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Milliseconds 500
    if ($process.HasExited) {
      Fail "宿主进程提前退出（退出码 $($process.ExitCode)），请查看上方日志。"
    }
    try {
      $response = Invoke-WebRequest -UseBasicParsing -Uri "$($baseUrl)api/bootstrap" -TimeoutSec 2
      if ($response.StatusCode -eq 200) { $ready = $true; break }
    } catch {
      # 服务尚未就绪，继续等待。
    }
  }
  if (-not $ready) { Fail "宿主启动超时（30 秒）。" }

  Write-Host ""
  Write-Host "工作台：$baseUrl"
  Write-Host "安装：$($baseUrl)setup.html"
  Write-Host "插件管理：$($baseUrl)manage.html"
  Write-Host "能力仓库：$($baseUrl)repository.html"
  Write-Host ""
  if (-not $NoBrowser) { Start-Process $baseUrl | Out-Null }
  Wait-Process -Id $process.Id
} finally {
  if ($process -and -not $process.HasExited) {
    & taskkill /T /F /PID $process.Id 2>$null | Out-Null
  }
}
