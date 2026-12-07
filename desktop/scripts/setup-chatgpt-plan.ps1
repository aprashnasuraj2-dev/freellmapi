# Install the official, separately licensed DevKit for this user's local app.
# Run from PowerShell as your normal Windows user, not as Administrator.
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$revision = '0a36fefeb913055c8c7a1a29b63d82b96b2e841a'
$homeDir = Join-Path $env:APPDATA 'freellm-suraj'
$target = Join-Path $homeDir 'siwc-devkit'
$entry = Join-Path $target 'packages/local/dist/index.js'
if (-not (Get-Command git -ErrorAction SilentlyContinue)) { throw 'Install Git for Windows first.' }
if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Install Node.js 22 LTS first.' }
$major = & node -p 'Number(process.versions.node.split(".")[0])'
if ($LASTEXITCODE -ne 0 -or [int]$major -lt 22) { throw 'Node.js 22 or later is required.' }
if (-not (Get-Command npm.cmd -ErrorAction SilentlyContinue)) { throw 'npm.cmd is required.' }
Write-Host 'Official OpenAI Sign in with ChatGPT DevKit is separately licensed for noncommercial use.'
Write-Host 'Review https://github.com/openai/sign-in-with-chatgpt-devkit and https://openai.com/policies/sign-in-with-chatgpt-terms/'
Write-Host 'This setup installs source dependencies, not credentials. It does not sign in or submit inference.'
if ((Read-Host 'Type INSTALL to proceed') -cne 'INSTALL') { return }
function Invoke-Checked([string]$Command, [string[]]$Arguments) {
  & $Command @Arguments
  if ($LASTEXITCODE -ne 0) { throw "$Command failed with exit code $LASTEXITCODE." }
}
New-Item -ItemType Directory -Force -Path $homeDir | Out-Null
if (Test-Path -LiteralPath $target) {
  throw "Existing DevKit directory found at $target. Review it manually; this script will not overwrite or execute an existing checkout."
}
# A new checkout is required so a preexisting modified local repository cannot
# silently run its own install scripts. Pin the exact reviewed public revision.
Invoke-Checked git @('clone','--no-checkout','https://github.com/openai/sign-in-with-chatgpt-devkit.git',$target)
Push-Location -LiteralPath $target
try {
  Invoke-Checked git @('checkout','--detach',$revision)
  $actual = & git rev-parse HEAD
  if ($LASTEXITCODE -ne 0 -or $actual -cne $revision) { throw 'Unexpected SDK revision.' }
  Invoke-Checked 'npm.cmd' @('ci')
  Invoke-Checked 'npm.cmd' @('run','build','-w','@siwc/local')
  if (-not (Test-Path -LiteralPath $entry -PathType Leaf)) { throw 'Official SDK entry not built.' }
} finally { Pop-Location }
Write-Host 'SDK setup complete. Restart freellm-suraj and open Playground > ChatGPT plan > Continue with ChatGPT.'
Write-Host 'Use a supported ChatGPT account and grant permission in the official browser flow.'
