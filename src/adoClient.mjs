/**
 * Executes fetch with exponential backoff + jitter for transient 429/5xx failures.
 */
export async function fetchWithRetry(url, options = {}, { retries = 3, baseDelayMs = 250, fetchImpl = fetch } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetchImpl(url, options);
      if (response.ok || (response.status < 500 && response.status !== 429)) {
        return response;
      }
      if (attempt === retries) return response;

      const retryAfterSec = Number(response.headers?.get?.("retry-after") || 0);
      const jitter = Math.floor(Math.random() * 100);
      const delayMs = retryAfterSec > 0 ? retryAfterSec * 1000 : baseDelayMs * 2 ** attempt + jitter;
      await new Promise((r) => setTimeout(r, delayMs));
    } catch (err) {
      lastError = err;
      if (attempt === retries) throw err;
      const delayMs = baseDelayMs * 2 ** attempt;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastError;
}

/**
 * Azure DevOps REST API client for Build timelines and failing task logs.
 */
export class AdoClient {
  constructor({ orgUrl, pat, fetchImpl = fetch }) {
    this.orgUrl = orgUrl.replace(/\/+$/, "");
    this.authHeader = `Basic ${Buffer.from(`:${pat}`).toString("base64")}`;
    this.fetchImpl = fetchImpl;
  }

  async getBuildTimeline(project, buildId) {
    const url = `${this.orgUrl}/${encodeURIComponent(project)}/_apis/build/builds/${buildId}/timeline?api-version=7.1`;
    const res = await fetchWithRetry(
      url,
      { headers: { Authorization: this.authHeader, Accept: "application/json" } },
      { fetchImpl: this.fetchImpl }
    );
    if (!res.ok) {
      throw new Error(`ADO timeline fetch failed (${res.status}) for build ${buildId}`);
    }
    return res.json();
  }

  async getLogText(logUrl) {
    const separator = logUrl.includes("?") ? "&" : "?";
    const url = `${logUrl}${separator}api-version=7.1`;
    const res = await fetchWithRetry(
      url,
      { headers: { Authorization: this.authHeader, Accept: "text/plain" } },
      { fetchImpl: this.fetchImpl }
    );
    if (!res.ok) {
      throw new Error(`ADO log fetch failed (${res.status}) for ${logUrl}`);
    }
    return res.text();
  }

  /**
   * Finds failed Task/Job timeline records and pulls the failing log text.
   */
  async collectFailureEvidence(project, buildId) {
    const timeline = await this.getBuildTimeline(project, buildId);
    const records = timeline?.records || [];
    const failedTasks = records.filter(
      (r) => r.result === "failed" && (r.type === "Task" || r.type === "Job")
    );
    const primary = failedTasks.find((r) => r.type === "Task" && r.log?.url) || failedTasks[0] || null;

    const issueMessages = failedTasks
      .flatMap((r) => (r.issues || []).map((i) => `[${r.name}] ${i.message}`))
      .filter(Boolean);

    let rawLog = "";
    if (primary?.log?.url) {
      try {
        rawLog = await this.getLogText(primary.log.url);
      } catch {
        rawLog = issueMessages.join("\n");
      }
    } else {
      rawLog = issueMessages.join("\n");
    }

    return {
      failingTaskName: primary?.name || "Unknown Task",
      failingStageOrJob: primary?.parentId || "",
      issueMessages,
      rawLog
    };
  }
}
