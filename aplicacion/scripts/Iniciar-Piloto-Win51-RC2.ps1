#requires -Version 5.1
[CmdletBinding()]
param(
    [ValidateSet('Normal', 'PilotException')][string]$Mode,
    [string]$ConfigPath,
    [switch]$ValidateOnly,
    [switch]$ExtractOnce,
    [switch]$SkipBuild,
    [ValidateRange(1,5000)][int]$PageSize = 1000,
    [ValidateRange(1,100000)][int]$MaxRows = 100000,
    [ValidateRange(1,1000)][int]$MaxPages = 1000
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function ConvertTo-ProtegeNativeArgument {
    param([AllowEmptyString()][string]$Value)
    # CRT-compatible quoting, including embedded quotes and trailing backslashes.
    return '"' + [regex]::Replace([regex]::Replace($Value, '(\\*)"', '$1$1\"'), '(\\+)$', '$1$1') + '"'
}

function New-ProtegeProcessInfo {
    param([string]$File, [string[]]$Arguments, [string]$WorkingDirectory, [hashtable]$Variables)
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = $File
    $info.Arguments = (($Arguments | ForEach-Object { ConvertTo-ProtegeNativeArgument $_ }) -join ' ')
    $info.WorkingDirectory = $WorkingDirectory
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.EnvironmentVariables.Clear()
    foreach ($name in @('PATH','SystemRoot','windir','COMSPEC','PATHEXT','TEMP','TMP','USERPROFILE','APPDATA','LOCALAPPDATA','HOME','LANG','LD_LIBRARY_PATH','DOTNET_ROOT')) {
        $value = [Environment]::GetEnvironmentVariable($name)
        if ($null -ne $value) { $info.EnvironmentVariables[$name] = $value }
    }
    $info.EnvironmentVariables['DOTNET_NOLOGO'] = '1'
    $info.EnvironmentVariables['DOTNET_CLI_TELEMETRY_OPTOUT'] = '1'
    $info.EnvironmentVariables['PYTHONUTF8'] = '1'
    $info.EnvironmentVariables['PYTHONDONTWRITEBYTECODE'] = '1'
    foreach ($key in $Variables.Keys) { $info.EnvironmentVariables[$key] = [string]$Variables[$key] }
    return $info
}

function Start-ProtegeChild {
    param([System.Diagnostics.ProcessStartInfo]$Info)
    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $Info
    try {
        if (-not $process.Start()) { throw 'CHILD_START_FAILED' }
        return $process
    }
    finally {
        # The OS has copied the child environment. Do not retain it in StartInfo.
        $Info.EnvironmentVariables.Clear()
    }
}

function Stop-ProtegeChild {
    param($Process)
    if ($null -ne $Process) {
        try {
            if (-not $Process.HasExited) { $Process.Kill() }
            if (-not $Process.WaitForExit(5000)) { throw 'JOB_CLEANUP_FAILED' }
        }
        finally { $Process.Dispose() }
    }
}

function New-ProtegeWindowsJob {
    # Distinct CLR namespace also permits testing alongside earlier releases.
    if ($null -eq ('Protege.Win51.RC1.ProtegePilotJob' -as [type])) {
        Add-Type -Path (Join-Path $PSScriptRoot 'ProtegePilotJob.paraRC2.cs')
    }
    return [Protege.Win51.RC1.ProtegePilotJob]::Create()
}

function Start-ProtegeJobChild {
    param($Job, [System.Diagnostics.ProcessStartInfo]$Info, [ValidateSet('API','BRIDGE')][string]$Role)
    try { return [Protege.Win51.RC1.ProtegePilotJob]::Start($Job, $Info, $Role) }
    finally { $Info.EnvironmentVariables.Clear() }
}

function Resolve-ProtegeConfigPath {
    param([string]$Path, [string]$Root)
    if ([string]::IsNullOrWhiteSpace($Path)) {
        return (Join-Path (Join-Path $Root 'config') 'piloto.local.json')
    }
    # Resolve relative overrides against the caller's PowerShell location.
    return $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path)
}

