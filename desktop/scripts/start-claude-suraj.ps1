# Starts an existing, unmodified Claude Code client with a separate profile.
# This does NOT use or proxy Claude or ChatGPT subscription credentials.
[CmdletBinding()]
param(
  [ValidateRange(1,65535)][int]$Port = 31416,
  [ValidateNotNullOrEmpty()][string]$Model = 'auto'
)
$ErrorActionPreference = 'Stop'
if ($Port -eq 31415) { throw 'Use the experimental gateway port, not the stable installation.' }
$claude = Get-Command claude -ErrorAction Stop
$base = "http://127.0.0.1:$Port"
$secureKey = Read-Host 'Enter the experimental gateway API key (not a Claude or ChatGPT token)' -AsSecureString
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureKey)
try { $key = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) }
finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
if ([string]::IsNullOrWhiteSpace($key)) { throw 'Missing gateway key.' }
# Verify the gateway identity before giving its credential to the client.
# No inference is performed by this probe.
$probe = Invoke-WebRequest -UseBasicParsing -Uri "$base/v1/models" -Headers @{ Authorization = "Bearer $key" } -TimeoutSec 10 -MaximumRedirection 0
if ($probe.StatusCode -ne 200 -or $probe.Headers['X-FreeLLM-Routing-Policy'] -ne 'free-only') { throw 'Expected a running restricted experimental gateway. Check port and policy.' }
$profile = Join-Path $env:APPDATA 'freellm-suraj/claude-code'
New-Item -ItemType Directory -Force -Path $profile | Out-Null
# Preserve caller environment. All changes are scoped to this invocation.
$settings = @{
  CLAUDE_CONFIG_DIR = $profile
  ANTHROPIC_BASE_URL = $base
  ANTHROPIC_AUTH_TOKEN = $key
  ANTHROPIC_API_KEY = $null
  ANTHROPIC_MODEL = $Model
  API_TIMEOUT_MS = '900000'
  CLAUDE_CODE_USE_BEDROCK = $null
  CLAUDE_CODE_USE_VERTEX = $null
  CLAUDE_CODE_USE_FOUNDRY = $null
}
$old = @{}
foreach ($name in $settings.Keys) { $old[$name] = [Environment]::GetEnvironmentVariable($name,'Process') }
try {
  foreach ($name in $settings.Keys) { [Environment]::SetEnvironmentVariable($name,$settings[$name],'Process') }
  Write-Host "Starting Claude Code with isolated settings, model $Model and gateway $base."
  Write-Host 'Client tool permissions remain enabled. Do not approve operations you do not intend.'
  & $claude.Source
} finally {
  foreach ($name in $old.Keys) { [Environment]::SetEnvironmentVariable($name,$old[$name],'Process') }
  $key = $null
  $settings.Clear()
}
