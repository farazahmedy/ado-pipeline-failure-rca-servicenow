import http from "node:http";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.mjs";
import { AdoClient } from "./adoClient.mjs";
import { redactSecrets, extractLogTail } from "./redactor.mjs";
import { analyzeFailure } from "./rcaEngine.mjs";
import { ServiceNowClient } from "./servicenowClient.mjs";
import { sendFailureNotifications } from "./notifier.mjs";

export class IdempotencyCache {
  constructor(ttlMs = 86400000) {
    this.ttlMs = ttlMs;
    this.entries = new Map();
  }

  has(key, now = Date.now()) {
    const expiresAt = this.entries.get(key);
    if (!expiresAt) return false;
    if (now > expiresAt) {
      this.entries.delete(key);
      return false;
    }
    return true;
  }

  set(key, now = Date.now()) {
    this.entries.set(key, now + this.ttlMs);
  }
}

export function verifySharedSecret(provided, expected) {
  if (!expected) return true;
  if (!provided) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function parseAdoWebhookEvent(payload) {
  const resource = payload?.resource || {};
  const containers = payload?.resourceContainers || {};
  const projectId = containers?.project?.id || resource?.project?.id || "unknown-project";
  const projectName = resource?.project?.name || payload?.projectName || "Unknown";
  const buildId = resource?.id;
  const result = (resource?.result || "").toLowerCase();

  return {
    eventType: payload?.eventType || "build.complete",
    projectId,
    projectName,
    buildId,
    buildNumber: resource?.buildNumber || String(buildId || ""),
    definitionName: resource?.definition?.name || "Unknown Pipeline",
    sourceBranch: resource?.sourceBranch || "refs/heads/unknown",
    result,
    attempt: Number(resource?.attempt || 1),
    requestedFor: resource?.requestedFor?.displayName || "Automation",
    buildUrl: resource?._links?.web?.href || resource?.url || ""
  };
}

/**
 * Core webhook orchestration pipeline, injectable for deterministic testing.
 */
export async function processFailureWebhook(payload, deps) {
  const { config, adoClient, snowClient, idempotencyCache, fetchImpl = fetch } = deps;
  const context = parseAdoWebhookEvent(payload);

  if (!context.buildId) {
    return { statusCode: 400, body: { error: "Missing resource.id (buildId)" } };
  }
  if (context.result !== "failed" && context.result !== "partiallysucceeded") {
    return { statusCode: 200, body: { status: "ignored", reason: `Build result '${context.result}' does not require RCA` } };
  }

  const idemKey = `ado:${context.projectId}:${context.buildId}:${context.attempt}`;
  if (idempotencyCache.has(idemKey)) {
    return { statusCode: 200, body: { status: "deduplicated", key: idemKey } };
  }

  const evidence = await adoClient.collectFailureEvidence(context.projectName, context.buildId);
  const sanitizedLog = redactSecrets(extractLogTail(evidence.rawLog, config.logTailLines));
  const rca = await analyzeFailure({
    context,
    failingTaskName: evidence.failingTaskName,
    issueMessages: evidence.issueMessages,
    sanitizedLog,
    config,
    fetchImpl
  });

  const incident = snowClient
    ? await snowClient.upsertIncident({ context, evidence, rca, sanitizedLog })
    : null;

  const notifications = await sendFailureNotifications({
    context,
    evidence,
    rca,
    incident,
    teamsWebhookUrl: config.teamsWebhookUrl,
    slackWebhookUrl: config.slackWebhookUrl,
    fetchImpl
  });

  idempotencyCache.set(idemKey);

  return {
    statusCode: 200,
    body: {
      status: "processed",
      buildId: context.buildId,
      rcaCategory: rca.category,
      ruleId: rca.ruleId,
      priority: rca.severity.priorityLabel,
      incident,
      notifications
    }
  };
}

export function createWebhookServer(customDeps = {}) {
  const config = customDeps.config || loadConfig();
  const idempotencyCache = customDeps.idempotencyCache || new IdempotencyCache(config.idempotencyTtlMs);
  const adoClient = customDeps.adoClient || new AdoClient({ orgUrl: config.adoOrgUrl, pat: config.adoPat });
  const snowClient =
    customDeps.snowClient !== undefined
      ? customDeps.snowClient
      : config.snowInstanceUrl
      ? new ServiceNowClient({
          instanceUrl: config.snowInstanceUrl,
          username: config.snowUsername,
          password: config.snowPassword,
          assignmentGroup: config.snowAssignmentGroup
        })
      : null;

  return http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "healthy", service: "ado-pipeline-failure-rca-servicenow" }));
      return;
    }

    if (req.method === "POST" && req.url === "/webhooks/ado-pipeline") {
      if (!verifySharedSecret(req.headers["x-ado-webhook-secret"], config.webhookSecret)) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid webhook secret" }));
        return;
      }

      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);

      try {
        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        const result = await processFailureWebhook(payload, {
          config,
          adoClient,
          snowClient,
          idempotencyCache,
          fetchImpl: customDeps.fetchImpl || fetch
        });
        res.writeHead(result.statusCode, { "Content-Type": "application/json" });
        res.end(JSON.stringify(result.body));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
      }
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const config = loadConfig();
  const server = createWebhookServer({ config });
  server.listen(config.port, () => {
    console.log(`ADO RCA + ServiceNow webhook listening on port ${config.port}`);
  });
}
