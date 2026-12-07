param([ValidateSet('setup', 'start', 'dev', 'restart', 'stop', 'check')][string]$Command = 'setup')

$ErrorActionPreference = 'Stop'
$Command = $Command.ToLowerInvariant()
$root = Split-Path -Parent $PSScriptRoot
$stateDirectory = Join-Path $root '.relay-setup'
$runtimeDirectory = Join-Path $stateDirectory 'runtime'
$managedNode = Join-Path $runtimeDirectory 'node.exe'
$npmRelativePath = 'node_modules\npm\bin\npm-cli.js'
$probe = Join-Path $PSScriptRoot 'check-node-runtime.mjs'

function Test-RelayNode([string]$Node) {
    if (!$Node -or !(Test-Path -LiteralPath $Node -PathType Leaf)) { return $false }
    # Windows PowerShell can convert native stderr into a terminating error.
    $ErrorActionPreference = 'Continue'
    & $Node $probe *> $null
    return $LASTEXITCODE -eq 0
}

function Test-ManagedRuntime {
    return (Test-Path -LiteralPath (Join-Path $runtimeDirectory $npmRelativePath) -PathType Leaf) -and
        (Test-Path -LiteralPath (Join-Path $runtimeDirectory 'npm.cmd') -PathType Leaf) -and
        (Test-RelayNode $managedNode)
}

function Test-SystemRuntime([string]$Node, [string]$Npm) {
    if (!$Npm -or !(Test-RelayNode $Node)) { return $false }
    $ErrorActionPreference = 'Continue'
    & $Npm --version *> $null
    return $LASTEXITCODE -eq 0
}

function Install-RelayRuntime {
    $version = '24.18.0'
    $processor = $env:PROCESSOR_ARCHITEW6432
    if (!$processor) { $processor = $env:PROCESSOR_ARCHITECTURE }
    $architecture = switch ($processor) {
        'AMD64' { 'x64' }
        'ARM64' { 'arm64' }
        default { throw '自动安装 Node.js 需要 64 位 Windows（x64 或 ARM64）。' }
    }
    $distribution = "node-v$version-win-$architecture"
    $archiveName = "$distribution.zip"
    # Node.js v24.18.0 release SHASUMS256.txt, pinned with the version.
    $checksums = @{
        x64 = '0ae68406b42d7725661da979b1403ec9926da205c6770827f33aac9d8f26e821'
        arm64 = 'f274669adb93b1fd0fbf8f21fd078609e9dcc84333d4f2718d2dde3f9a161a01'
    }
    [void][IO.Directory]::CreateDirectory($stateDirectory)
    try {
        $installLock = [IO.File]::Open((Join-Path $stateDirectory 'runtime-install.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
    } catch [IO.IOException] {
        throw '无法取得 Node.js 安装锁，请等待正在运行的初始化完成后重试。'
    }
    try {
        if (Test-ManagedRuntime) { return }
        $stage = Join-Path $stateDirectory ('runtime-stage-' + [guid]::NewGuid().ToString('N'))
        [void][IO.Directory]::CreateDirectory($stage)
        $preserveStage = $false
        try {
            Write-Host "正在为 Relay 安装 Node.js $version LTS ($architecture)…"
            $archive = Join-Path $stage $archiveName
            $ProgressPreference = 'SilentlyContinue'
            [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
            Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/v$version/$archiveName" -OutFile $archive -TimeoutSec 300
            $hashAlgorithm = [Security.Cryptography.SHA256]::Create()
            $archiveStream = [IO.File]::OpenRead($archive)
            try {
                $hash = [BitConverter]::ToString($hashAlgorithm.ComputeHash($archiveStream)).Replace('-', '')
            } finally {
                $archiveStream.Dispose()
                $hashAlgorithm.Dispose()
            }
            if ($hash -ne $checksums[$architecture]) {
                throw 'Node.js 下载文件的 SHA-256 校验失败。'
            }
            Add-Type -AssemblyName System.IO.Compression.FileSystem
            [IO.Compression.ZipFile]::ExtractToDirectory($archive, $stage)
            $extracted = Join-Path $stage $distribution
            $node = Join-Path $extracted 'node.exe'
            $npm = Join-Path $extracted $npmRelativePath
            if (!(Test-RelayNode $node) -or !(Test-Path -LiteralPath $npm -PathType Leaf)) {
                throw '下载的 Node.js 或 npm 未通过运行时检查。'
            }
            & $node $npm --version | Out-Null
            if ($LASTEXITCODE -ne 0) { throw '下载的 npm 未通过运行时检查。' }
            $previousRuntime = Join-Path $stage 'previous-runtime'
            if (Test-Path -LiteralPath $runtimeDirectory) {
                Move-Item -LiteralPath $runtimeDirectory -Destination $previousRuntime
                $preserveStage = $true
            }
            try {
                [IO.Directory]::Move($extracted, $runtimeDirectory)
            } catch {
                if ($preserveStage) {
                    Move-Item -LiteralPath $previousRuntime -Destination $runtimeDirectory
                    $preserveStage = $false
                }
                throw
            }
            $preserveStage = $false
        } finally {
            if (!$preserveStage) { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue }
        }
    } finally {
        $installLock.Dispose()
    }
}

$originalPath = $env:Path
$originalNpm = $env:npm_execpath
$originalNpmNode = $env:npm_node_execpath
$exitCode = 1
Push-Location -LiteralPath $root
try {
    $setupHelp = $Command -eq 'setup' -and ($args -contains 'help' -or $args -contains '--help')
    if ($setupHelp) {
        Write-Host '用法：relay.ps1 setup [--check-only] [--force] [--registry=current|china|URL]'
        $exitCode = 0
    } else {
        $systemNode = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        $systemNpm = Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if (Test-ManagedRuntime) {
            $node = $managedNode
        } elseif (Test-SystemRuntime $systemNode.Source $systemNpm.Source) {
            $node = $systemNode.Source
        } elseif ($Command -eq 'setup' -and $args -notcontains '--check-only' -and $args -notcontains '--managed-recovery') {
            if (Test-Path -LiteralPath (Join-Path $root '.git')) {
                $conflicts = & git diff --name-only --diff-filter=U
                if ($LASTEXITCODE -ne 0) { throw '无法检查 Git 冲突，请确认 Git 可用。' }
                if ($conflicts) { throw '存在未解决的 Git 冲突，请先解决冲突。' }
            }
            Install-RelayRuntime
            $node = $managedNode
        } else {
            throw '缺少可用的 Node.js 和 npm，请先运行 relay.ps1 setup。'
        }
        $nodeDirectory = Split-Path -Parent $node
        $env:Path = "$nodeDirectory;$originalPath"
        if ($node -eq $managedNode) {
            $env:npm_execpath = Join-Path $runtimeDirectory $npmRelativePath
            $env:npm_node_execpath = $managedNode
        }
        & $node (Join-Path $PSScriptRoot 'relay-command.mjs') $Command @args
        $exitCode = $LASTEXITCODE
    }
} catch {
    [Console]::Error.WriteLine("Relay ${Command}：$($_.Exception.Message)")
} finally {
    Pop-Location
    $env:Path = $originalPath
    $env:npm_execpath = $originalNpm
    $env:npm_node_execpath = $originalNpmNode
}
exit $exitCode
