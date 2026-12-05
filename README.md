# 🚨 Azure DevOps Pipeline Failure Notifications with Automated RCA & ServiceNow Ticketing

[![Azure DevOps](https://img.shields.io/badge/Azure_Pipelines-0078D4?style=for-the-badge&logo=azure-devops&logoColor=white)](https://azure.microsoft.com/en-us/products/devops/pipelines/)
[![ServiceNow](https://img.shields.io/badge/ServiceNow-81B5A1?style=for-the-badge&logo=servicenow&logoColor=white)](https://www.servicenow.com/)
[![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Terraform](https://img.shields.io/badge/Terraform-7B42BC?style=for-the-badge&logo=terraform&logoColor=white)](https://www.terraform.io/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=for-the-badge)](LICENSE)

Enterprise-grade **event-driven CI/CD incident automation** that listens to Azure DevOps pipeline failures, extracts failing stage/task logs, performs **deterministic + optional AI Root Cause Analysis (RCA)** with secret redaction, deduplicates and creates **ServiceNow Incidents**, and dispatches rich **Microsoft Teams / Slack** failure alerts.

---

## 📚 Architecture & Knowledge Documentation

| Document | Purpose |
| :--- | :--- |
| **[docs/HLD.md](./docs/HLD.md)** | High-Level Design — System context, Mermaid architecture, component boundaries, security, HA/DR |
| **[docs/LLD.md](./docs/LLD.md)** | Low-Level Design — Sequence diagrams, REST API contracts, RCA regex engine, ServiceNow payload schemas, retry logic |
| **[docs/THEORY.md](./docs/THEORY.md)** | Deep-Dive Theory & Knowledge Base — Event-driven webhooks vs polling, idempotency keys, secret redaction, ITSM severity matrix, interview Q&A |

---

## 🏗️ System Architecture Overview

```mermaid
flowchart LR
    ADO["Azure DevOps Pipeline<br/>(build.complete / run-state-changed)"] -->|Service Hook HTTPS + Shared Secret| GW["Webhook Receiver<br/>(src/server.mjs / Azure Container App)"]
    GW -->|1. Verify & Deduplicate| IDEM["Idempotency Store<br/>(projectId:buildId:attempt)"]
    GW -->|2. Fetch Timeline & Failing Log| ADOAPI["ADO Build REST API<br/>(timeline + logs/{id})"]
    ADOAPI --> RED["Secret & PII Redactor<br/>(src/redactor.mjs)"]
    RED --> RCA["RCA Engine<br/>(Rule Classifier + Optional Azure OpenAI)"]
    RCA -->|3. Upsert Incident via correlation_id| SNOW["ServiceNow Table API<br/>(/api/now/table/incident)"]
    RCA -->|4. Adaptive Card / Block Kit| CHAT["MS Teams / Slack Webhook"]
```

---

## 📁 Repository Structure

```text
ado-pipeline-failure-rca-servicenow/
├── docs/
│   ├── HLD.md                                   # High-Level Architecture & Trade-offs
│   ├── LLD.md                                   # Low-Level Design, APIs & Schemas
│   └── THEORY.md                                # Conceptual Theory & Interview Guide
├── src/
│   ├── config.mjs                               # Environment & SLA severity config loader
│   ├── redactor.mjs                             # Masks PATs, SAS tokens, JWTs, passwords before logging/LLM
│   ├── adoClient.mjs                            # Azure DevOps Timeline & Log fetcher
│   ├── rcaEngine.mjs                            # Pattern-based RCA classifier + optional Azure OpenAI enricher
│   ├── servicenowClient.mjs                     # Idempotent ServiceNow Incident upsert client
│   ├── notifier.mjs                             # Microsoft Teams & Slack notification formatter
│   └── server.mjs                               # Production HTTP webhook server (/healthz, /webhooks/ado-pipeline)
├── pipelines/
│   ├── azure-pipelines-failure-hook-sample.yml  # Example CI pipeline + post-failure diagnostics
│   └── terraform-deploy.yml                     # Multi-stage Terraform Validate/Plan/Apply pipeline
├── infra/
│   ├── versions.tf                              # Terraform & azurerm ~> 4.0 provider config
│   ├── variables.tf                             # Input variables & validation
│   ├── main.tf                                  # Container App + Key Vault + RBAC + Log Analytics
│   ├── outputs.tf                               # Webhook FQDN & Key Vault URI outputs
│   └── terraform.tfvars.example                 # Example environment tfvars
├── scripts/
│   └── register-ado-service-hook.ps1            # PowerShell script to register ADO Service Hook subscription
├── tests/
│   └── rca-servicenow.test.mjs                  # Automated unit & webhook integration tests (node --test)
├── .env.example
├── .gitignore
└── package.json
```

---

## 🚀 How It Works (Step-by-Step Setup)

### 1. Prerequisites
- **Node.js 22+** (uses native `fetch`, `http`, `crypto`, and `node --test` — zero external runtime dependencies)
- **Azure DevOps Organization** with permission to create **Service Hooks** (`Project Collection Administrators` or `Edit subscriptions`)
- **Azure DevOps PAT** (or Workload Identity / Service Principal token) with `Build (Read)` scope
- **ServiceNow Integration Account** (`itil` / `web_service_admin` role for `incident` table)
- **Teams Incoming Webhook** or **Slack Webhook URL**

### 2. Local Quickstart & Verification
```bash
# Clone the repository
git clone https://github.com/farazahmedy/ado-pipeline-failure-rca-servicenow.git
cd ado-pipeline-failure-rca-servicenow

# Copy environment template
cp .env.example .env

# Run automated unit & integration tests
npm test

# Start the webhook server locally
npm start
```

### 3. Deploy to Azure (Terraform IaC)
```bash
cd infra
cp terraform.tfvars.example terraform.tfvars
terraform init
terraform plan -out=tfplan
terraform apply tfplan
```

### 4. Register the Azure DevOps Service Hook
```powershell
.\scripts\register-ado-service-hook.ps1 `
  -Organization "my-ado-org" `
  -Project "Enterprise-Platform" `
  -AdoPat $env:ADO_PAT `
  -WebhookUrl "https://ado-rca-webhook.azurecontainerapps.io/webhooks/ado-pipeline" `
  -WebhookSecret $env:WEBHOOK_SHARED_SECRET
```

---

## ⚙️ Environment Variables

| Variable | Required | Description |
| :--- | :---: | :--- |
| `PORT` | No | HTTP listen port (default `8080`) |
| `WEBHOOK_SHARED_SECRET` | Yes | Shared secret checked against `x-ado-webhook-secret` header |
| `ADO_ORG_URL` | Yes | Base URL e.g. `https://dev.azure.com/myorg` |
| `ADO_PAT` | Yes | Azure DevOps token (`Build: Read`) |
| `SNOW_INSTANCE_URL` | Yes | ServiceNow URL e.g. `https://company.service-now.com` |
| `SNOW_USERNAME` / `SNOW_PASSWORD` | Yes | ServiceNow integration credentials (or Bearer token) |
| `SNOW_ASSIGNMENT_GROUP` | No | Default assignment group (default `DevOps Platform SRE`) |
| `TEAMS_WEBHOOK_URL` | No | Microsoft Teams Incoming Webhook URL |
| `AZURE_OPENAI_ENDPOINT` / `AZURE_OPENAI_KEY` | No | Optional LLM fallback when deterministic rules return `UNKNOWN` |

---

## 📊 Automated Severity Mapping

| Branch / Environment | RCA Category | ServiceNow Impact | ServiceNow Urgency | Priority |
| :--- | :--- | :---: | :---: | :---: |
| `refs/heads/main`, `release/*` | Infra / Auth / Prod Deploy | `1 - High` | `1 - High` | **P1** |
| `refs/heads/main`, `release/*` | Build / Test / Dependency | `2 - Medium` | `2 - High` | **P2** |
| `refs/heads/develop`, `staging` | Any | `2 - Medium` | `2 - Medium` | **P3** |
| Feature / PR branches | Any | `3 - Low` | `3 - Low` | **P4** |
