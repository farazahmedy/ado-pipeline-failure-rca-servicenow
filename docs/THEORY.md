# Knowledge & Theory Guide: Automated Pipeline Failure RCA & ITSM Integration

## 1. Why Event-Driven Webhooks Beat Polling for Failure Notifications

| Dimension | Polling (`GET /builds` every 5 min) | Event-Driven (ADO Service Hooks) |
| :--- | :--- | :--- |
| **Detection Latency** | 0–5 minutes average delay | **Sub-second** (< 1s upon build completion) |
| **API Quota Consumption** | High — wastes 95%+ requests when nothing failed | **Zero wasted calls** — triggered only on `result=failed` |
| **Burst Scaling** | Fixed loop struggles during outage storms | Stateless webhook scales horizontally with HTTP traffic |
| **Reliability Requirement** | Simpler state cursor (`minTime`) | Requires **idempotency** because webhooks guarantee *at-least-once* delivery |

### Key Distributed Systems Concept: At-Least-Once Delivery & Idempotency
Azure DevOps Service Hooks deliver events with **at-least-once semantics**. If your webhook takes > 10 seconds to respond or experiences a transient 502, Azure DevOps retries delivery. Without idempotency, a single failed build could open 3–4 duplicate ServiceNow incidents!

We solve this at **two layers**:
1. **Ingress Idempotency Key**: `(projectId, buildId, attempt)` cached with a TTL prevents re-processing duplicate webhook deliveries.
2. **ITSM Correlation Key**: Storing `correlation_id = ado-build-{projectId}-{buildId}` in ServiceNow lets us query-before-insert (`GET` then `POST` or `PATCH`), ensuring even across server restarts or multi-region failovers, ServiceNow holds **at most one incident per failed build**.

---

## 2. How Azure DevOps Build Timelines Work Under the Hood
A common mistake when building failure analyzers is downloading the **entire build log zip** (`_apis/build/builds/{id}/logs`). In enterprise monorepos, full build logs easily exceed **50–200 MB**, causing OOMs and slow webhook timeouts.

Instead, Azure DevOps exposes a hierarchical **Timeline Graph** (`_apis/build/builds/{id}/timeline`):
- Every **Stage**, **Phase**, **Job**, and **Task** is a `TimelineRecord` with `id`, `parentId`, `type`, `state`, `result`, `issues[]`, and `log.id`.
- By filtering for `record.type === 'Task' && record.result === 'failed'`, we fetch **only the 1–2 failing task logs**, and slice the trailing 120 lines where stack traces and exit codes appear.

---

## 3. Security Theory: Why Secret Redaction Must Happen Before RCA / LLM Calls
Even though Azure Pipelines masks registered secret variables (`***`), secrets still leak into build logs through:
- Base64-encoded strings or URL-encoded SAS tokens (`?sv=2022-11-02&sig=...`)
- Third-party CLI debug flags (`--debug`, `curl -v`, `TF_LOG=TRACE`)
- Mistakenly hardcoded credentials in scripts

If unredacted logs are sent to ServiceNow (`work_notes` readable by all ITIL users) or to an external LLM, you create a **lateral credential exposure** vulnerability. Running deterministic regex redaction **in-memory before storage or external API calls** enforces Defense-in-Depth.

---

## 4. Hybrid RCA: Deterministic Rules vs. LLM Classification
Pure LLM RCA on every build failure is slow, expensive, and non-deterministic. Pure regex rules cannot explain novel application stack traces.
The **Hybrid Pattern** gets the best of both worlds:
1. **Tier 1 (Deterministic Rules, < 2ms, \$0 cost)**: Handles ~80% of recurring DevOps failures (`AADSTS7000215`, `ENOSPC`, `Exit code 137`, `BlobLeaseAlreadyPresent`, `429 Too Many Requests`) with 100% predictable runbook links.
2. **Tier 2 (LLM Fallback, ~1–2s)**: Invoked *only* when Tier 1 returns `UNKNOWN`, receiving strictly the **redacted** log tail and structured JSON schema output.

---

## 5. ITSM Priority Matrix (ITIL v4 Alignment)
In ITIL v4, **Priority = f(Impact, Urgency)**:
- **Impact**: How many users/services are affected (e.g., `main` / `release/*` production branch = High Impact; developer feature branch = Low Impact).
- **Urgency**: How quickly recovery is required (e.g., Auth/Infra outage blocking all teams = High Urgency; isolated unit test failure = Low Urgency).

Auto-creating P1 tickets for every broken developer PR branch causes **alert fatigue** and makes SREs ignore automation. Branch + Category-aware priority mapping preserves signal-to-noise ratio.

---

## 6. Architect & Interview Q&A
1. **Q: What happens if ServiceNow is down when a pipeline fails?**
   - **A**: The webhook returns `503` (after exponential retries), prompting Azure DevOps Service Hooks to retry automatically, or in high-volume environments, we enqueue the event to **Azure Service Bus** with a Dead-Letter Queue (DLQ) for guaranteed replay.
2. **Q: How do you prevent webhook spoofing?**
   - **A**: Enforce HTTPS (TLS 1.2/1.3), validate a shared secret or HMAC signature using `crypto.timingSafeEqual` (preventing timing side-channel attacks), and optionally restrict ingress IP ranges to Azure DevOps Service Tags.
3. **Q: Why `correlation_id` in ServiceNow instead of creating a new ticket on every retry?**
   - **A**: If a developer clicks "Rerun failed jobs" on the same `buildId`, updating `work_notes` on the existing incident preserves incident history and avoids inflating MTTR/incident counts.
