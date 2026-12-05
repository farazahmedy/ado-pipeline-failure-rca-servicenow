# Low-Level Design (LLD): Pipeline Failure Notifications with Automated RCA & ServiceNow Ticketing

## 1. End-to-End Sequence Diagram

```mermaid
sequenceDiagram
    autonumber
    participant ADO as Azure DevOps Service Hook
    participant SRV as Webhook Server (server.mjs)
    participant API as ADO Build REST API
    participant RED as Redactor (redactor.mjs)
    participant RCA as RCA Engine (rcaEngine.mjs)
    participant SNOW as ServiceNow Table API
    participant CHAT as MS Teams Webhook

    ADO->>SRV: POST /webhooks/ado-pipeline (build.complete, result=failed)
    SRV->>SRV: timingSafeEqual(x-ado-webhook-secret)
    SRV->>SRV: Check Idempotency Key (project:buildId:attempt)
    SRV->>API: GET _apis/build/builds/{buildId}/timeline?api-version=7.1
    API-->>SRV: Timeline JSON (records with result == "failed")
    SRV->>API: GET _apis/build/builds/{buildId}/logs/{logId}?api-version=7.1
    API-->>SRV: Raw task log text
    SRV->>RED: redactSecrets(tailLines(log, 120))
    RED-->>SRV: Sanitized log snippet
    SRV->>RCA: analyzeFailure({ build, failedRecords, sanitizedLog })
    RCA-->>SRV: { category, confidence, rootCause, remediationSteps, severity }
    SRV->>SNOW: GET /api/now/table/incident?sysparm_query=correlation_id=...
    alt Incident does not exist
        SRV->>SNOW: POST /api/now/table/incident
        SNOW-->>SRV: 201 Created { number: "INC0048192", sys_id: "..." }
    else Existing Incident
        SRV->>SNOW: PATCH /api/now/table/incident/{sys_id} (append work_notes)
        SNOW-->>SRV: 200 OK
    end
    SRV->>CHAT: POST Teams Adaptive Card (INC#, RCA, Build Link)
    CHAT-->>SRV: 200 OK
    SRV-->>ADO: 200 OK { status: "processed", incidentNumber: "INC0048192" }
```

---

## 2. Module Contracts & Data Models

### 2.1 Normalized Pipeline Failure Event (`FailureContext`)
Extracted by `parseAdoWebhookEvent(payload)` in `src/server.mjs`:
```json
{
  "eventType": "build.complete",
  "organizationUrl": "https://dev.azure.com/contoso",
  "projectId": "8f2c1b0a-...",
  "projectName": "CorePlatform",
  "buildId": 48219,
  "buildNumber": "20261205.4",
  "definitionName": "payments-api-ci",
  "sourceBranch": "refs/heads/main",
  "result": "failed",
  "attempt": 1,
  "requestedFor": "Faraz Ahmed",
  "buildUrl": "https://dev.azure.com/contoso/CorePlatform/_build/results?buildId=48219"
}
```

### 2.2 RCA Classification Matrix (`src/rcaEngine.mjs`)
Rules are evaluated in priority order against the redacted log + timeline issues:

| Rule ID | Category | Regex / Signature | Default Remediation |
| :--- | :--- | :--- | :--- |
| `AUTH_EXPIRED` | `Credential / Service Principal Expiry` | `AADSTS7000215\|401 Unauthorized\|TF400813\|expired.*secret\|Invalid client secret` | Rotate Entra ID Service Principal secret or ADO PAT in Service Connection |
| `DISK_FULL` | `Agent Disk Exhaustion` | `No space left on device\|ENOSPC\|There is not enough space on the disk` | Run agent workspace cleanup (`_work`), prune Docker images, expand OS/data disk |
| `OOM_KILLED` | `Out of Memory (OOM)` | `JavaScript heap out of memory\|Exit code 137\|OutOfMemoryException\|Killed` | Increase container/VM memory limit or set `NODE_OPTIONS=--max-old-space-size=4096` |
| `TERRAFORM_LOCK` | `Terraform State Lock Conflict` | `Error acquiring the state lock\|BlobLeaseAlreadyPresent\|ConditionalCheckFailed` | Verify no concurrent apply is running; inspect and break stale Azure Blob lease |
| `RATE_LIMIT` | `Upstream Registry / API Rate Limit` | `TOOMANYREQUESTS\|429 Too Many Requests\|rate limit exceeded` | Configure ACR pull-through cache / authenticated Docker Hub pull |
| `NETWORK_TIMEOUT` | `Network / DNS / Timeout` | `ETIMEDOUT\|ECONNRESET\|ENOTFOUND\|The job running on agent .* has exceeded the maximum execution time` | Verify VNet/NSG/Firewall egress rules, private DNS resolution, or `timeoutInMinutes` |
| `TEST_FAILURE` | `Automated Test / Quality Gate Failure` | `Tests failed\|AssertionError\|Quality Gate status: ERROR\|exit code 1` | Inspect failing test report / SonarQube gate details in the pipeline Artifacts tab |
| `UNKNOWN` | `Unclassified Pipeline Failure` | Fallback (invokes optional Azure OpenAI if configured) | Review attached failing task log tail and timeline issues |

