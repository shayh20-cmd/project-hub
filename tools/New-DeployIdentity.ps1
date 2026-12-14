<#
.SYNOPSIS
Once: lets the deploy workflow deploy to the hub's web app, with no password.

.DESCRIPTION
Creates (or finds) the app registration "project-hub-publish", trusts GitHub's sign-in for this
repository's master branch on it (a federated credential: pull requests and forks get nothing),
and lets it deploy to the one web app (Website Contributor on kkarc-hub, nothing else). Then
writes its three ids into .github/workflows/deploy-azure.yml; commit that file and the next merge
deploys itself. Re-runnable: what exists is reused.

Needs PowerShell 7 and the Azure CLI signed in (az login) as someone who may register
applications and assign roles on the web app.

.EXAMPLE
.\tools\New-DeployIdentity.ps1
#>
[CmdletBinding()]
param(
    [string]$Name = "kkarc-hub",
    [string]$ResourceGroup = "project-hub",
    [string]$Repository = "shayh20-cmd/project-hub"
)

$ErrorActionPreference = "Stop"
# Not named Az: PowerShell names ignore case, so a function Az would call itself instead of az.
function Invoke-Az { $out = az @args; if ($LASTEXITCODE -ne 0) { throw "az $($args -join ' ') failed." }; $out }

$account = Invoke-Az account show | ConvertFrom-Json
$webApp = Invoke-Az webapp show --name $Name --resource-group $ResourceGroup --query id -o tsv

$appId = Invoke-Az ad app list --display-name project-hub-publish --query "[0].appId" -o tsv
if (-not $appId) { $appId = Invoke-Az ad app create --display-name project-hub-publish --query appId -o tsv }
# Under Continue: a "not found" on stderr would otherwise stop the script under Stop.
$principal = & { $ErrorActionPreference = "Continue"; az ad sp show --id $appId --query id -o tsv 2>$null }
if (-not $principal) { $principal = Invoke-Az ad sp create --id $appId --query id -o tsv }

# GitHub names the repository either by name alone or, as it did for this one on 2026-12-14
# (AADSTS700213 until the second was trusted), with its owner's and its own ids: both are trusted.
$github = Invoke-RestMethod "https://api.github.com/repos/$Repository"
$subjects = [ordered]@{
    "master"     = "repo:${Repository}:ref:refs/heads/master"
    "master-ids" = "repo:$($github.owner.login)@$($github.owner.id)/$($github.name)@$($github.id):ref:refs/heads/master"
}
foreach ($credential in $subjects.GetEnumerator()) {
    if (Invoke-Az ad app federated-credential list --id $appId --query "[?subject=='$($credential.Value)'].name" -o tsv) { continue }
    $file = New-TemporaryFile
    @{ name = $credential.Key; issuer = "https://token.actions.githubusercontent.com"; subject = $credential.Value
       audiences = @("api://AzureADTokenExchange") } | ConvertTo-Json | Set-Content $file
    try { Invoke-Az ad app federated-credential create --id $appId --parameters "@$file" --output none }
    finally { Remove-Item $file }
}

if (-not (Invoke-Az role assignment list --assignee $principal --scope $webApp --role "Website Contributor" --query "[0].id" -o tsv)) {
    # By object id: a principal made a moment ago may not be found by name yet.
    Invoke-Az role assignment create --assignee-object-id $principal --assignee-principal-type ServicePrincipal `
        --role "Website Contributor" --scope $webApp --output none
}

$workflow = Join-Path (Split-Path $PSScriptRoot -Parent) ".github/workflows/deploy-azure.yml"
$text = [System.IO.File]::ReadAllText($workflow)
$text = $text -replace 'AZURE_CLIENT_ID: ".*"', "AZURE_CLIENT_ID: `"$appId`"" `
              -replace 'AZURE_TENANT_ID: ".*"', "AZURE_TENANT_ID: `"$($account.tenantId)`"" `
              -replace 'AZURE_SUBSCRIPTION_ID: ".*"', "AZURE_SUBSCRIPTION_ID: `"$($account.id)`""
[System.IO.File]::WriteAllText($workflow, $text)

Write-Host ""
Write-Host "Done. The ids are in .github/workflows/deploy-azure.yml:" -ForegroundColor Green
Write-Host "  AZURE_CLIENT_ID: `"$appId`""
Write-Host "  AZURE_TENANT_ID: `"$($account.tenantId)`""
Write-Host "  AZURE_SUBSCRIPTION_ID: `"$($account.id)`""
Write-Host "Commit that file to master; from then on every merge deploys itself."
