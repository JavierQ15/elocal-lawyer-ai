const FENCE_HEADER_RE = /^```(?:json)?\s*$/i;
const FENCE_FOOTER_RE = /^```\s*$/;

function normalizeInput(text: string): string {
  return text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim();
}

export function stripJsonFences(text: string): string {
  const normalized = normalizeInput(text);
  if (!normalized.startsWith("```")) {
    return normalized;
  }

  const lines = normalized.split("\n");
  if (lines.length < 2) {
    return normalized;
  }

  if (!FENCE_HEADER_RE.test(lines[0].trim())) {
    return normalized;
  }

  const lastLine = lines[lines.length - 1]?.trim() ?? "";
  if (!FENCE_FOOTER_RE.test(lastLine)) {
    return normalized;
  }

  return lines.slice(1, -1).join("\n").trim();
}

export function extractJsonObject(text: string): string {
  const cleaned = stripJsonFences(text);
  if (cleaned.length === 0) {
    throw new Error("LLM response is empty");
  }

  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = 0; index < cleaned.length; index += 1) {
    const char = cleaned[index];

    if (escaped) {
      escaped = false;
      continue;
    }

    if (char === "\\") {
      escaped = inString;
      continue;
    }

    if (char === "\"") {
      inString = !inString;
      continue;
    }

    if (inString) {
      continue;
    }

    if (char === "{") {
      if (depth === 0) {
        start = index;
      }
      depth += 1;
      continue;
    }

    if (char === "}") {
      if (depth === 0) {
        continue;
      }
      depth -= 1;
      if (depth === 0 && start >= 0) {
        return cleaned.slice(start, index + 1);
      }
    }
  }

  if (start >= 0 && depth > 0) {
    throw new Error("Found JSON object start but braces are not balanced");
  }

  throw new Error("No JSON object found in LLM response");
}

export function parseJsonObject<T extends Record<string, unknown>>(text: string): T {
  const objectText = extractJsonObject(text);

  try {
    return JSON.parse(objectText) as T;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON object from LLM: ${message}`);
  }
}