function Read-ProtegeConsoleCredential {
    param([string]$Login)
    if ([string]::IsNullOrWhiteSpace($Login)) { throw 'CREDENTIAL_LOGIN_REQUIRED' }
    $secure = Read-Host -Prompt 'Contrasena SQL de la cuenta configurada' -AsSecureString
    if ($null -eq $secure) { throw 'CREDENTIAL_ENTRY_CANCELLED' }
    try {
        if ($secure.Length -eq 0) { throw 'CREDENTIAL_ENTRY_CANCELLED' }
        return [PSCredential]::new($Login, $secure)
    } catch { $secure.Dispose(); throw }
}

function Read-ProtegeBatchMeta {
    param([string]$Path)
    $file = Get-Item -LiteralPath $Path
    if ($file.Length -gt 10MB) { throw 'EXTRACTION_OUTPUT_UNCONFIRMED' }
    return ([IO.File]::ReadAllText($file.FullName) | ConvertFrom-Json)
}

function New-ProtegeBatchDirectory {
    param([string]$OutputDirectory)
    [void][IO.Directory]::CreateDirectory($OutputDirectory)
    $id = [Guid]::NewGuid().ToString('N')
    $batch = [pscustomobject]@{
        Stage = Join-Path $OutputDirectory ('.pendiente-' + $id)
        Final = Join-Path $OutputDirectory ('lote-' + $id)
    }
    # Keep the output directory's permissions. An existing stage cannot be reused.
    [void](New-Item -Path $batch.Stage -ItemType Directory -ErrorAction Stop)
    return $batch
}

function Assert-ProtegeNewBatch {
    param([string]$OutputDirectory)
    try {
        $aPath = Join-Path $OutputDirectory 'entrada-a.json'
        $bPath = Join-Path $OutputDirectory 'salida-b.json'
        $a = Read-ProtegeBatchMeta $aPath
        $b = Read-ProtegeBatchMeta $bPath
        $receipt = Read-ProtegeBatchMeta (Join-Path $OutputDirectory 'recibo-extraccion.json')
        $aHash = (Get-FileHash -LiteralPath $aPath -Algorithm SHA256).Hash.ToLowerInvariant()
        $bHash = (Get-FileHash -LiteralPath $bPath -Algorithm SHA256).Hash.ToLowerInvariant()
        $id = [string]$a.id
        if ($a.contract_id -cne 'PROTEGE.EVENTOS' -or $a.contract_version -cne '1.0.0' -or
            [string]::IsNullOrWhiteSpace($id) -or
            $b.contract_id -cne 'PROTEGE.S7.PRESENTACION' -or $b.contract_version -cne '0.4.0' -or $b.snapshot_id -cne ($id + '-P2') -or
            $b.artifact_kind -cne 'RESULTADO_ANALITICO' -or
            $receipt.contract_id -cne 'PROTEGE.SQL.RECIBO' -or $receipt.contract_version -cne '1.0.0' -or
            $receipt.synthetic -isnot [bool] -or $receipt.synthetic -or
            $receipt.source -cne 'PROTEGE_SQL' -or $receipt.time_field -cne 'rec_tfechahora' -or
            $receipt.normalization_offset_minutes -ne -360 -or $id -cne ('SQL-' + $receipt.extraction_id) -or
            $receipt.row_count -ne $a.events.Count -or
            $receipt.input_sha256 -cne $aHash -or $receipt.snapshot_sha256 -cne $bHash -or
            $a.synthetic -isnot [bool] -or $a.synthetic -or $b.synthetic -isnot [bool] -or $b.synthetic) {
            throw 'EXTRACTION_OUTPUT_UNCONFIRMED'
        }
    } catch { throw 'EXTRACTION_OUTPUT_UNCONFIRMED' }
}

function New-ProtegeBridgeArguments {
    param([string]$Root, $Config, [string]$Output, [int]$PageSize, [int]$MaxPages, [int]$MaxRows)
    return @('-X','utf8','-B',(Join-Path $root 'bridge\diagnosticar_extraccion.py'),'--api-url','http://127.0.0.1:18782',
        '--desde-sql',[string]$config.FromSql,'--hasta-sql',[string]$config.UntilSql,'--page-size',[string]$PageSize,
        '--max-pages',[string]$MaxPages,'--max-rows',[string]$MaxRows,
        '--sql-offset-minutes','-360','--evidencia-reloj',[string]$config.ClockEvidence,
        '--output',(Join-Path $output 'entrada-a.json'),'--snapshot-output',(Join-Path $output 'salida-b.json'),
        '--b05-root',(Join-Path $root 'b05'))
}

