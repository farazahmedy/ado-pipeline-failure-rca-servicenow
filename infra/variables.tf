variable "location" {
  description = "Azure region for webhook automation resources."
  type        = string
  default     = "eastus"
}

variable "environment" {
  description = "Deployment environment (dev, staging, prod)."
  type        = string
  default     = "prod"

  validation {
    condition     = contains(["dev", "staging", "prod"], var.environment)
    error_message = "Environment must be dev, staging, or prod."
  }
}

variable "app_name" {
  description = "Base workload name."
  type        = string
  default     = "ado-rca-webhook"
}

variable "container_image" {
  description = "Container image for the ADO RCA + ServiceNow webhook service."
  type        = string
  default     = "mcr.microsoft.com/azuredocs/containerapps-helloworld:latest"
}

variable "tags" {
  description = "Common resource tags."
  type        = map(string)
  default = {
    ManagedBy = "Terraform"
    Workload  = "ado-pipeline-failure-rca-servicenow"
  }
}
