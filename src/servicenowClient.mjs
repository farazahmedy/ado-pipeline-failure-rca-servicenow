import { fetchWithRetry } from "./adoClient.mjs";

/**
 * Idempotent ServiceNow Incident client using correlation_id to prevent duplicate tickets.
 */
export class ServiceNowClient {
  constructor({ instanceUrl, username, password, assignmentGroup = "DevOps Platform SRE", fetchImpl = fetch }) {
    this.instanceUrl = instanceUrl.replace(/\/+$/, "");
    this.authHeader = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
    this.assignmentGroup = assignmentGroup;
    this.fetchImpl = fetchImpl;
  }

  buildHeaders() {
    return {
      Authorization: this.authHeader,
      Accept: "application/json",
      "Content-Type": "application/json"
    };
  }

  async findByCorrelationId(correlationId) {
    const query = encodeURIComponent(`correlation_id=${correlationId}`);
    const url = `${this.instanceUrl}/api/now/table/incident?sysparm_query=${query}&sysparm_limit=1`;
    const res = await fetchWithRetry(url, { headers: this.buildHeaders() }, { fetchImpl: this.fetchImpl });
    if (!res.ok) {
      throw new Error(`ServiceNow lookup failed (${res.status})`);
    }
    const body = await res.json();
    return body?.result?.[0] || null;
  }

  async upsertIncident({ context, evidence, rca, sanitizedLog }) {
    const correlationId = `ado-build-${context.projectId}-${context.buildId}`;
    const existing = await this.findByCorrelationId(correlationId);

    const workNotes = [
      `[Automated Pipeline RCA Engine]`,
      `Attempt: ${context.attempt}`,
      `Category: ${rca.category} (${rca.ruleId}, confidence=${rca.confidence})`,
      `Failing Task: ${evidence.failingTaskName}`,
      `Matched Signature: ${rca.matchedSignature}`,
      `Remediation Steps:\n- ${rca.remediation.join("\n- ")}`,
      `Sanitized Log Tail:\n${sanitizedLog}`
    ].join("\n\n");

    if (existing) {
      const patchUrl = `${this.instanceUrl}/api/now/table/incident/${existing.sys_id}`;
      const patchRes = await fetchWithRetry(
        patchUrl,
        {
          method: "PATCH",
          headers: this.buildHeaders(),
          body: JSON.stringify({ work_notes: workNotes })
        },
        { fetchImpl: this.fetchImpl }
      );
      if (!patchRes.ok) {
        throw new Error(`ServiceNow PATCH failed (${patchRes.status})`);
      }
      return { action: "updated", number: existing.number, sysId: existing.sys_id, correlationId };
    }

    const payload = {
      short_description: `[ADO Pipeline Failed] ${context.definitionName} #${context.buildNumber} - ${rca.category}`,
      description: [
        `Project: ${context.projectName}`,
        `Pipeline: ${context.definitionName}`,
        `Build Number: ${context.buildNumber} (ID: ${context.buildId})`,
        `Branch: ${context.sourceBranch}`,
        `Requested For: ${context.requestedFor}`,
        `Failing Task: ${evidence.failingTaskName}`,
        `Root Cause Summary: ${rca.summary}`,
        `Build URL: ${context.buildUrl}`
      ].join("\n"),
      work_notes: workNotes,
      correlation_id: correlationId,
      correlation_display: "Azure DevOps Pipeline",
      assignment_group: this.assignmentGroup,
      impact: rca.severity.impact,
      urgency: rca.severity.urgency,
      category: "Software",
      subcategory: "CI/CD Pipeline"
    };

    const postUrl = `${this.instanceUrl}/api/now/table/incident`;
    const postRes = await fetchWithRetry(
      postUrl,
      {
        method: "POST",
        headers: this.buildHeaders(),
        body: JSON.stringify(payload)
      },
      { fetchImpl: this.fetchImpl }
    );
    if (!postRes.ok) {
      throw new Error(`ServiceNow POST failed (${postRes.status})`);
    }
    const created = await postRes.json();
    return {
      action: "created",
      number: created?.result?.number || "UNKNOWN",
      sysId: created?.result?.sys_id || "",
      correlationId
    };
  }
}
