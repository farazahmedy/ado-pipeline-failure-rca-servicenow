# High-Level Design (HLD): Pipeline Failure Notifications with Automated RCA & ServiceNow Ticketing

## 1. Executive Summary
In large enterprises running hundreds of daily Azure DevOps CI/CD builds and releases, pipeline failures on `main` or `release/*` branches frequently trigger alert fatigue: engineers receive generic "Build Failed" emails with no actionable root cause, while SRE/ITSM teams lack structured incident tracking in ServiceNow.

This system introduces an **event-driven, idempotent Pipeline Incident Orchestrator** that:
1. Listens to Azure DevOps Service Hook failure events in real time.
2. Pulls only the failing task's timeline node and raw log tail (avoiding megabytes of noisy passing logs).
3. Scrubs credentials, SAS URLs, and JWTs before analysis.
4. Produces deterministic **Root Cause Analysis (RCA)** (with optional Azure OpenAI enrichment for unknown errors).
5. Upserts a deduplicated **ServiceNow Incident** and sends a rich **Microsoft Teams / Slack** notification.

---

## 2. System Context & Architecture

```mermaid
flowchart TB
    subgraph ADO["Azure DevOps Cloud"]
        P["CI/CD YAML Pipelines"]
        SH["Service Hook Subscription<br/>(build.complete / result=failed)"]
        API["Build Timeline & Logs API"]
        P --> SH
    end

    subgraph AZ["Azure Automation Boundary (VNet + Container Apps)"]
        ING["Webhook Ingress<br/>(TLS 1.3 + Secret Validation)"]
        IDEM["Idempotency Guard<br/>(In-Memory / Redis TTL)"]
        RED["Log Redactor<br/>(Regex Secret Masking)"]
        RCA["Hybrid RCA Engine<br/>(Rule Matrix + Optional LLM)"]
        KV["Azure Key Vault<br/>(Managed Identity)"]
        LA["Log Analytics / App Insights"]
        ING --> IDEM --> API
        API --> RED --> RCA
        ING -.-> KV
        RCA -.-> LA
    end

    subgraph EXT["ITSM & Collaboration"]
        SNOW["ServiceNow ITSM<br/>(Table API /api/now/table/incident)"]
        TEAMS["MS Teams / Slack<br/>(Adaptive Card)"]
    end

    SH -->|HTTPS POST| ING
    RCA -->|Upsert via correlation_id| SNOW
    RCA -->|Webhook POST| TEAMS
```

---

## 3. Core Architectural Components

| Component | Responsibility | Failure Behavior |
| :--- | :--- | :--- |
| **Webhook Ingress (`server.mjs`)** | Authenticates ADO Service Hook calls via constant-time secret comparison, filters non-failed events, validates schema. | Returns `401` on invalid secret, `400` on malformed JSON, `202` on queued/processed. |
| **Idempotency Guard** | Prevents duplicate ServiceNow tickets if Azure DevOps retries webhook delivery on transient network timeouts. Key: `ado:{projectId}:{buildId}:{attempt}`. | Drops duplicates safely with `200 OK (deduplicated)`. |
| **ADO Log Extractor (`adoClient.mjs`)** | Fetches `timeline` records, locates failed `Task`/`Job` nodes, retrieves tail of the failing `log.url` (last N lines). | Falls back to `timeline` error `issues[]` if raw log download fails. |
| **Secret Redactor (`redactor.mjs`)** | Strips PATs, Bearer tokens, Azure Storage keys, SAS URLs, and connection strings before logs leave the boundary (especially before LLM calls). | Fails closed — redaction runs unconditionally on every log snippet. |
| **Hybrid RCA Engine (`rcaEngine.mjs`)** | Classifies known failure signatures (OOM, 401/403 Auth, Terraform lock, Docker 429, Test failure, Disk full) with remediation runbook steps; optionally invokes Azure OpenAI for `UNKNOWN`. | Never blocks incident creation if LLM times out; falls back to deterministic summary. |
| **ServiceNow Client (`servicenowClient.mjs`)** | Queries `incident` by `correlation_id` first; updates work notes if re-triggered or inserts a new incident with branch-aware Priority/Urgency. | Retries transient `429`/`5xx` with exponential backoff + jitter. |
| **Chat Notifier (`notifier.mjs`)** | Sends Microsoft Teams Adaptive Card / Slack message containing RCA category, failing stage/task, ServiceNow INC number, and deep links. | Logs failure without rolling back ServiceNow ticket creation. |

---

## 4. Security & Compliance Design
- **Authentication Inbound**: Azure DevOps Service Hooks authenticate via HTTPS + custom shared secret header (`x-ado-webhook-secret`) compared using `crypto.timingSafeEqual`.
- **Authentication Outbound**: Production Azure deployment uses **Azure Managed Identity** to pull `ADO_PAT`, `SNOW_PASSWORD`, and `AZURE_OPENAI_KEY` from **Azure Key Vault**; local dev uses `.env`.
- **Data Hygiene**: Raw logs are never persisted to disk; only the redacted 120-line failure tail is analyzed and attached to ServiceNow `work_notes`.
- **Least Privilege**: ADO token requires only `vso.build` (Read); ServiceNow account requires only `incident` table read/write.

---

## 5. Scalability, Availability & Cost
- **Stateless Compute**: Deployed on **Azure Container Apps** (scale-to-zero or min 1 replica, scales to 10 replicas on HTTP concurrency).
- **Idempotency Scaling**: Single-instance uses bounded in-memory LRU cache; multi-replica production swaps `IdempotencyStore` with Azure Cache for Redis (`SET NX EX 86400`).
- **Estimated Monthly Azure Cost**: < \$15/month (Container Apps consumption plan + Key Vault + Log Analytics low-volume ingestion).
