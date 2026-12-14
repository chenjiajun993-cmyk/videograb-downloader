#Requires -Version 5.1
param(
    [string]$ExtensionId = "pjngnpankcglpialiiopnkomllokidhg",
    [switch]$SkipToolDownload
)

$ErrorActionPreference = "Stop"

$HostName = "com.videograb.idm.host"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$BinDir = Join-Path $ScriptDir "bin"
New-Item -ItemType Directory -Force -Path $BinDir | Out-Null

Write-Host "===============================================" -ForegroundColor Cyan
Write-Host "  VideoGrab IDM - Native Host 一键安装程序" -ForegroundColor Cyan
Write-Host "===============================================" -ForegroundColor Cyan
Write-Host ""

# 1. Locate REAL Python (NEVER pick Microsoft Store AppExecutionAlias stub in WindowsApps!)
function Find-RealPython {
    $candidates = @()
    foreach ($cmdName in @("python", "python3", "py")) {
        foreach ($c in (Get-Command $cmdName -All -ErrorAction SilentlyContinue)) {
            if ($c.Source -and ($c.Source -notmatch "\\WindowsApps\\")) {
                $candidates += $c.Source
            }
        }
    }
    # Also scan standard Python install folders directly in case PATH hasn't refreshed after winget!
    $dirs = @(
        "$env:LOCALAPPDATA\Programs\Python\Python313\python.exe",
        "$env:LOCALAPPDATA\Programs\Python\Python312\python.exe",
        "$env:LOCALAPPDATA\Programs\Python\Python311\python.exe",
        "$env:LOCALAPPDATA\Programs\Python\Python310\python.exe",
        "C:\Program Files\Python313\python.exe",
        "C:\Program Files\Python312\python.exe",
        "C:\Program Files\Python311\python.exe",
        "C:\Python313\python.exe",
        "C:\Python312\python.exe",
        "C:\Python311\python.exe"
    )
    foreach ($d in $dirs) {
        if (Test-Path $d) { $candidates += $d }
    }
    foreach ($p in ($candidates | Select-Object -Unique)) {
        try {
            $ver = & $p --version 2>&1
            if ($LASTEXITCODE -eq 0 -and ($ver -match "Python 3\.")) {
                return $p
            }
        } catch {}
    }
    return $null
}

$PythonPath = Find-RealPython
if (-not $PythonPath) {
    Write-Host "[1/5] 未检测到可用 Python，正在通过 winget 自动安装 Python 3.12..." -ForegroundColor Yellow
    $Winget = Get-Command winget -ErrorAction SilentlyContinue
    if ($Winget) {
        & winget install --id Python.Python.3.12 -e --accept-package-agreements --accept-source-agreements
        $env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")
        $PythonPath = Find-RealPython
    }
}
if (-not $PythonPath) {
    Write-Error "未检测到可用 Python（注意：WindowsApps 里的占位快捷方式不可用）。请去 https://www.python.org/downloads/ 安装 Python 3.11+（安装时勾选 Add Python to PATH），再重新双击本脚本。"
    exit 1
}
Write-Host "[1/5] 检测到真实 Python: $PythonPath" -ForegroundColor Green

# 2. Confirm Chrome Extension ID (fixed key in manifest.json -> defaults to pjngnpankcglpialiiopnkomllokidhg)
if ([string]::IsNullOrWhiteSpace($ExtensionId) -or ($ExtensionId -notmatch '^[a-p]{32}$')) {
    $ExtensionId = "pjngnpankcglpialiiopnkomllokidhg"
}
Write-Host "[2/5] 插件 ID: $ExtensionId（固定 ID，无需手动复制）" -ForegroundColor Green