function Get-ProtegeBridgeResult {
    param([int]$ExitCode)
    # Bind the diagnostic to an integer exit status. Only return names from the
    # shipped, hash-checked codebook; never parse console output or SQL errors.
    $fallback = 'BRIDGE_UNCLASSIFIED_EXIT_' + $ExitCode.ToString([Globalization.CultureInfo]::InvariantCulture)
    try {
        $root = Split-Path -Parent $PSScriptRoot
        $path = Join-Path (Join-Path $root 'bridge') 'codigos_extraccion.json'
        $bytes = [IO.File]::ReadAllBytes($path)
        $sha = [Security.Cryptography.SHA256]::Create()
        try { $hash = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant() }
        finally { $sha.Dispose() }
        if ($hash -cne '4dc4b1502f589a18b9b136fcdcea29b6216437c5bfd02053c149ded3f19be152') { return $fallback }
        $table = [Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json
        $entry = $table.codes.PSObject.Properties[[string]$ExitCode]
        if ($null -ne $entry -and $entry.Value -cmatch '\A(?:API|BRIDGE)_[A-Z0-9_]{1,90}\z') { return [string]$entry.Value }
    } catch { }
    return $fallback
}

function Close-ProtegeJobChildren {
    param($Job, $Bridge, $Api)
    # Closing the last job handle initiates asynchronous process termination.
    # Wait first; race-free fallback uses the original process handle.
    if ($null -ne $Job) {
        try { $Job.Dispose() } catch { 'CLEANUP_JOB_CLOSE_FAILED' }
    }
    foreach ($role in @('BRIDGE','API')) {
        $child = if ($role -ceq 'BRIDGE') { $Bridge } else { $Api }
        if ($null -eq $child) { continue }
        try {
            if (-not $child.WaitForExit(5000)) {
                try { $child.Kill() }
                catch { if (-not $child.WaitForExit(5000)) { throw } }
                if (-not $child.WaitForExit(5000)) { throw 'JOB_CLEANUP_FAILED' }
            }
        } catch {
            $detail = Get-ProtegeSafeError $_.Exception
            if ($detail -cmatch '\AJOB_(?:API|BRIDGE)_(?:WAIT|STOP)_WIN32_[0-9]{1,10}\z') {
                'CLEANUP_' + $role + '_' + $detail
            } else { 'CLEANUP_' + $role + '_EXIT_UNCONFIRMED' }
        } finally {
            try { $child.Dispose() } catch { 'CLEANUP_' + $role + '_DISPOSE_FAILED' }
        }
    }
}

function Get-ProtegeSafeError {
    param([System.Exception]$Exception)
    # PS 5.1 wraps static CLR calls in MethodInvocationException. Only
    # exact codes from this launcher or the bounded API preflight may escape.
    for ($errorItem = $Exception; $null -ne $errorItem; $errorItem = $errorItem.InnerException) {
        $message = $errorItem.Message
        if ($message -cmatch '\ABRIDGE_RESULT:(-?[0-9]{1,10})\z') {
            $exitValue = 0
            if ([int]::TryParse($Matches[1], [ref]$exitValue)) { return (Get-ProtegeBridgeResult $exitValue) }
        }
        if ($message -cmatch '\AJOB_(?:SESSION|API|BRIDGE)_(?:CREATE|CONFIG|ASSIGN|MEMBERSHIP|SIZE|INIT|STDIO|JOB_LIST|HANDLE_LIST|CREATE_PROCESS|RESUME|WAIT|STOP|EXIT_CODE)_WIN32_[0-9]{1,10}\z') { return $message }
        if ($message -cmatch '\AConfiguracion rechazada: ([A-Z0-9_]+)\z') {
            $code = $Matches[1]
            if ($code -cin @('SQL_NOT_CONFIGURED','SQL_CONFIGURATION_INVALID','SQL_ENCRYPTION_REQUIRED',
                'SQL_CERTIFICATE_OVERRIDE_NOT_ALLOWED','SQL_TLS_CONFIGURATION_INVALID','SQL_CERTIFICATE_VALIDATION_REQUIRED',
                'SQL_PILOT_NOT_ENABLED','SQL_PILOT_ENVIRONMENT_FORBIDDEN','SQL_PILOT_REQUIRES_SQL_MODE',
                'SQL_PILOT_LOOPBACK_REQUIRED','SQL_PILOT_REQUIRES_EXPLICIT_MANDATORY_TRUST','SQL_PILOT_SQL_LOGIN_REQUIRED',
                'SQL_PILOT_NOT_AUTHORIZED','SQL_PILOT_AUTHORIZATION_REQUIRED','SQL_PILOT_AUTHORIZATION_INVALID',
                'SQL_PILOT_AUTHORIZATION_EXPIRED','SQL_PILOT_AUTHORIZATION_UNAVAILABLE','SQL_PILOT_TARGET_MISMATCH',
                'SQL_TARGET_NOT_CONFIGURED','SQL_EXISTING_DATABASE_REQUIRED','INVALID_CONFIGURATION','SQL_CLOCK_NOT_CONFIGURED',
                'INVALID_SQL_TIMESTAMP','INVALID_WINDOW_OR_PAGE_SIZE','SOURCE_SELECTION_UNVERIFIED','SOURCE_PLAN_UNAVAILABLE','INVALID_SOURCE_PLAN',
                'SOURCE_PLAN_EXPIRED_OR_UNDATED','SOURCE_OWNERSHIP_OVERLAP','GENERAL_MONTHLY_RECONCILIATION_REQUIRED',
                'PARTITION_IDENTITY_UNVERIFIED','SOURCE_TYPE_CONFLICT','SOURCE_WINDOW_NOT_ATTESTED','SELECTED_SOURCE_LIMIT_EXCEEDED')) { return $code }
        }
        if ($message -cmatch '\A([A-Z][A-Z0-9_]{1,70})(?::|\z)') {
            $code = $Matches[1]
            if ($code -cin @('EXTRACTION_OUTPUT_UNCONFIRMED','OUTPUT_DIRECTORY_FAILED','OUTPUT_PUBLISH_FAILED','OUTPUT_CLEANUP_FAILED','PYTHON_NOT_FOUND','EXCLUSIVE_ACTION_REQUIRED','API_START_FAILED','API_STOPPED_UNEXPECTEDLY','BUILD_REQUIRED','CHECK_FAILED','CHECK_TIMEOUT',
                'CHILD_START_FAILED','CREDENTIAL_ENTRY_CANCELLED','CREDENTIAL_LOGIN_REQUIRED','EXTRACTION_FAILED','HEALTH_CHECK_FAILED',
                'JOB_API_NOT_MEMBER','JOB_BRIDGE_NOT_MEMBER','JOB_CLEANUP_FAILED','JOB_ENVIRONMENT_INVALID','JOB_EXECUTABLE_INVALID','JOB_INVALID_ROLE',
                'LOCAL_CONFIG_TOO_LARGE','LOCAL_PATH_REQUIRED','MODE_REQUIRED','PILOT_WINDOWS_REQUIRED','PORT_18782_BUSY','PREFLIGHT_FAILED',
                'SECRET_FIELD_FORBIDDEN_IN_LOCAL_CONFIG','SESSION_DOCUMENT_CHANGED','SESSION_EXPIRED','SOURCE_PLAN_EXPIRED_OR_UNDATED',
                'SOURCE_SELECTION_UNVERIFIED','SQL_CLOCK_NOT_CONFIGURED','SQL_PILOT_AUTHORIZATION_EXPIRED','SQL_PILOT_NOT_AUTHORIZED',
                'SQL_TARGET_NOT_CONFIGURED','UTC_DATE_REQUIRED')) { return $code }
        }
    }
    return 'PILOT_START_FAILED'
}

function Invoke-ProtegeCheck {
    param([System.Diagnostics.ProcessStartInfo]$Info, [int]$TimeoutSeconds = 60)
    $process = $null
    try {
        $process = Start-ProtegeChild $Info
        $stdout = $process.StandardOutput.ReadToEndAsync()
        $stderr = $process.StandardError.ReadToEndAsync()
        if (-not $process.WaitForExit($TimeoutSeconds * 1000)) { throw 'CHECK_TIMEOUT' }
        $out = $stdout.GetAwaiter().GetResult()
        $err = $stderr.GetAwaiter().GetResult()
        if ($process.ExitCode -ne 0) {
            # Never forward provider messages, connection strings or stack traces.
            $match = [regex]::Match($err, 'STARTUP_REJECTED:([A-Z0-9_]+)')
            if ($match.Success) { throw ('Configuracion rechazada: ' + $match.Groups[1].Value) }
            throw 'CHECK_FAILED: revise las instrucciones y repita la comprobacion.'
        }
        return $out
    }
    finally { Stop-ProtegeChild $process }
}

function Assert-ProtegeNonSecretObject {
    param($Value)
    if ($Value -is [PSCustomObject]) {
        foreach ($property in $Value.PSObject.Properties) {
            if ($property.Name -match '(?i)(password|pwd|token|secret|connectionstring|cursorkey)') { throw 'SECRET_FIELD_FORBIDDEN_IN_LOCAL_CONFIG' }
            Assert-ProtegeNonSecretObject $property.Value
        }
    } elseif ($Value -is [Array]) {
        foreach ($item in $Value) { Assert-ProtegeNonSecretObject $item }
    }
}

function Read-ProtegeNonSecretJson {
    param([string]$Path)
    $file = Get-Item -LiteralPath $Path
    if ($file.Length -gt 1MB) { throw 'LOCAL_CONFIG_TOO_LARGE' }
    $text = [IO.File]::ReadAllText($file.FullName)
    # Local configuration never accepts secret fields, even if left empty.
    if ($text -match '(?i)"[^"\r\n]*(password|pwd|token|secret|connectionstring|cursorkey)[^"\r\n]*"\s*:') {
        throw 'SECRET_FIELD_FORBIDDEN_IN_LOCAL_CONFIG'
    }
    $value = $text | ConvertFrom-Json
    Assert-ProtegeNonSecretObject $value
    return $value
}

function Get-ProtegeLocalPath {
    param([string]$Base, [string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path)) { throw 'LOCAL_PATH_REQUIRED' }
    if ([IO.Path]::IsPathRooted($Path)) { return [IO.Path]::GetFullPath($Path) }
    return [IO.Path]::GetFullPath((Join-Path $Base $Path))
}

function Get-ProtegeUtc {
    param([string]$Text)
    $parsed = [DateTimeOffset]::MinValue
    $formats = [string[]]@("yyyy-MM-dd'T'HH:mm:ss'Z'", "yyyy-MM-dd'T'HH:mm:ss.FFFFFFF'Z'")
    $style = [Globalization.DateTimeStyles]::AssumeUniversal -bor [Globalization.DateTimeStyles]::AdjustToUniversal
    if (-not [DateTimeOffset]::TryParseExact($Text, $formats, [Globalization.CultureInfo]::InvariantCulture, $style, [ref]$parsed)) {
        throw 'UTC_DATE_REQUIRED'
    }
    return $parsed
}

function Assert-ProtegeSourcePlan {
    param($Plan, [DateTimeOffset]$Now)
    if ($Plan.status -cne 'AUTHORIZED_EVIDENCE') { throw 'SOURCE_SELECTION_UNVERIFIED: no se autoriza ni renueva automaticamente.' }
    $issued = Get-ProtegeUtc $Plan.verified_at_utc
    $expires = Get-ProtegeUtc $Plan.valid_until_utc
    if ($issued -gt $Now -or $expires -le $issued -or $expires -le $Now) { throw 'SOURCE_PLAN_EXPIRED_OR_UNDATED' }
    return $expires
}

function New-ProtegeSessionKey {
    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes); return [Convert]::ToBase64String($bytes) }
    finally { $rng.Dispose(); [Array]::Clear($bytes, 0, $bytes.Length) }
}

