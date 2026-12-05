const REDACTION_PATTERNS = [
  // Authorization headers & JWT bearer tokens
  { name: "jwt", regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, replacement: "[REDACTED_JWT]" },
  { name: "bearer", regex: /(Authorization:\s*Bearer\s+)[^\s"']+/gi, replacement: "$1[REDACTED_TOKEN]" },
  { name: "basic", regex: /(Authorization:\s*Basic\s+)[^\s"']+/gi, replacement: "$1[REDACTED_BASIC]" },
  // Azure Storage SAS signatures and AccountKey
  { name: "sas_sig", regex: /([?&]sig=)[^&\s"']+/gi, replacement: "$1[REDACTED_SAS]" },
  { name: "account_key", regex: /(AccountKey=)[^;\s"']+/gi, replacement: "$1[REDACTED_KEY]" },
  // Credentials embedded in URLs
  { name: "url_creds", regex: /(https?:\/\/[^:\s/@]+:)[^@\s/]+@/gi, replacement: "$1[REDACTED_PASSWORD]@" },
  // Common key=value secrets
  {
    name: "kv_secret",
    regex: /((?:client_secret|password|passwd|api[_-]?key|access[_-]?token|ado[_-]?pat|pat)\s*[=:]\s*["']?)[^\s"';,]+/gi,
    replacement: "$1[REDACTED_SECRET]"
  }
];

/**
 * Redacts credentials, tokens, and SAS signatures from raw pipeline log text.
 * Always runs before RCA classification, LLM calls, or ServiceNow attachment.
 */
export function redactSecrets(input) {
  if (!input) return "";
  let sanitized = String(input);
  for (const rule of REDACTION_PATTERNS) {
    sanitized = sanitized.replace(rule.regex, rule.replacement);
  }
  return sanitized;
}

/**
 * Extracts the trailing N lines from a pipeline log to stay within payload budgets.
 */
export function extractLogTail(rawLog, maxLines = 120) {
  if (!rawLog) return "";
  const lines = String(rawLog).split(/\r?\n/);
  if (lines.length <= maxLines) return lines.join("\n");
  return lines.slice(-maxLines).join("\n");
}
