#Requires -Version 5.1
$HostName = "com.videograb.idm.host"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path

$RegPaths = @(
    "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$HostName",
    "HKCU:\Software\Microsoft\Edge\NativeMessagingHosts\$HostName"
)

foreach ($rp in $RegPaths) {
    if (Test-Path $rp) {
        Remove-Item -Path $rp -Recurse -Force
        Write-Host "已移除注册表项: $rp" -ForegroundColor Green
    }
}

foreach ($f in @("host.bat", "$HostName.json")) {
    $p = Join-Path $ScriptDir $f
    if (Test-Path $p) {
        Remove-Item -Path $p -Force
        Write-Host "已删除生成文件: $p" -ForegroundColor Green
    }
}

Write-Host "卸载完成。" -ForegroundColor Cyan
