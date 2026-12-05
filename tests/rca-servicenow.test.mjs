import test from "node:test";
import assert from "node:assert/strict";
import { redactSecrets, extractLogTail } from "../src/redactor.mjs";
import { analyzeFailure, calculateItsmSeverity } from "../src/rcaEngine.mjs";
import { AdoClient } from "../src/adoClient.mjs";
import { ServiceNowClient } from "../src/servicenowClient.mjs";
import { IdempotencyCache, processFailureWebhook, verifySharedSecret } from "../src/server.mjs";

test("redactSecrets masks JWTs, SAS tokens, AccountKeys, and kv secrets", () => {
  const dirty = [
    "Authorization: Bearer super-secret-jwt-value",
    "https://myacct.blob.core.windows.net/logs?sv=2023-01-01&sig=AbCdEf123456%3D",
    "AccountKey=verysecretstoragekey123==;EndpointSuffix=core.windows.net",
    "client_secret=my-client-secret-99",
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"
  ].join("\n");

  const clean = redactSecrets(dirty);
  assert.ok(!clean.includes("super-secret-jwt-value"));
  assert.ok(!clean.includes("AbCdEf123456%3D"));
  assert.ok(!clean.includes("verysecretstoragekey123=="));
  assert.ok(!clean.includes("my-client-secret-99"));
  assert.ok(clean.includes("[REDACTED_JWT]"));
  assert.ok(clean.includes("[REDACTED_SAS]"));
});

test("extractLogTail keeps only trailing N lines", () => {
  const lines = Array.from({ length: 200 }, (_, i) => `line-${i + 1}`).join("\n");
  const tail = extractLogTail(lines, 10).split("\n");
  assert.equal(tail.length, 10);
  assert.equal(tail[0], "line-191");
  assert.equal(tail[9], "line-200");
});

test("analyzeFailure classifies AADSTS7000215 on main as P1 Credential Expiry", async () => {
  const rca = await analyzeFailure({
    context: { sourceBranch: "refs/heads/main" },
    failingTaskName: "AzureCLI@2",
    issueMessages: ["AADSTS7000215: Invalid client secret provided."],
    sanitizedLog: "ERROR: AADSTS7000215: Invalid client secret provided."
  });

  assert.equal(rca.ruleId, "AUTH_EXPIRED");
  assert.equal(rca.severity.impact, "1");
  assert.equal(rca.severity.urgency, "1");
  assert.equal(rca.severity.priorityLabel, "P1 - Critical");
});

test("calculateItsmSeverity assigns P4 to feature branch failures", () => {
  const sev = calculateItsmSeverity("refs/heads/feature/add-cache", false);
  assert.equal(sev.impact, "3");
  assert.equal(sev.urgency, "3");
});

test("processFailureWebhook orchestrates RCA, ServiceNow upsert, Teams alert, and idempotency", async () => {
  const snowCreated = [];
  const teamsSent = [];

  const mockFetch = async (url, opts = {}) => {
    if (url.includes("/timeline")) {
      return new Response(
        JSON.stringify({
          records: [
            {
              id: "task-1",
              type: "Task",
              name: "TerraformApply",
              result: "failed",
              issues: [{ message: "Error acquiring the state lock" }],
              log: { url: "https://dev.azure.com/org/proj/_apis/build/builds/101/logs/8" }
            }
          ]
        }),
        { status: 200 }
      );
    }
    if (url.includes("/logs/8")) {
      return new Response("Initializing...\nError acquiring the state lock: BlobLeaseAlreadyPresent\nclient_secret=abc123", {
        status: 200
      });
    }
    if (url.includes("/api/now/table/incident?sysparm_query=")) {
      return new Response(JSON.stringify({ result: [] }), { status: 200 });
    }
    if (url.endsWith("/api/now/table/incident") && opts.method === "POST") {
      const payload = JSON.parse(opts.body);
      snowCreated.push(payload);
      return new Response(JSON.stringify({ result: { number: "INC0099123", sys_id: "sys-1" } }), { status: 201 });
    }
    if (url.includes("teams.example")) {
      teamsSent.push(JSON.parse(opts.body));
      return new Response("1", { status: 200 });
    }
    return new Response("Not Found", { status: 404 });
  };

  const config = {
    webhookSecret: "top-secret",
    adoOrgUrl: "https://dev.azure.com/org",
    adoPat: "pat",
    snowInstanceUrl: "https://mock.service-now.com",
    snowUsername: "svc",
    snowPassword: "pw",
    snowAssignmentGroup: "Cloud SRE",
    teamsWebhookUrl: "https://teams.example/webhook",
    logTailLines: 50
  };

  const deps = {
    config,
    adoClient: new AdoClient({ orgUrl: config.adoOrgUrl, pat: config.adoPat, fetchImpl: mockFetch }),
    snowClient: new ServiceNowClient({
      instanceUrl: config.snowInstanceUrl,
      username: config.snowUsername,
      password: config.snowPassword,
      assignmentGroup: config.snowAssignmentGroup,
      fetchImpl: mockFetch
    }),
    idempotencyCache: new IdempotencyCache(60000),
    fetchImpl: mockFetch
  };

  const webhookBody = {
    eventType: "build.complete",
    resourceContainers: { project: { id: "proj-guid-1" } },
    resource: {
      id: 101,
      buildNumber: "20261205.1",
      result: "failed",
      sourceBranch: "refs/heads/main",
      definition: { name: "infra-landing-zone" },
      project: { id: "proj-guid-1", name: "CoreInfra" },
      requestedFor: { displayName: "Faraz" },
      _links: { web: { href: "https://dev.azure.com/org/CoreInfra/_build/results?buildId=101" } }
    }
  };

  assert.equal(verifySharedSecret("top-secret", "top-secret"), true);
  assert.equal(verifySharedSecret("wrong", "top-secret"), false);

  const first = await processFailureWebhook(webhookBody, deps);
  assert.equal(first.statusCode, 200);
  assert.equal(first.body.ruleId, "TERRAFORM_LOCK");
  assert.equal(first.body.incident.number, "INC0099123");
  assert.equal(snowCreated.length, 1);
  assert.ok(!snowCreated[0].work_notes.includes("abc123"), "Secret must be redacted from ServiceNow work_notes");
  assert.equal(teamsSent.length, 1);

  const duplicate = await processFailureWebhook(webhookBody, deps);
  assert.equal(duplicate.body.status, "deduplicated");
  assert.equal(snowCreated.length, 1);
});
