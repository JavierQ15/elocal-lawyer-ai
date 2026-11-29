# Initialize Ollama with models used by this repo.
# Models are resolved from .env (or current process env), with sane defaults.

Set-StrictMode -Version Latest

function Read-DotEnvFile {
    param (
        [Parameter(Mandatory = $true)]
        [string]$Path
    )

    $values = @{}
    if (-not (Test-Path $Path)) {
        return $values
    }

    foreach ($line in Get-Content $Path) {
        $trimmed = $line.Trim()
        if ($trimmed.Length -eq 0 -or $trimmed.StartsWith("#")) {
            continue
        }

        $eqIndex = $trimmed.IndexOf("=")
        if ($eqIndex -le 0) {
            continue
        }

        $key = $trimmed.Substring(0, $eqIndex).Trim()
        $value = $trimmed.Substring($eqIndex + 1).Trim()

        if (
            ($value.StartsWith('"') -and $value.EndsWith('"')) -or
            ($value.StartsWith("'") -and $value.EndsWith("'"))
        ) {
            $value = $value.Substring(1, $value.Length - 2)
        }

        $values[$key] = $value
    }

    return $values
}

function Get-ConfigValue {
    param (
        [Parameter(Mandatory = $true)]
        [hashtable]$Map,
        [Parameter(Mandatory = $true)]
        [string]$Name,
        [Parameter(Mandatory = $true)]
        [string]$DefaultValue
    )

    if ($Map.ContainsKey($Name)) {
        $value = [string]$Map[$Name]
        if (-not [string]::IsNullOrWhiteSpace($value)) {
            return $value.Trim()
        }
    }

    $processValue = [Environment]::GetEnvironmentVariable($Name)
    if (-not [string]::IsNullOrWhiteSpace($processValue)) {
        return $processValue.Trim()
    }

    return $DefaultValue
}

function Add-UniqueModel {
    param (
        [Parameter()]
        [System.Collections.Generic.List[string]]$Models,
        [Parameter()]
        [System.Collections.Generic.HashSet[string]]$Seen,
        [Parameter(Mandatory = $true)]
        [string]$Model
    )

    if ($null -eq $Models -or $null -eq $Seen) {
        throw "Add-UniqueModel requires non-null Models and Seen collections."
    }

    $normalized = $Model.Trim()
    if ($normalized.Length -eq 0) {
        return
    }

    if ($Seen.Add($normalized)) {
        [void]$Models.Add($normalized)
    }
}

$repoRoot = Resolve-Path (Join-Path $PSScriptRoot "..")
$envPath = Join-Path $repoRoot ".env"
$envMap = Read-DotEnvFile -Path $envPath

if ($envMap.Count -gt 0) {
    Write-Host "Loaded model config from $envPath" -ForegroundColor Gray
} else {
    Write-Host "No .env found at $envPath, using defaults/env vars." -ForegroundColor Gray
}

$embeddingModel = Get-ConfigValue -Map $envMap -Name "EMBEDDINGS_MODEL" -DefaultValue "qwen3-embedding:8b"
$ragModel = Get-ConfigValue -Map $envMap -Name "RAG_LLM_MODEL" -DefaultValue "qwen2.5:7b-instruct"
$metadataModel = Get-ConfigValue -Map $envMap -Name "OLLAMA_MODEL" -DefaultValue "gemma2:9b-instruct-q4_K_M"

$modelsToPull = New-Object System.Collections.Generic.List[string]
$seenModels = New-Object System.Collections.Generic.HashSet[string] ([System.StringComparer]::OrdinalIgnoreCase)

Add-UniqueModel -Models $modelsToPull -Seen $seenModels -Model $embeddingModel
Add-UniqueModel -Models $modelsToPull -Seen $seenModels -Model $ragModel
Add-UniqueModel -Models $modelsToPull -Seen $seenModels -Model $metadataModel

Write-Host "Models to pull: $($modelsToPull -join ', ')" -ForegroundColor Gray
Write-Host "Waiting for Ollama to be ready..." -ForegroundColor Yellow

$maxAttempts = 30
$attempt = 0

while ($attempt -lt $maxAttempts) {
    $null = docker compose exec ollama ollama list 2>&1
    if ($LASTEXITCODE -eq 0) {
        Write-Host "Ollama is ready." -ForegroundColor Green
        break
    }

    Write-Host "Ollama is not ready yet ($attempt/$maxAttempts)..." -ForegroundColor Gray
    Start-Sleep -Seconds 2
    $attempt++
}

if ($attempt -eq $maxAttempts) {
    Write-Host "Error: Ollama did not respond after $maxAttempts attempts." -ForegroundColor Red
    exit 1
}

foreach ($model in $modelsToPull) {
    Write-Host "Pulling model $model..." -ForegroundColor Yellow
    docker compose exec ollama ollama pull $model
    if ($LASTEXITCODE -ne 0) {
        Write-Host "Error pulling model $model." -ForegroundColor Red
        exit 1
    }
}

Write-Host "Models installed. Available models:" -ForegroundColor Green
docker compose exec ollama ollama list
