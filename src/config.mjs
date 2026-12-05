/**
 * Loads runtime configuration from environment variables with sensible defaults.
 */
export function loadConfig(env = process.env) {
  return {
    port: Number(env.PORT || 8080),
    webhookSecret: env.WEBHOOK_SHARED_SECRET || "",
    adoOrgUrl: (env.ADO_ORG_URL || "").replace(/\/+$/, ""),
    adoPat: env.ADO_PAT || "",
    snowInstanceUrl: (env.SNOW_INSTANCE_URL || "").replace(/\/+$/, ""),
    snowUsername: env.SNOW_USERNAME || "",
    snowPassword: env.SNOW_PASSWORD || "",
    snowAssignmentGroup: env.SNOW_ASSIGNMENT_GROUP || "DevOps Platform SRE",
    teamsWebhookUrl: env.TEAMS_WEBHOOK_URL || "",
    slackWebhookUrl: env.SLACK_WEBHOOK_URL || "",
    azureOpenAiEndpoint: (env.AZURE_OPENAI_ENDPOINT || "").replace(/\/+$/, ""),
    azureOpenAiKey: env.AZURE_OPENAI_KEY || "",
    azureOpenAiDeployment: env.AZURE_OPENAI_DEPLOYMENT || "gpt-4o-mini",
    logTailLines: Number(env.LOG_TAIL_LINES || 120),
    idempotencyTtlMs: Number(env.IDEMPOTENCY_TTL_MS || 24 * 60 * 60 * 1000)
  };
}
