import {
  CONTENT_TYPE_ENUM,
  SCOPE_TAG_TAXONOMY,
  type ScopeTag,
  type SemanticContentType,
} from "./prompts/gemma";

export interface SemanticOut {
  topics: string[];
  legal_concepts: string[];
  content_type: SemanticContentType;
  scope_tags: ScopeTag[];
  relevance_score: number;
}

export interface ValidationResult {
  ok: boolean;
  warnings: string[];
  fixed?: Partial<SemanticOut>;
}

const DIACRITICS_RE = /[\u0300-\u036f]/g;
const TOPIC_BANNED_TOKENS = new Set<string>([
  "boe",
  "articulo",
  "disposicion",
  "apartado",
  "numero",
]);

function collapseSpaces(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function normalizeComparable(value: string): string {
  return collapseSpaces(value)
    .toLowerCase()
    .normalize("NFD")
    .replace(DIACRITICS_RE, "");
}

function uniqueNormalized(values: string[]): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const value of values) {
    const normalized = normalizeComparable(value);
    if (normalized.length === 0 || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    output.push(collapseSpaces(value));
  }
  return output;
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return uniqueNormalized(
    value
      .map((entry) => (typeof entry === "string" ? entry : String(entry ?? "")))
      .map((entry) => collapseSpaces(entry))
      .filter((entry) => entry.length > 0),
  );
}

function wordCount(value: string): number {
  return value.split(/\s+/).filter((token) => token.length > 0).length;
}

function topicIsValid(value: string): boolean {
  const words = wordCount(value);
  if (words < 2 || words > 6) {
    return false;
  }

  const normalized = normalizeComparable(value);
  return ![...TOPIC_BANNED_TOKENS].some((token) => normalized.includes(token));
}

function legalConceptIsValid(value: string): boolean {
  if (wordCount(value) >= 2) {
    return true;
  }

  return /\d|%/.test(value);
}

function parseContentType(value: unknown): SemanticContentType | null {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = collapseSpaces(value).toLowerCase();
  if (CONTENT_TYPE_ENUM.includes(normalized as SemanticContentType)) {
    return normalized as SemanticContentType;
  }
  return null;
}

function parseScopeTags(value: unknown): ScopeTag[] {
  return normalizeStringArray(value)
    .filter((tag): tag is ScopeTag => SCOPE_TAG_TAXONOMY.includes(tag as ScopeTag))
    .slice(0, 2);
}

function parseScore(value: unknown): number | null {
  const numeric =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number.parseFloat(value)
        : Number.NaN;

  if (!Number.isFinite(numeric)) {
    return null;
  }
  if (numeric < 0) {
    return 0;
  }
  if (numeric > 1) {
    return 1;
  }
  return numeric;
}

export function validateSemanticOutput(out: Partial<SemanticOut>): ValidationResult {
  const warnings: string[] = [];
  let hardFailure = false;

  const topics = normalizeStringArray(out.topics).filter((value) => topicIsValid(value)).slice(0, 5);
  if (topics.length < 3) {
    warnings.push("topics_invalid_or_insufficient");
    hardFailure = true;
  } else if (topics.length > 5) {
    warnings.push("topics_trimmed_to_max_5");
  }

  const legalConcepts = normalizeStringArray(out.legal_concepts)
    .filter((value) => legalConceptIsValid(value))
    .slice(0, 6);
  if (legalConcepts.length < 2) {
    warnings.push("legal_concepts_invalid_or_insufficient");
    hardFailure = true;
  }

  const contentType = parseContentType(out.content_type);
  if (!contentType) {
    warnings.push("content_type_invalid");
    hardFailure = true;
  }

  const scopeTags = parseScopeTags(out.scope_tags);
  if (normalizeStringArray(out.scope_tags).length > scopeTags.length) {
    warnings.push("scope_tags_outside_taxonomy_removed");
  }
  if (scopeTags.length > 2) {
    warnings.push("scope_tags_trimmed_to_max_2");
  }

  const score = parseScore(out.relevance_score);
  if (score === null) {
    warnings.push("relevance_score_invalid");
    hardFailure = true;
  }

  return {
    ok: !hardFailure,
    warnings,
    fixed: {
      topics,
      legal_concepts: legalConcepts,
      content_type: contentType ?? "normativa",
      scope_tags: scopeTags,
      relevance_score: score ?? 0,
    },
  };
}