function New-ProtegeConnectionString {
    param($Sql, [PSCredential]$Credential, [string]$SelectedMode)
    if ([string]::IsNullOrWhiteSpace($Sql.Server) -or [string]::IsNullOrWhiteSpace($Sql.Database)) { throw 'SQL_TARGET_NOT_CONFIGURED' }
    $builder = New-Object System.Data.Common.DbConnectionStringBuilder
    try {
        $builder['Data Source'] = [string]$Sql.Server
        $builder['Initial Catalog'] = [string]$Sql.Database
        $builder['User ID'] = $Credential.UserName
        $builder['Password'] = $Credential.GetNetworkCredential().Password
        $builder['Encrypt'] = 'Mandatory'
        $builder['TrustServerCertificate'] = ($SelectedMode -ceq 'PilotException')
        $builder['Persist Security Info'] = $false
        $builder['Application Intent'] = 'ReadOnly'
        $builder['Connect Timeout'] = 15
        $builder['ConnectRetryCount'] = 0
        if (-not [string]::IsNullOrWhiteSpace($Sql.HostNameInCertificate)) { $builder['HostNameInCertificate'] = [string]$Sql.HostNameInCertificate }
        return $builder.get_ConnectionString()
    }
    finally { $builder.Clear() }
}

function Assert-ProtegeSession {
    param([DateTimeOffset]$Expires, [hashtable]$Hashes)
    if ([DateTimeOffset]::UtcNow -ge $Expires) { throw 'SESSION_EXPIRED' }
    foreach ($path in $Hashes.Keys) {
        if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -cne $Hashes[$path]) { throw 'SESSION_DOCUMENT_CHANGED' }
    }
}

