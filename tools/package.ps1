# 打包 V2 发布物（作者本机用）：节点 zip + 插件 zip
#
# 约定：节点仓库与插件仓库在同一工作区下互为兄弟目录：
#   <workspace>/Ps-Comfy-TiHeaveN-V2-CustomNodes   ← 本脚本所在仓库
#   <workspace>/Ps-Comfy-TiHeaveN-V2-UXP-Plugin
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File tools/package.ps1
#   powershell ... -SkipPluginBuild        # 复用已有 dist/

param(
    [string]$OutDir,
    [switch]$SkipPluginBuild
)

$ErrorActionPreference = "Stop"
$nodeRoot = Split-Path $PSScriptRoot -Parent
$workspace = Split-Path $nodeRoot -Parent
$pluginRoot = Join-Path $workspace "Ps-Comfy-TiHeaveN-V2-UXP-Plugin"
if (-not $OutDir) { $OutDir = Join-Path $workspace "dist-pkg" }

$version = (Select-String -Path (Join-Path $nodeRoot "pyproject.toml") -Pattern '^version\s*=\s*"([^"]+)"').Matches[0].Groups[1].Value
if (-not $version) { throw "无法从 pyproject.toml 读取版本号" }
Write-Host "打包版本: $version"

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

function Compress-Folder {
    param(
        [string]$Source,
        [string]$ZipPath,
        [string[]]$ExcludeNames = @()
    )
    $leaf = Split-Path $Source -Leaf
    $staging = Join-Path $env:TEMP ("psv2-pack-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $staging | Out-Null
    Copy-Item -LiteralPath $Source -Destination (Join-Path $staging $leaf) -Recurse -Force

    if ($ExcludeNames.Count -gt 0) {
        Get-ChildItem -LiteralPath (Join-Path $staging $leaf) -Recurse -Force |
            Where-Object { $ExcludeNames -contains $_.Name } |
            ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }
    }

    if (Test-Path -LiteralPath $ZipPath) { Remove-Item -LiteralPath $ZipPath -Force }
    Compress-Archive -LiteralPath (Join-Path $staging $leaf) -DestinationPath $ZipPath -CompressionLevel Optimal
    Remove-Item -LiteralPath $staging -Recurse -Force
    $size = [math]::Round((Get-Item -LiteralPath $ZipPath).Length / 1KB, 1)
    Write-Host ("  生成 {0} ({1} KB)" -f (Split-Path $ZipPath -Leaf), $size)
}

# 1) 插件：先构建，再把 dist 打成 zip
if (-not $SkipPluginBuild) {
    if (-not (Test-Path (Join-Path $pluginRoot "package.json"))) {
        Write-Warning "找不到插件仓库：$pluginRoot（跳过插件打包）"
    } else {
        Write-Host "构建插件…"
        Push-Location $pluginRoot
        try {
            if (-not (Test-Path (Join-Path $pluginRoot "node_modules"))) {
                npm install --no-fund --no-audit
            }
            npm run build
        } finally {
            Pop-Location
        }
    }
}

$pluginSource = Join-Path $pluginRoot "plugin"
$pluginDist = Join-Path $pluginRoot "dist"
if (Test-Path $pluginSource) {
    if (Test-Path $pluginDist) { Remove-Item -LiteralPath $pluginDist -Recurse -Force }
    New-Item -ItemType Directory -Path $pluginDist | Out-Null
    Copy-Item -Path (Join-Path $pluginSource "*") -Destination $pluginDist -Recurse -Force
    Write-Host "已从 plugin/ 生成 dist/（构建产物在 plugin/ 里）"
}

if (Test-Path $pluginDist) {
    $staging = Join-Path $env:TEMP ("psv2-plugin-" + [guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $staging | Out-Null
    Copy-Item -LiteralPath $pluginDist -Destination (Join-Path $staging "Ps-Comfy-TiHeaveN-V2-UXP-Plugin") -Recurse -Force
    $zip = Join-Path $OutDir ("Ps-Comfy-TiHeaveN-V2-UXP-Plugin-{0}.zip" -f $version)
    if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip -Force }
    Compress-Archive -LiteralPath (Join-Path $staging "Ps-Comfy-TiHeaveN-V2-UXP-Plugin") -DestinationPath $zip -CompressionLevel Optimal
    Remove-Item -LiteralPath $staging -Recurse -Force
    Write-Host ("  生成 {0} ({1} KB)" -f (Split-Path $zip -Leaf), [math]::Round((Get-Item -LiteralPath $zip).Length / 1KB, 1))
} else {
    Write-Warning "插件 dist 不存在，跳过插件打包"
}

# 2) 节点：排除版本控制与缓存
Compress-Folder -Source $nodeRoot `
    -ZipPath (Join-Path $OutDir ("Ps-Comfy-TiHeaveN-V2-CustomNodes-{0}.zip" -f $version)) `
    -ExcludeNames @(".git", "__pycache__", ".pdm-python", "publishid.txt", "*.pyc")

Write-Host "完成，输出目录: $OutDir"
Get-ChildItem -LiteralPath $OutDir -File | Select-Object Name, @{n = "大小(KB)"; e = { [math]::Round($_.Length / 1KB, 1) } } | Format-Table -AutoSize