---

## 3. External REST API Specifications

### 3.1 Azure DevOps Timeline & Logs API
- **Timeline**: `GET {orgUrl}/{project}/_apis/build/builds/{buildId}/timeline?api-version=7.1`
  - Auth: `Authorization: Basic base64(":" + ADO_PAT)`
  - Filter: `records.filter(r => r.result === 'failed' && (r.type === 'Task' || r.type === 'Job'))`
- **Task Log**: `GET {record.log.url}?api-version=7.1`
  - Reads plain text; slices last `120` lines via `extractLogTail()`.

### 3.2 ServiceNow Table API (`/api/now/table/incident`)
- **Correlation Key**: `ado-build-{projectId}-{buildId}`
- **Lookup**: `GET /api/now/table/incident?sysparm_query=correlation_id={key}&sysparm_limit=1`
- **Create Payload**:
```json
{
  "short_description": "[ADO Pipeline Failed] payments-api-ci #20261205.4 - Credential / Service Principal Expiry",
  "description": "Project: CorePlatform\nBranch: refs/heads/main\nFailing Task: AzureCLI@2\nRoot Cause: AADSTS7000215 Client secret expired\nBuild URL: https://...",
  "work_notes": "[Automated RCA Engine]\nCategory: Credential / Service Principal Expiry\nConfidence: 0.95\nSanitized Log Tail:\n...",
  "correlation_id": "ado-build-8f2c1b0a-48219",
  "correlation_display": "Azure DevOps Pipeline",
  "assignment_group": "DevOps Platform SRE",
  "impact": "1",
  "urgency": "1",
  "category": "Software",
  "subcategory": "CI/CD Pipeline"
}
```

---

## 4. Resilience: Retry, Backoff & Circuit Breaking
- **HTTP Retry Policy (`fetchWithRetry`)**: Retries on HTTP `429`, `502`, `503`, `504` and network errors up to `3` attempts using exponential backoff (`500ms * 2^attempt`) + random jitter (`0..250ms`), honoring `Retry-After` if present.
- **Secret Redaction Patterns (`src/redactor.mjs`)**:
  - Azure DevOps PATs (52+ char base32/base64 tokens)
  - Bearer / JWT tokens (`eyJ...`)
  - Azure Storage / SAS signatures (`sig=...`, `AccountKey=...`)
  - Basic Auth URLs (`https://user:pass@host`)
  - Generic `password=`, `client_secret=`, `api_key=` key-value pairs

---

## 5. Test Strategy (`tests/rca-servicenow.test.mjs`)
1. **Redactor Unit Tests**: Verifies SAS tokens, JWTs, `AccountKey`, and `client_secret` are masked as `[REDACTED]`.
2. **RCA Engine Unit Tests**: Verifies deterministic matching for `AUTH_EXPIRED`, `OOM_KILLED`, `TERRAFORM_LOCK`, `DISK_FULL`, and `UNKNOWN` fallback.
3. **Priority Matrix Tests**: Verifies `main` + infra failure produces `Impact=1, Urgency=1` while feature branches produce `Impact=3, Urgency=3`.
4. **End-to-End Mocked HTTP Flow**: Spins up mock ADO + mock ServiceNow + mock Teams HTTP servers, sends a signed `build.complete` webhook to `handleWebhookRequest`, verifies incident creation, idempotent duplicate suppression, and Teams card delivery.
