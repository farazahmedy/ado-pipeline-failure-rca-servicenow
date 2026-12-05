output "resource_group_name" {
  description = "Resource group hosting the webhook automation stack."
  value       = azurerm_resource_group.this.name
}

output "webhook_fqdn" {
  description = "Public HTTPS FQDN for Azure DevOps Service Hook registration."
  value       = "https://${azurerm_container_app.webhook.ingress[0].fqdn}/webhooks/ado-pipeline"
}

output "key_vault_uri" {
  description = "Key Vault URI for ADO_PAT, SNOW_PASSWORD, and WEBHOOK_SHARED_SECRET."
  value       = azurerm_key_vault.this.vault_uri
}