function Invoke-ProtegePilot {
    if ([string]::IsNullOrWhiteSpace($Mode)) { throw 'MODE_REQUIRED' }
    $Mode = if ($Mode -ieq 'PilotException') { 'PilotException' } else { 'Normal' }
    if ($ValidateOnly -and $ExtractOnce) { throw 'EXCLUSIVE_ACTION_REQUIRED' }
    if ($env:OS -ne 'Windows_NT') { throw 'PILOT_WINDOWS_REQUIRED' }
    $root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
    $localConfig = Resolve-ProtegeConfigPath $ConfigPath $root
    $base = Split-Path -Parent $localConfig
    $config = Read-ProtegeNonSecretJson $localConfig
    if ([string]::IsNullOrWhiteSpace($config.ClockEvidence) -or $config.ClockEvidence -like 'COMPLETAR*') { throw 'SQL_CLOCK_NOT_CONFIGURED' }
    $planPath = Get-ProtegeLocalPath $base $config.SourcePlanPath
    $plan = Read-ProtegeNonSecretJson $planPath
    $expires = Assert-ProtegeSourcePlan $plan ([DateTimeOffset]::UtcNow)
    $watched = @($localConfig, $planPath)
    $authPath = ''
    if ($Mode -ceq 'PilotException') {
        $authPath = Get-ProtegeLocalPath $base $config.PilotAuthorizationPath
        $auth = Read-ProtegeNonSecretJson $authPath
        if ($auth.status -cne 'AUTHORIZED') { throw 'SQL_PILOT_NOT_AUTHORIZED' }
        $authExpires = Get-ProtegeUtc $auth.valid_until_utc
        if ($authExpires -le [DateTimeOffset]::UtcNow) { throw 'SQL_PILOT_AUTHORIZATION_EXPIRED' }
        if ($authExpires -lt $expires) { $expires = $authExpires }
        $watched += $authPath
    }
    # Full window, field, schema, source and evidence validation runs below in
    # the API preflight; PowerShell never changes PENDING or any validity date.
    $hashes = @{}
    foreach ($path in $watched) { $hashes[$path] = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash }
    $dotnet = (Get-Command dotnet -CommandType Application | Select-Object -First 1).Source
    if (-not $SkipBuild) {
        Write-Host 'Compilando API v0.2.4 con politica por fuentes RC2-P3 y las dependencias bloqueadas...'
        Invoke-ProtegeCheck (New-ProtegeProcessInfo $dotnet @('restore','ApiSql_RC2/Protege.ApiSql.csproj','--locked-mode') $root @{}) -TimeoutSeconds 600 | Out-Null
        Invoke-ProtegeCheck (New-ProtegeProcessInfo $dotnet @('build','ApiSql_RC2/Protege.ApiSql.csproj','--configuration','Release','--no-restore') $root @{}) -TimeoutSeconds 600 | Out-Null
    }
    $apiDll = Join-Path $root 'ApiSql_RC2\bin\Release\net10.0\Protege.ApiSql.dll'
    if (-not (Test-Path -LiteralPath $apiDll -PathType Leaf)) { throw 'BUILD_REQUIRED' }
    $batch = $null; $batchReady = $false
    $credential = $null; $apiProcess = $null; $bridgeProcess = $null; $job = $null; $session = @{}; $sessionFailure = $null
    try {
        $credential = Read-ProtegeConsoleCredential $config.Sql.UserId
        if ($null -eq $credential) { throw 'CREDENTIAL_ENTRY_CANCELLED' }
        $session = @{
            'DOTNET_ENVIRONMENT' = $(if ($Mode -ceq 'PilotException') { 'Development' } else { 'Production' })
            'ASPNETCORE_ENVIRONMENT' = $(if ($Mode -ceq 'PilotException') { 'Development' } else { 'Production' })
            'Storage__Mode' = 'Sql'; 'Extraction__Source' = 'PROTEGE_SQL'
            'Extraction__TimeField' = 'rec_tfechahora'; 'Extraction__SourcePlanPath' = $planPath
            'SqlClock__NormalizationOffsetMinutes' = '-360'; 'SqlClock__Evidence' = [string]$config.ClockEvidence
            'SqlTls__Mode' = $Mode; 'SqlTls__Pilot__Enabled' = $(if ($Mode -ceq 'PilotException') { 'true' } else { 'false' })
            'SqlTls__Pilot__AuthorizationPath' = $authPath
            'Api__Token' = (New-ProtegeSessionKey); 'Api__CursorKey' = (New-ProtegeSessionKey)
            'ConnectionStrings__SqlServer' = (New-ProtegeConnectionString $config.Sql $credential $Mode)
            'Session__FromSql' = [string]$config.FromSql; 'Session__UntilSql' = [string]$config.UntilSql
        }
        $credential.Password.Dispose(); $credential = $null
        $preflight = Invoke-ProtegeCheck (New-ProtegeProcessInfo $dotnet @($apiDll,'--protege-preflight') (Join-Path $root 'ApiSql_RC2') $session)
        $validated = $preflight | ConvertFrom-Json
        if ($validated.status -cne 'configuration_valid' -or $validated.version -cne '0.2.4' -or $validated.revision -cne 'RC2-P3') { throw 'PREFLIGHT_FAILED' }
        if ($ValidateOnly) { Write-Host 'Configuracion y vigencias validas. SQL real no comprobado.'; return }
        $job = New-ProtegeWindowsJob
        # Refuse to attach to an existing API or silently launch another version.
        $probe = New-Object System.Net.Sockets.TcpListener([Net.IPAddress]::Loopback, 18782)
        try { $probe.Start() } catch { throw 'PORT_18782_BUSY: cierre la API anterior antes de iniciar.' } finally { $probe.Stop() }
        $apiProcess = Start-ProtegeJobChild $job (New-ProtegeProcessInfo $dotnet @($apiDll) (Join-Path $root 'ApiSql_RC2') $session) API
        $session.Remove('ConnectionStrings__SqlServer')
        $healthy = $false
        for ($attempt = 0; $attempt -lt 50; $attempt++) {
            if ($apiProcess.HasExited) { throw 'API_START_FAILED' }
            try {
                $health = Invoke-RestMethod -Uri 'http://127.0.0.1:18782/health' -TimeoutSec 2
                if ($health.status -ceq 'running' -and $health.version -ceq '0.2.4' -and $health.revision -ceq 'RC2-P3' -and $health.service -ceq 'PROTEGE_API_SQL') { $healthy = $true; break }
            } catch { }
            Start-Sleep -Milliseconds 200
        }
        if (-not $healthy) { throw 'HEALTH_CHECK_FAILED' }
        Write-Host ('API v0.2.4 con politica por fuentes RC2-P3 disponible en http://127.0.0.1:18782. Modo: ' + $Mode)
        Write-Host ('Cierre automatico a mas tardar: ' + $expires.ToLocalTime().ToString('yyyy-MM-dd HH:mm:ss zzz'))
        Write-Host '/health confirma el proceso; no confirma SQL ni una extraccion. No cierre esta ventana dejando el proceso huerfano.'
        if ($ExtractOnce) {
            try { $python = (Get-Command python -CommandType Application | Select-Object -First 1).Source }
            catch { throw 'PYTHON_NOT_FOUND' }
            try { $batch = New-ProtegeBatchDirectory (Get-ProtegeLocalPath $base $config.OutputDirectory) }
            catch { throw 'OUTPUT_DIRECTORY_FAILED' }
            $bridgeArgs = New-ProtegeBridgeArguments $root $config $batch.Stage $PageSize $MaxPages $MaxRows
            $bridgeProcess = Start-ProtegeJobChild $job (New-ProtegeProcessInfo $python $bridgeArgs $root @{'PROTEGE_API_TOKEN'=$session['Api__Token']}) BRIDGE
        }
        $session.Clear()
        if (-not $ExtractOnce) { Write-Host 'Pulse Q para cerrar la sesion. Para leer el lote con el puente, inicie con -ExtractOnce.' }
        $lastReview = [DateTimeOffset]::MinValue
        while (-not $apiProcess.HasExited) {
            if ([DateTimeOffset]::UtcNow -ge $expires) { throw 'SESSION_EXPIRED: sesion detenida; requiere nueva revision documentada.' }
            if (([DateTimeOffset]::UtcNow - $lastReview).TotalSeconds -ge 2) {
                Assert-ProtegeSession $expires $hashes
                $lastReview = [DateTimeOffset]::UtcNow
            }
            if ($ExtractOnce -and $bridgeProcess.HasExited) {
                $bridgeExit = $bridgeProcess.ExitCode
                if ($bridgeExit -ne 0) { throw ('BRIDGE_RESULT:' + $bridgeExit.ToString([Globalization.CultureInfo]::InvariantCulture)) }
                Assert-ProtegeNewBatch $batch.Stage
                $batchReady = $true
                break
            }
            if (-not $ExtractOnce -and [Console]::KeyAvailable -and [Console]::ReadKey($true).Key -eq 'Q') { break }
            Start-Sleep -Milliseconds 250
        }
        if ($apiProcess.HasExited) { throw 'API_STOPPED_UNEXPECTEDLY' }
    }
    catch { $sessionFailure = $_.Exception; throw }
    finally {
        # Close the independent kernel owner first, even when an assignment,
        # wait or later cleanup failed. Never hide the original Win32 error.
        $cleanupErrors = @(Close-ProtegeJobChildren $job $bridgeProcess $apiProcess)
        $session.Clear()
        if ($null -ne $credential) { $credential.Password.Dispose() }
        try {
            if ($cleanupErrors.Count -gt 0) {
                foreach ($detail in $cleanupErrors) { [Console]::Error.WriteLine($detail) }
                if ($null -eq $sessionFailure) { throw 'JOB_CLEANUP_FAILED' }
            } elseif ($batchReady -and $null -eq $sessionFailure) {
                Assert-ProtegeSession $expires $hashes
                $published = $batch.Final
                try { [IO.Directory]::Move($batch.Stage, $published) } catch { throw 'OUTPUT_PUBLISH_FAILED' }
                $batch = $null
                Write-Host ('Lote verificado con entrada A, salida B y recibo: ' + $published)
            }
        } finally {
            if ($null -ne $batch) {
                try { [IO.Directory]::Delete($batch.Stage, $true) }
                catch {
                    [Console]::Error.WriteLine('OUTPUT_CLEANUP_FAILED')
                }
            }
        }
        if ($cleanupErrors.Count -eq 0) { Write-Host 'Sesion cerrada.' }
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    try { Invoke-ProtegePilot }
    catch {
        $resultCode = Get-ProtegeSafeError $_.Exception
        [Console]::Error.WriteLine(('RESULTADO=' + $resultCode))
        if ($resultCode -ceq 'BRIDGE_OUTPUT_LIMIT') {
            [Console]::Error.WriteLine('Reduzca la ventana SQL. PageSize solo cambia la paginacion, no el tamano final del lote.')
        }
        exit 2
    }
}
