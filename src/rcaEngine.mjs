const RCA_RULES = [
  {
    id: "AUTH_EXPIRED",
    category: "Credential / Service Principal Expiry",
    infraCritical: true,
    confidence: 0.96,
    pattern: /AADSTS7000215|AADSTS7000222|401\s+Unauthorized|TF400813|Invalid client secret|expired.*secret|PAT.*expired/i,
    summary: "Authentication failed because a Service Principal secret, certificate, or Azure DevOps PAT is expired or invalid.",
    remediation: [
      "Rotate the expired Entra ID Service Principal secret or workload identity federation credential.",
      "Update the corresponding Azure DevOps Service Connection and re-verify access.",
      "Re-run only the failed stage once credentials are refreshed."
    ]
  },
  {
    id: "DISK_FULL",
    category: "Agent Disk Exhaustion",
    infraCritical: true,
    confidence: 0.95,
    pattern: /No space left on device|ENOSPC|There is not enough space on the disk/i,
    summary: "Build agent ran out of disk space during artifact staging, package restore, or Docker build.",
    remediation: [
      "Clean stale _work build directories and prune dangling Docker images/volumes on the agent pool.",
      "Verify agent disk monitoring thresholds and expand OS/data disk if recurring."
    ]
  },
  {
    id: "OOM_KILLED",
    category: "Out of Memory (OOM)",
    infraCritical: true,
    confidence: 0.92,
    pattern: /JavaScript heap out of memory|Exit code 137|OutOfMemoryException|\bOOMKilled\b/i,
    summary: "Build or test runner exceeded available memory and was terminated by the OS/container runtime.",
    remediation: [
      "Increase container/agent memory allocation or set NODE_OPTIONS=--max-old-space-size=4096.",
      "Split heavy parallel compilation or test suites across separate jobs."
    ]
  },
  {
    id: "TERRAFORM_LOCK",
    category: "Terraform State Lock Conflict",
    infraCritical: true,
    confidence: 0.95,
    pattern: /Error acquiring the state lock|BlobLeaseAlreadyPresent|state blob is already locked/i,
    summary: "Terraform could not acquire the remote state lock because another run holds an active or stale lease.",
    remediation: [
      "Confirm no concurrent deployment pipeline is currently modifying the same environment.",
      "If the previous run crashed, inspect the lock ID and run `terraform force-unlock <LOCK_ID>`."
    ]
  },
  {
    id: "RATE_LIMIT",
    category: "Upstream Registry / API Rate Limit",
    infraCritical: true,
    confidence: 0.9,
    pattern: /TOOMANYREQUESTS|429 Too Many Requests|API rate limit exceeded|secondary rate limit/i,
    summary: "Pipeline was throttled by an external container registry or package/API provider.",
    remediation: [
      "Route image pulls through Azure Container Registry (ACR) artifact cache instead of anonymous Docker Hub.",
      "Add retry with backoff around upstream package manager calls."
    ]
  },
  {
    id: "NETWORK_TIMEOUT",
    category: "Network / DNS / Execution Timeout",
    infraCritical: true,
    confidence: 0.88,
    pattern: /ETIMEDOUT|ECONNRESET|ENOTFOUND|exceeded the maximum execution time|Could not resolve host/i,
    summary: "Pipeline task timed out or failed DNS/TCP connectivity to a downstream dependency.",
    remediation: [
      "Check Private Endpoint DNS zones, NSG rules, and Azure Firewall egress logs for the agent subnet.",
      "Verify `timeoutInMinutes` is sized appropriately if the step is legitimately long-running."
    ]
  },
  {
    id: "TEST_FAILURE",
    category: "Automated Test / Quality Gate Failure",
    infraCritical: false,
    confidence: 0.85,
    pattern: /Tests failed|AssertionError|Quality Gate status:\s*ERROR|npm ERR! Test failed|Failures:\s*[1-9]/i,
    summary: "Application unit/integration tests or code quality gate checks failed.",
    remediation: [
      "Inspect the failing test case details in the Azure DevOps Tests tab.",
      "Revert or patch the breaking commit before re-queuing."
    ]
  }
];

/**
 * Maps branch + RCA classification into ITIL Impact, Urgency, and Priority.
 */
export function calculateItsmSeverity(sourceBranch = "", infraCritical = false) {
  const isProdBranch = /^refs\/heads\/(main|master)$|^refs\/heads\/release\//i.test(sourceBranch);
  const isStagingBranch = /^refs\/heads\/(develop|staging|uat)$/i.test(sourceBranch);

  if (isProdBranch && infraCritical) {
    return { impact: "1", urgency: "1", priorityLabel: "P1 - Critical" };
  }
  if (isProdBranch) {
    return { impact: "2", urgency: "2", priorityLabel: "P2 - High" };
  }
  if (isStagingBranch) {
    return { impact: "2", urgency: "3", priorityLabel: "P3 - Medium" };
  }
  return { impact: "3", urgency: "3", priorityLabel: "P4 - Low" };
}

/**
 * Optional Azure OpenAI fallback when deterministic rules return UNKNOWN.
 */
async function enrichWithAzureOpenAi({ sanitizedLog, failingTaskName, config, fetchImpl }) {
  if (!config?.azureOpenAiEndpoint || !config?.azureOpenAiKey) {
    return null;
  }
  const url = `${config.azureOpenAiEndpoint}/openai/deployments/${config.azureOpenAiDeployment}/chat/completions?api-version=2024-06-01`;
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "api-key": config.azureOpenAiKey
      },
      body: JSON.stringify({
        temperature: 0.1,
        max_tokens: 250,
        messages: [
          {
            role: "system",
            content: "You are a Senior DevOps SRE. Summarize the root cause of the CI/CD log failure in 2 concise sentences and provide 2 bullet remediation steps."
          },
          {
            role: "user",
            content: `Failing Task: ${failingTaskName}\nSanitized Log Tail:\n${sanitizedLog}`
          }
        ]
      })
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data?.choices?.[0]?.message?.content?.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Runs deterministic RCA rules against sanitized log + issue text, falling back to optional LLM.
 */
export async function analyzeFailure({ context, failingTaskName, issueMessages = [], sanitizedLog = "", config = {}, fetchImpl = fetch }) {
  const combinedEvidence = `${issueMessages.join("\n")}\n${sanitizedLog}`;

  for (const rule of RCA_RULES) {
    const match = combinedEvidence.match(rule.pattern);
    if (match) {
      const severity = calculateItsmSeverity(context.sourceBranch, rule.infraCritical);
      return {
        ruleId: rule.id,
        category: rule.category,
        confidence: rule.confidence,
        matchedSignature: match[0],
        summary: rule.summary,
        remediation: rule.remediation,
        severity,
        aiEnriched: false
      };
    }
  }

  const aiSummary = await enrichWithAzureOpenAi({ sanitizedLog, failingTaskName, config, fetchImpl });
  const severity = calculateItsmSeverity(context.sourceBranch, false);

  return {
    ruleId: "UNKNOWN",
    category: "Unclassified Pipeline Failure",
    confidence: aiSummary ? 0.72 : 0.4,
    matchedSignature: issueMessages[0] || "No known deterministic signature matched",
    summary: aiSummary || `Task '${failingTaskName}' failed without a known signature. Review the attached sanitized log tail.`,
    remediation: [
      "Open the Azure DevOps build timeline for the failing task.",
      "Inspect recent commits on the triggering branch and check downstream service health."
    ],
    severity,
    aiEnriched: Boolean(aiSummary)
  };
}
