<#
.SYNOPSIS
    Registers an Azure DevOps Service Hook subscription for failed build.complete events.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Organization,
    [Parameter(Mandatory = $true)][string]$ProjectId,
    [Parameter(Mandatory = $true)][string]$AdoPat,
    [Parameter(Mandatory = $true)][string]$WebhookUrl,
    [Parameter(Mandatory = $true)][string]$WebhookSecret
)

$base64Auth = [Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes(":$AdoPat"))
$headers = @{
    Authorization  = "Basic $base64Auth"
    "Content-Type" = "application/json"
}

$subscription = @{
    publisherId      = "tfs"
    eventType        = "build.complete"
    resourceVersion  = "1.0"
    consumerId       = "webHooks"
    consumerActionId = "httpRequest"
    publisherInputs  = @{
        projectId   = $ProjectId
        buildStatus = "Failed"
    }
    consumerInputs   = @{
        url         = $WebhookUrl
        httpHeaders = "x-ado-webhook-secret:$WebhookSecret"
    }
} | ConvertTo-Json -Depth 5

$uri = "https://dev.azure.com/$Organization/_apis/hooks/subscriptions?api-version=7.1"
$response = Invoke-RestMethod -Uri $uri -Method Post -Headers $headers -Body $subscription
Write-Host "Service Hook registered successfully! Subscription ID: $($response.id)" -ForegroundColor Green
