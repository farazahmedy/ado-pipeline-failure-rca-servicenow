import { fetchWithRetry } from "./adoClient.mjs";

/**
 * Formats and sends Microsoft Teams MessageCard / Slack Block notifications.
 */
export async function sendFailureNotifications({
  context,
  evidence,
  rca,
  incident,
  teamsWebhookUrl,
  slackWebhookUrl,
  fetchImpl = fetch
}) {
  const results = [];

  if (teamsWebhookUrl) {
    const teamsPayload = {
      "@type": "MessageCard",
      "@context": "http://schema.org/extensions",
      themeColor: rca.severity.impact === "1" ? "D13438" : "FF8C00",
      summary: `Pipeline Failed: ${context.definitionName}`,
      sections: [
        {
          activityTitle: `🚨 Azure Pipeline Failed: ${context.definitionName} (#${context.buildNumber})`,
          activitySubtitle: `${rca.severity.priorityLabel} • ${rca.category}`,
          facts: [
            { name: "Project", value: context.projectName },
            { name: "Branch", value: context.sourceBranch },
            { name: "Failing Task", value: evidence.failingTaskName },
            { name: "ServiceNow Ticket", value: incident ? `${incident.number} (${incident.action})` : "Not configured" },
            { name: "Root Cause", value: rca.summary },
            { name: "Suggested Fix", value: rca.remediation.join(" | ") }
          ],
          markdown: true
        }
      ],
      potentialAction: context.buildUrl
        ? [{ "@type": "OpenUri", name: "View Failed Build", targets: [{ os: "default", uri: context.buildUrl }] }]
        : []
    };

    const res = await fetchWithRetry(
      teamsWebhookUrl,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(teamsPayload) },
      { fetchImpl }
    );
    results.push({ channel: "teams", ok: res.ok, status: res.status });
  }

  if (slackWebhookUrl) {
    const slackPayload = {
      text: `🚨 *${context.definitionName}* (#${context.buildNumber}) failed on \`${context.sourceBranch}\` | *${rca.category}* | Ticket: ${incident?.number || "N/A"}`
    };
    const res = await fetchWithRetry(
      slackWebhookUrl,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(slackPayload) },
      { fetchImpl }
    );
    results.push({ channel: "slack", ok: res.ok, status: res.status });
  }

  return results;
}
