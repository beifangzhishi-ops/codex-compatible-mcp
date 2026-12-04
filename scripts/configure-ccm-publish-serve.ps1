[CmdletBinding()]
param([switch]$Apply)
$ErrorActionPreference = 'Stop'
$ts = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
if (-not (Test-Path -LiteralPath $ts)) { $ts = (Get-Command tailscale.exe -CommandType Application -ErrorAction Stop).Source }
$configPath = Join-Path (Split-Path -Parent $PSScriptRoot) 'ccm.config.json'
$config = Get-Content -LiteralPath $configPath -Raw -Encoding UTF8 | ConvertFrom-Json
$origin = [Uri]$config.controller.env.CCM_PUBLISH_ORIGIN
if ($origin.Scheme -ne 'https' -or $origin.Port -ne 4194 -or $origin.AbsolutePath -ne '/' -or $origin.Query -or $origin.Fragment) { throw 'CCM_PUBLISH_ORIGIN must be the private HTTPS origin on port 4194.' }
Write-Output 'Tailnet Serve: HTTPS 4194 -> http://127.0.0.1:18212; public Funnel: exact icon only, no file paths.'
if (-not $Apply) { Write-Output 'Preview only. Re-run with -Apply.'; exit 0 }
function Invoke-Tailscale([string[]]$Arguments) {
  & $ts @Arguments
  if ($LASTEXITCODE -ne 0) { throw ('Tailscale command failed: ' + ($Arguments -join ' ')) }
}
$status = (& $ts serve status --json | Out-String | ConvertFrom-Json)
if ($LASTEXITCODE -ne 0) { throw 'Cannot read Tailscale Serve configuration.' }
$privateHost = $origin.Authority
$existing = $status.Web.PSObject.Properties[$privateHost]
if ($existing) {
  $handlers = @($existing.Value.Handlers.PSObject.Properties)
  if ($handlers.Count -ne 1 -or $handlers[0].Name -ne '/' -or $handlers[0].Value.Proxy -ne 'http://127.0.0.1:18212') { throw 'Port 4194 is already used by another Serve configuration.' }
} elseif ($status.TCP -and $status.TCP.PSObject.Properties['4194']) {
  throw 'Port 4194 is already used by another TCP configuration.'
}
$funnelFlag = if ($status.AllowFunnel) { $status.AllowFunnel.PSObject.Properties[$privateHost] }
if ($funnelFlag -and $funnelFlag.Value) { throw 'Port 4194 is already public; refusing to use it.' }
Invoke-Tailscale @('serve','--bg','--https=4194','http://127.0.0.1:18212')
$publicHost = $origin.Host + ':443'
$public = $status.Web.PSObject.Properties[$publicHost]
if (-not $public) { exit 0 }
$publicHandlers = $public.Value.Handlers.PSObject.Properties
if ($publicHandlers['/ccm/preview']) {
  Invoke-Tailscale @('funnel','--bg','--https=443','--set-path=/ccm/preview/icon.png','http://127.0.0.1:18208/ccm/preview/icon.png')
  Invoke-Tailscale @('funnel','--https=443','--set-path=/ccm/preview','off')
}
if ($publicHandlers['/ccm/download']) { Invoke-Tailscale @('funnel','--https=443','--set-path=/ccm/download','off') }