# 3. Install yt-dlp, ffmpeg & Node.js (needed for YouTube 4K JS challenge) if missing
if (-not $SkipToolDownload) {
    Write-Host "[3/5] 检查 yt-dlp / ffmpeg / Node.js 依赖..." -ForegroundColor Cyan

    $YtDlpLocal = Join-Path $BinDir "yt-dlp.exe"
    $YtDlpSys = Get-Command yt-dlp -ErrorAction SilentlyContinue
    if (-not (Test-Path $YtDlpLocal) -and -not $YtDlpSys) {
        Write-Host "  -> 未检测到 yt-dlp，正在通过 pip 安装..." -ForegroundColor Yellow
        try {
            & $PythonPath -m pip install -U yt-dlp --quiet
            Write-Host "  -> pip 安装 yt-dlp 成功" -ForegroundColor Green
        } catch {
            Write-Host "  -> pip 安装失败，尝试从 GitHub 下载 yt-dlp.exe..." -ForegroundColor Yellow
            try {
                Invoke-WebRequest -Uri "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe" -OutFile $YtDlpLocal -UseBasicParsing
                Write-Host "  -> 已下载 yt-dlp.exe 到 $YtDlpLocal" -ForegroundColor Green
            } catch {
                Write-Warning "自动下载 yt-dlp 失败，请手动执行: pip install -U yt-dlp 或下载 yt-dlp.exe 放入 $BinDir"
            }
        }
    } else {
        Write-Host "  -> 已检测到 yt-dlp" -ForegroundColor Green
    }

    $FfmpegLocal = Join-Path $BinDir "ffmpeg.exe"
    $FfmpegSys = Get-Command ffmpeg -ErrorAction SilentlyContinue
    if (-not (Test-Path $FfmpegLocal) -and -not $FfmpegSys) {
        Write-Host "  -> 未检测到 ffmpeg，尝试通过 winget 安装..." -ForegroundColor Yellow
        $Winget = Get-Command winget -ErrorAction SilentlyContinue
        if ($Winget) {
            try {
                & winget install --id Gyan.FFmpeg -e --accept-package-agreements --accept-source-agreements
                Write-Host "  -> winget 安装 ffmpeg 完成" -ForegroundColor Green
            } catch {
                Write-Warning "winget 安装 ffmpeg 失败，你可手动下载 ffmpeg.exe 放到 $BinDir"
            }
        } else {
            Write-Warning "未找到 winget。请手动下载 ffmpeg.exe 并放到 $BinDir（否则音画分离视频无法合并为 MP4）。"
        }
    } else {
        Write-Host "  -> 已检测到 ffmpeg" -ForegroundColor Green
    }

    $JsRt = (Get-Command node -ErrorAction SilentlyContinue)
    if (-not $JsRt) { $JsRt = (Get-Command deno -ErrorAction SilentlyContinue) }
    if (-not $JsRt) {
        Write-Host "  -> 未检测到 Node.js（YouTube 4K 解析需要），尝试通过 winget 安装 Node.js LTS..." -ForegroundColor Yellow
        $Winget = Get-Command winget -ErrorAction SilentlyContinue
        if ($Winget) {
            try {
                & winget install --id OpenJS.NodeJS.LTS -e --accept-package-agreements --accept-source-agreements
                Write-Host "  -> Node.js 安装完成" -ForegroundColor Green
            } catch {
                Write-Warning "自动安装 Node.js 失败，如需下载 YouTube 4K 请手动安装 Node.js: https://nodejs.org/"
            }
        } else {
            Write-Warning "如需下载 YouTube 4K，请安装 Node.js: https://nodejs.org/"
        }
    } else {
        Write-Host "  -> 已检测到 JS 运行时: $($JsRt.Source)" -ForegroundColor Green
    }
}

# 4. Generate launcher .bat, manifest .json, and register in HKCU for Chrome & Edge
Write-Host "[4/5] 写入 Native Messaging Host 配置并注册到当前用户注册表..." -ForegroundColor Cyan

$HostPy = Join-Path $ScriptDir "host.py"
$HostBat = Join-Path $ScriptDir "host.bat"
$ManifestPath = Join-Path $ScriptDir "$HostName.json"

# IMPORTANT: Use UTF-8 + `chcp 65001 >nul` in host.bat so paths containing Chinese characters NEVER break!
$BatContent = "@echo off`r`nchcp 65001 >nul`r`n`"$PythonPath`" -u `"$HostPy`" %*`r`n"
[System.IO.File]::WriteAllText($HostBat, $BatContent, (New-Object System.Text.UTF8Encoding($false)))

$ManifestObj = @{
    name            = $HostName
    description     = "VideoGrab IDM Native Messaging Host (yt-dlp + ffmpeg)"
    path            = $HostBat
    type            = "stdio"
    allowed_origins = @(
        "chrome-extension://$ExtensionId/"
    )
}
$ManifestJson = $ManifestObj | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText($ManifestPath, $ManifestJson, (New-Object System.Text.UTF8Encoding($false)))

$RegPaths = @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Chromium\NativeMessagingHosts\$HostName",
    "HKCU:\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Vivaldi\NativeMessagingHosts\$HostName"
)

foreach ($rp in $RegPaths) {
    New-Item -Path $rp -Force | Out-Null
    Set-ItemProperty -Path $rp -Name "(default)" -Value $ManifestPath
    Write-Host "  -> 已注册: $rp" -ForegroundColor Green
}

# 5. Live Self-Test: actually send a Native Messaging ping to host.bat and verify JSON reply!
Write-Host ""
Write-Host "[5/5] 正在自检本地引擎连接..." -ForegroundColor Cyan
$SelfTestCode = @'
import subprocess, struct, json, sys
bat = sys.argv[1]
p = subprocess.Popen([bat], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
msg = json.dumps({"action": "ping", "requestId": "selftest"}).encode("utf-8")
p.stdin.write(struct.pack("<I", len(msg)) + msg)
p.stdin.flush()
raw_len = p.stdout.read(4)
if len(raw_len) < 4:
    err = p.stderr.read().decode("utf-8", errors="replace")
    print("FAIL:", err)
    sys.exit(1)
n = struct.unpack("<I", raw_len)[0]
reply = json.loads(p.stdout.read(n).decode("utf-8"))
p.terminate()
print("SELFTEST_OK", json.dumps(reply, ensure_ascii=False))
'@
try {
    $testOut = $SelfTestCode | & $PythonPath - $HostBat 2>&1
    if ($LASTEXITCODE -eq 0 -and ($testOut -match "SELFTEST_OK")) {
        Write-Host "  -> 本地引擎实测联通成功！$testOut" -ForegroundColor Green
    } else {
        Write-Warning "自检返回异常：$testOut"
    }
} catch {
    Write-Warning "自检异常：$_"
}

Write-Host ""
Write-Host "全部安装完成！" -ForegroundColor Green
Write-Host "Manifest 路径: $ManifestPath"
Write-Host "请点击 Chrome 右上角 VideoGrab IDM 图标（或在 chrome://extensions 刷新一下扩展），看到绿灯「加速引擎已开」即可下载 B站 4K / 油管 4K！" -ForegroundColor Cyan
