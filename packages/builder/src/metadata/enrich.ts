import type { Db } from "mongodb";
import type { Logger } from "pino";
import { createHash } from "node:crypto";
import { sha256 } from "@boe/core/utils/hash";
import type { ChunkSemanticoDoc, ChunkSemanticoMetadataEnriched } from "@boe/core/semantic/contracts";
import {
  extractDeterministicEntities,
  normalizeEntityList,
  type DeterministicEntities,
} from "@boe/core/metadata/rules";
import { extractKeywords } from "@boe/core/metadata/keywords";
import { classifyComplexity, type ComplexityResult } from "@boe/core/metadata/complexity";
import { parseJsonObject } from "@boe/core/metadata/parse";
import { validateSemanticOutput, type SemanticOut } from "@boe/core/metadata/validate";
import {
  buildGemmaPrompt,
  buildGemmaStrictRetryPrompt,
  type SemanticContentType,
} from "@boe/core/metadata/prompts/gemma";
import { buildGptPrompt } from "@boe/core/metadata/prompts/gpt";
import { OllamaGenerateClient } from "@boe/core/llm/ollama";
import { getOllamaBaseUrlsFromEnv } from "@boe/core/llm/endpoints";
import { OpenAiChatClient } from "@boe/core/llm/openai";

type Route = "local" | "api";
type RouteMode = "local-first" | "api-only" | "local-only";

export type MetadataEnrichedDoc = ChunkSemanticoMetadataEnriched;

interface MetadataEnrichConfig {
  ollamaBaseUrls: string[];
  ollamaModel: string;
  ollamaNumPredict: number;
  ollamaTimeoutMs: number;
  openAiBaseUrl: string;
  openAiModel: string;
  openAiApiKey: string;
  openAiTimeoutMs: number;
  openAiMaxTokens: number;
  metadataDebug: boolean;
  routeMode: RouteMode;
  complexityThreshold: number;
}

interface CandidateEvaluation {
  ok: boolean;
  semantic: SemanticOut;
  parsed: Partial<SemanticOut> | null;
  warnings: string[];
  parseError: string | null;
  outputJson: Record<string, unknown> | null;
}

interface SemanticAttemptState {
  route: Route;
  model: string;
  attempts: number;
  totalLatencyMs: number;
  warnings: string[];
  rawResponse: string | null;
  promptHash: string | null;
  parseError: string | null;
  parsed: Partial<SemanticOut> | null;
  outputJson: Record<string, unknown> | null;
  semantic: SemanticOut;
}

export interface EnrichChunkComputeResult {
  metadata: MetadataEnrichedDoc;
  complexity: ComplexityResult;
  parsed: Partial<SemanticOut> | null;
  raw_response: string | null;
}

export interface EnrichChunkResult {
  chunk_id: string;
  status: "skipped" | "enriched";
  texto_hash: string;
  route: Route;
  quality_passed: boolean;
  warnings: string[];
  attempts: number;
  complexity: ComplexityResult;
  parse_error: string | null;
}

const MAX_TEXT_CHARS_FOR_PROMPT = 2200;
const RAW_RESPONSE_MAX_CHARS = 2000;
const DEFAULT_FALLBACK_SEMANTIC: SemanticOut = {
  topics: [],
  legal_concepts: [],
  content_type: "normativa",
  scope_tags: [],
  relevance_score: 0,
};
const DIACRITICS_RE = /[\u0300-\u036f]/g;
const BARE_CITATION_RE = /^art(?:iculo|\.)?\s+\d+/i;
const TOPIC_BANNED_TOKENS = new Set(["boe", "articulo", "disposicion", "apartado", "numero"]);
const SIMPLE_STOPWORDS = new Set([
  "de",
  "del",
  "la",
  "las",
  "el",
  "los",
  "y",
  "o",
  "a",
  "al",
  "en",
  "con",
  "por",
  "para",
  "que",
  "se",
  "no",
  "un",
  "una",
  "unos",
  "unas",
  "su",
  "sus",
]);
const LEGAL_HINT_TOKENS = [
  "relaciones laborales especiales",
  "relacion laboral especial",
  "alta direccion",
  "hogar familiar",
  "instituciones penitenciarias",
  "deportistas profesionales",
  "artistas espectaculos publicos",
  "trabajadores con discapacidad",
  "centros especiales de empleo",
  "menores internamiento",
  "operaciones mercantiles",
  "impuesto",
  "deduccion",
  "gasto",
  "base imponible",
  "paraisos fiscales",
  "operaciones realizadas",
  "sujeto pasivo",
  "transaccion",
  "motivos economicos",
  "obligacion",
  "requisito",
  "plazo",
  "solicitud",
  "cotizacion",
  "prestacion",
  "bonificacion",
  "exencion",
];
let ollamaEndpointCursor = 0;

function parseBooleanEnv(name: string, defaultValue: boolean): boolean {
  const raw = process.env[name];
  if (!raw) {
    return defaultValue;
  }

  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function parseIntegerEnv(name: string, defaultValue: number): number {
  const raw = process.env[name];
  if (!raw) {
    return defaultValue;
  }

  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) {
    throw new Error(`ENV ${name} must be an integer. Received: ${raw}`);
  }
  return parsed;
}

function parseFloatEnv(name: string, defaultValue: number): number {
  const raw = process.env[name];
  if (!raw) {
    return defaultValue;
  }

  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error(`ENV ${name} must be a number. Received: ${raw}`);
  }
  return parsed;
}

function parseRouteMode(name: string, defaultValue: RouteMode): RouteMode {
  const raw = process.env[name];
  if (!raw) {
    return defaultValue;
  }

  const normalized = raw.trim().toLowerCase();
  if (normalized === "local-first" || normalized === "api-only" || normalized === "local-only") {
    return normalized;
  }

  throw new Error(
    `ENV ${name} must be one of: local-first | api-only | local-only. Received: ${raw}`,
  );
}

function normalizeBaseUrl(value: string): string {
  return value.replace(/\/+$/, "");
}

function pickOllamaBaseUrl(urls: string[]): string {
  if (urls.length === 0) {
    return "http://127.0.0.1:11434";
  }

  const index = ollamaEndpointCursor % urls.length;
  ollamaEndpointCursor = (ollamaEndpointCursor + 1) % Number.MAX_SAFE_INTEGER;
  return urls[index] ?? urls[0];
}

function dedupeAndLimit(values: string[], limit: number): string[] {
  return normalizeEntityList(values).slice(0, limit);
}

function countWords(value: string): number {
  return value.split(/\s+/).filter((token) => token.length > 0).length;
}

function normalizeComparable(value: string): string {
  return value
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase()
    .normalize("NFD")
    .replace(DIACRITICS_RE, "");
}

function topicCandidateIsValid(value: string): boolean {
  const words = countWords(value);
  if (words < 2 || words > 6) {
    return false;
  }

  const normalized = normalizeComparable(value);
  return ![...TOPIC_BANNED_TOKENS].some((token) => normalized.includes(token));
}

function hasLegalHint(value: string): boolean {
  if (/\d|%/.test(value)) {
    return true;
  }

  const normalized = normalizeComparable(value);
  return LEGAL_HINT_TOKENS.some((hint) => normalized.includes(hint));
}

function semanticArraysAreEmpty(candidate: CandidateEvaluation): boolean {
  const topics = Array.isArray(candidate.parsed?.topics)
    ? (candidate.parsed?.topics as string[]).filter((value) => typeof value === "string" && value.trim().length > 0)
    : [];
  const legalConcepts = Array.isArray(candidate.parsed?.legal_concepts)
    ? (candidate.parsed?.legal_concepts as string[]).filter((value) => typeof value === "string" && value.trim().length > 0)
    : [];

  return topics.length === 0 && legalConcepts.length === 0;
}

function extractPhraseHintsFromText(text: string): string[] {
  const safeText = typeof text === "string" ? text : "";
  const patterns: Array<{ pattern: RegExp; label: string }> = [
    {
      pattern: /\brelaciones?\s+laborales?\s+de\s+car[aá]cter\s+especial\b/i,
      label: "relaciones laborales especiales",
    },
    { pattern: /\balta\s+direcci[oó]n\b/i, label: "personal alta direccion" },
    { pattern: /\bhogar\s+familiar\b/i, label: "servicio hogar familiar" },
    {
      pattern: /\binstituciones?\s+penitenciarias?\b/i,
      label: "penados instituciones penitenciarias",
    },
    { pattern: /\bdeportistas?\s+profesionales?\b/i, label: "deportistas profesionales" },
    {
      pattern: /\bartistas?\s+en\s+espect[aá]culos?\s+p[uú]blicos?\b/i,
      label: "artistas espectaculos publicos",
    },
    {
      pattern: /\btrabajadores?\s+con\s+discapacidad\b/i,
      label: "trabajadores con discapacidad",
    },
    {
      pattern: /\bcentros?\s+especiales?\s+de\s+empleo\b/i,
      label: "centros especiales empleo",
    },
    {
      pattern: /\bmenores?.*internamiento\b/i,
      label: "medidas internamiento menores",
    },
    { pattern: /\boperaciones?\s+mercantiles?\b/i, label: "operaciones mercantiles sin riesgo" },
    { pattern: /\bimpuesto\s+sobre\s+sociedades\b/i, label: "impuesto sobre sociedades" },
    { pattern: /\bbase\s+imponible\b/i, label: "base imponible" },
    { pattern: /\boperaciones?\s+realizadas\b/i, label: "operaciones realizadas" },
    { pattern: /\bparai?sos?\s+fiscales?\b/i, label: "paraisos fiscales" },
    { pattern: /\bgastos?\s+derivados?\b/i, label: "gastos derivados" },
    { pattern: /\bmotivos?\s+economicos?\s+validos?\b/i, label: "motivos economicos validos" },
    { pattern: /\bsujeto\s+pasivo\b/i, label: "sujeto pasivo" },
    { pattern: /\bpersonas?\s+o\s+entidades?\s+residentes?\b/i, label: "entidades residentes" },
    { pattern: /\bno\s+ser[aá]n?\s+deducibles?\b/i, label: "gastos no deducibles" },
  ];

  const found = patterns.filter((item) => item.pattern.test(safeText)).map((item) => item.label);
  return dedupeAndLimit(found, 10);
}

function extractPhrasesFromSentences(text: string): string[] {
  const safeText = typeof text === "string" ? text : "";
  const sentenceFragments = safeText
    .replace(/\r\n/g, "\n")
    .split(/[.;\n]+/)
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.length >= 20)
    .slice(0, 10);

  const phrases: string[] = [];
  for (const sentence of sentenceFragments) {
    const tokens = normalizeComparable(sentence)
      .replace(/[^a-z0-9%\s]/g, " ")
      .split(/\s+/)
      .filter((token) => token.length >= 3)
      .filter((token) => !SIMPLE_STOPWORDS.has(token));

    if (tokens.length >= 2) {
      phrases.push(tokens.slice(0, Math.min(4, tokens.length)).join(" "));
    }
  }

  return dedupeAndLimit(phrases, 12);
}

function inferFallbackContentType(text: string): SemanticOut["content_type"] {
  const normalized = normalizeComparable(text);

  if (/\bdeber(?:a|an|ia|ian)\b/.test(normalized) || /\boblig/.test(normalized)) {
    return "obligacion";
  }
  if (
    /\bplazo\b/.test(normalized) ||
    /\bsolicitud\b/.test(normalized) ||
    /\bresolver\b/.test(normalized)
  ) {
    return "procedimiento";
  }
  if (/\bderecho\b/.test(normalized)) {
    return "derecho";
  }
  if (/\ba efectos de\b/.test(normalized) || /\bse entiende\b/.test(normalized)) {
    return "definicion";
  }
  return "normativa";
}

function mergeSemanticWithFallback(primary: SemanticOut, fallback: SemanticOut): SemanticOut {
  const topics = dedupeAndLimit([...primary.topics, ...fallback.topics], 5);
  const legalConcepts = dedupeAndLimit([...primary.legal_concepts, ...fallback.legal_concepts], 8);

  return {
    topics: topics.length >= 3 ? topics : fallback.topics,
    legal_concepts: legalConcepts.length >= 2 ? legalConcepts : fallback.legal_concepts,
    content_type: primary.content_type ?? fallback.content_type,
    scope_tags: [...primary.scope_tags, ...fallback.scope_tags].slice(0, 2),
    relevance_score:
      primary.relevance_score > 0 ? clampScore(primary.relevance_score) : clampScore(fallback.relevance_score),
  };
}

function truncateRawResponse(rawResponse: string | null): string {
  const safe = (rawResponse ?? "").trim();
  if (safe.length === 0) {
    return "[empty_response]";
  }
  if (safe.length <= RAW_RESPONSE_MAX_CHARS) {
    return safe;
  }
  return `${safe.slice(0, RAW_RESPONSE_MAX_CHARS)}... [truncated]`;
}

function hashPrompt(prompt: string): string {
  return createHash("md5").update(prompt).digest("hex").slice(0, 12);
}

function buildNumericConcepts(entities: DeterministicEntities): string[] {
  return [
    ...entities.percentages.map((value) => `porcentaje ${value}`),
    ...entities.deadlines.map((value) => `plazo ${value}`),
  ];
}

function isDuplicateCitation(value: string, entities: DeterministicEntities): boolean {
  const candidate = normalizeComparable(value);
  if (candidate.length === 0) {
    return true;
  }

  const matchesLaw = entities.laws.some((law) => {
    const normalizedLaw = normalizeComparable(law);
    return candidate.includes(normalizedLaw) || normalizedLaw.includes(candidate);
  });

  if (matchesLaw) {
    return true;
  }

  const matchesArticle = entities.articles.some((article) => {
    const normalizedArticle = normalizeComparable(article);
    return candidate.includes(normalizedArticle) || normalizedArticle.includes(candidate);
  });

  if (matchesArticle) {
    return true;
  }

  return BARE_CITATION_RE.test(candidate);
}

function cleanLegalConcepts(
  semanticLegalConcepts: string[],
  entities: DeterministicEntities,
): string[] {
  return dedupeAndLimit([...semanticLegalConcepts, ...buildNumericConcepts(entities)], 30)
    .map((value) => value.trim().replace(/\s+/g, " "))
    .filter((value) => value.length > 0)
    .filter((value) => !isDuplicateCitation(value, entities))
    .filter((value) => value.split(" ").length >= 2 || /\d/.test(value))
    .slice(0, 10);
}

function buildDeterministicSemanticFallback(
  text: string,
  entities: DeterministicEntities,
  keywords: string[],
): SemanticOut {
  const keywordPhrases = dedupeAndLimit(keywords, 20)
    .map((value) => value.trim().replace(/\s+/g, " "))
    .filter((value) => value.length > 0);
  const textHints = extractPhraseHintsFromText(text);
  const sentencePhrases = extractPhrasesFromSentences(text);

  const topicCandidates = dedupeAndLimit(
    [
      ...textHints.filter((value) => topicCandidateIsValid(value)),
      ...keywordPhrases.filter((value) => topicCandidateIsValid(value)),
      ...sentencePhrases.filter((value) => topicCandidateIsValid(value)),
    ],
    8,
  );

  let topics = topicCandidates.slice(0, 5);
  if (topics.length < 3) {
    const rescueTopics = dedupeAndLimit(
      [...textHints, ...sentencePhrases, ...keywordPhrases].filter((value) => countWords(value) >= 2),
      8,
    );
    topics = dedupeAndLimit([...topics, ...rescueTopics], 5);
  }

  const legalCandidates = dedupeAndLimit(
    [
      ...textHints.filter((value) => hasLegalHint(value)),
      ...keywordPhrases.filter((value) => hasLegalHint(value)),
    ],
    12,
  );

  let legalConcepts = cleanLegalConcepts(legalCandidates, entities);
  if (legalConcepts.length < 2) {
    legalConcepts = cleanLegalConcepts(
      [
        ...legalCandidates,
        ...sentencePhrases.filter((value) => hasLegalHint(value)),
        ...topics.filter((value) => hasLegalHint(value)),
        "regimen aplicable",
        "requisitos de aplicacion",
      ],
      entities,
    );
  }

  const semanticSignals =
    topics.length +
    legalConcepts.length +
    entities.laws.length +
    entities.articles.length +
    entities.percentages.length +
    entities.deadlines.length +
    entities.amounts.length;

  const relevance = clampScore(0.25 + semanticSignals * 0.07);

  return {
    topics: topics.slice(0, 5),
    legal_concepts: legalConcepts.slice(0, 8),
    content_type: inferFallbackContentType(text),
    scope_tags: [],
    relevance_score: relevance,
  };
}

function normalizeEntities(entities: DeterministicEntities): DeterministicEntities {
  return {
    laws: dedupeAndLimit(entities.laws, 20),
    articles: dedupeAndLimit(entities.articles, 20),
    organizations: dedupeAndLimit(entities.organizations, 20),
    locations: dedupeAndLimit(entities.locations, 20),
    diseases: dedupeAndLimit(entities.diseases, 20),
    person_roles: dedupeAndLimit(entities.person_roles, 20),
    boe_ids: dedupeAndLimit(entities.boe_ids, 20),
    percentages: dedupeAndLimit(entities.percentages, 20),
    deadlines: dedupeAndLimit(entities.deadlines, 20),
    amounts: dedupeAndLimit(entities.amounts, 20),
  };
}

function clampScore(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  if (value <= 0) {
    return 0;
  }
  if (value >= 1) {
    return 1;
  }
  return value;
}

function truncateForPrompt(text: string): string {
  if (text.length <= MAX_TEXT_CHARS_FOR_PROMPT) {
    return text;
  }
  return `${text.slice(0, MAX_TEXT_CHARS_FOR_PROMPT)}\n[...texto truncado...]`;
}

function toPartialSemantic(payload: Record<string, unknown>): Partial<SemanticOut> {
  return {
    topics: payload.topics as unknown as string[],
    legal_concepts: payload.legal_concepts as unknown as string[],
    content_type: payload.content_type as unknown as SemanticContentType,
    scope_tags: payload.scope_tags as unknown as SemanticOut["scope_tags"],
    relevance_score: payload.relevance_score as unknown as number,
  };
}

function evaluateCandidate(rawResponse: string): CandidateEvaluation {
  try {
    const parsedPayload = parseJsonObject<Record<string, unknown>>(rawResponse);
    const semanticInput = toPartialSemantic(parsedPayload);
    const validation = validateSemanticOutput(semanticInput);

    const fixed = validation.fixed;
    const semantic: SemanticOut = {
      topics: fixed?.topics ?? [],
      legal_concepts: fixed?.legal_concepts ?? [],
      content_type: fixed?.content_type ?? "normativa",
      scope_tags: fixed?.scope_tags ?? [],
      relevance_score: clampScore(fixed?.relevance_score ?? 0),
    };

    return {
      ok: validation.ok,
      semantic,
      parsed: semanticInput,
      warnings: validation.warnings,
      parseError: validation.ok ? null : "validation_failed",
      outputJson: parsedPayload,
    };
  } catch (error) {
    return {
      ok: false,
      semantic: DEFAULT_FALLBACK_SEMANTIC,
      parsed: null,
      warnings: [],
      parseError: error instanceof Error ? error.message : String(error),
      outputJson: null,
    };
  }
}

function buildConfigFromEnv(): MetadataEnrichConfig {
  return {
    ollamaBaseUrls: getOllamaBaseUrlsFromEnv().map((value) => normalizeBaseUrl(value)),
    ollamaModel: process.env.OLLAMA_MODEL ?? "gemma2:9b-instruct-q4_K_M",
    ollamaNumPredict: parseIntegerEnv("OLLAMA_NUM_PREDICT", 180),
    ollamaTimeoutMs: parseIntegerEnv("OLLAMA_TIMEOUT_MS", 30000),
    openAiBaseUrl: normalizeBaseUrl(process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1"),
    openAiModel: process.env.OPENAI_MODEL ?? "gpt-4o-mini",
    openAiApiKey: process.env.OPENAI_API_KEY ?? "",
    openAiTimeoutMs: parseIntegerEnv("OPENAI_TIMEOUT_MS", 60000),
    openAiMaxTokens: parseIntegerEnv("OPENAI_MAX_TOKENS", 420),
    metadataDebug: parseBooleanEnv("METADATA_DEBUG", false),
    routeMode: parseRouteMode("METADATA_ROUTE_MODE", "local-first"),
    complexityThreshold: parseFloatEnv("METADATA_COMPLEXITY_THRESHOLD", 0.6),
  };
}

function selectInitialRoute(
  config: MetadataEnrichConfig,
  complexity: ComplexityResult,
): Route {
  if (config.routeMode === "api-only") {
    return "api";
  }
  if (config.routeMode === "local-only") {
    return "local";
  }
  return complexity.complexity === "complex" ? "api" : "local";
}

async function runLocalAttempt(
  client: OllamaGenerateClient,
  prompt: string,
): Promise<{ response: string; latencyMs: number }> {
  return client.generate(prompt);
}

async function runApiAttempt(
  client: OpenAiChatClient,
  prompt: string,
): Promise<{ response: string; latencyMs: number }> {
  return client.complete(prompt);
}

function buildMetadataDocument(
  chunkId: string,
  textoHash: string,
  entities: DeterministicEntities,
  keywords: string[],
  semanticState: SemanticAttemptState,
): MetadataEnrichedDoc {
  const qualityPassed = semanticState.parseError === null;
  const rawResponse = truncateRawResponse(semanticState.rawResponse);
  const cleanedLegalConcepts = cleanLegalConcepts(semanticState.semantic.legal_concepts, entities);

  return {
    chunk_id: chunkId,
    texto_hash: textoHash,
    entities: normalizeEntities(entities),
    keywords: dedupeAndLimit(keywords, 15),
    topics: dedupeAndLimit(semanticState.semantic.topics, 5),
    legal_concepts: dedupeAndLimit(cleanedLegalConcepts, 10),
    content_type: semanticState.semantic.content_type,
    scope_tags: dedupeAndLimit(semanticState.semantic.scope_tags, 2),
    relevance_score: clampScore(semanticState.semantic.relevance_score),
    quality: {
      passed: qualityPassed,
      warnings: dedupeAndLimit(semanticState.warnings, 12),
      validator_version: "v2",
    },
    extraction: {
      version: "v2",
      route: semanticState.route,
      model: semanticState.model,
      latency_ms: semanticState.totalLatencyMs,
      attempts: semanticState.attempts,
      raw_response: rawResponse,
      parse_error: semanticState.parseError,
    },
    extraction_debug: {
      raw_response: rawResponse,
      parse_error: semanticState.parseError,
      prompt_hash: semanticState.promptHash,
      output_json: semanticState.outputJson,
    },
    extracted_at: new Date(),
  };
}

async function computeSemanticState(
  text: string,
  entities: DeterministicEntities,
  keywords: string[],
  complexity: ComplexityResult,
  config: MetadataEnrichConfig,
): Promise<SemanticAttemptState> {
  const selectedOllamaBaseUrl = pickOllamaBaseUrl(config.ollamaBaseUrls);
  const ollamaClient = new OllamaGenerateClient({
    baseUrl: selectedOllamaBaseUrl,
    model: config.ollamaModel,
    timeoutMs: config.ollamaTimeoutMs,
    numPredict: config.ollamaNumPredict,
    temperature: 0,
  });

  const openAiClient = new OpenAiChatClient({
    apiKey: config.openAiApiKey,
    baseUrl: config.openAiBaseUrl,
    model: config.openAiModel,
    timeoutMs: config.openAiTimeoutMs,
    maxTokens: config.openAiMaxTokens,
    temperature: 0,
  });

  const promptInput = {
    text: truncateForPrompt(text),
    entities,
    keywords,
  };

  let route = selectInitialRoute(config, complexity);
  let model = route === "local" ? config.ollamaModel : config.openAiModel;
  let attempts = 0;
  let totalLatencyMs = 0;
  let warnings: string[] = [];
  let parseError: string | null = null;
  let parsed: Partial<SemanticOut> | null = null;
  let semantic: SemanticOut = DEFAULT_FALLBACK_SEMANTIC;
  let rawResponse: string | null = null;
  let promptHash: string | null = null;
  let outputJson: Record<string, unknown> | null = null;

  async function runAndEvaluate(
    candidateRoute: Route,
    prompt: string,
  ): Promise<CandidateEvaluation> {
    attempts += 1;
    promptHash = hashPrompt(prompt);
    const started = Date.now();

    try {
      const result =
        candidateRoute === "local"
          ? await runLocalAttempt(ollamaClient, prompt)
          : await runApiAttempt(openAiClient, prompt);
      totalLatencyMs += result.latencyMs;
      rawResponse = result.response;
      const evaluated = evaluateCandidate(result.response);
      outputJson = evaluated.outputJson;
      return evaluated;
    } catch (error) {
      totalLatencyMs += Date.now() - started;
      const message = error instanceof Error ? error.message : String(error);
      rawResponse = `[request_error] ${message}`;
      outputJson = null;
      return {
        ok: false,
        semantic: DEFAULT_FALLBACK_SEMANTIC,
        parsed: null,
        warnings: [],
        parseError: message,
        outputJson: null,
      };
    }
  }

  if (route === "local") {
    const first = await runAndEvaluate("local", buildGemmaPrompt(promptInput));

    warnings = warnings.concat(first.warnings);
    parsed = first.parsed;
    parseError = first.parseError;
    semantic = first.semantic;

    if (!first.ok) {
      const firstIsEmptyValidationFailure =
        first.parseError === "validation_failed" && semanticArraysAreEmpty(first);

      if (!firstIsEmptyValidationFailure) {
        const strictRetry = await runAndEvaluate("local", buildGemmaStrictRetryPrompt(promptInput));

        warnings = warnings.concat(strictRetry.warnings);
        parsed = strictRetry.parsed ?? parsed;
        parseError = strictRetry.parseError;
        semantic = strictRetry.semantic;

        if (!strictRetry.ok && config.routeMode !== "local-only") {
          const apiAttempt = await runAndEvaluate("api", buildGptPrompt(promptInput));

          route = "api";
          model = config.openAiModel;
          warnings = warnings.concat(apiAttempt.warnings);
          parsed = apiAttempt.parsed ?? parsed;
          parseError = apiAttempt.parseError;
          semantic = apiAttempt.semantic;
        }
      } else if (config.routeMode !== "local-only") {
        const apiAttempt = await runAndEvaluate("api", buildGptPrompt(promptInput));

        route = "api";
        model = config.openAiModel;
        warnings = warnings.concat("local_empty_semantic_payload_skipped_retry");
        warnings = warnings.concat(apiAttempt.warnings);
        parsed = apiAttempt.parsed ?? parsed;
        parseError = apiAttempt.parseError;
        semantic = apiAttempt.semantic;
      } else {
        warnings = warnings.concat("local_empty_semantic_payload_skipped_retry");
      }
    } else {
      parseError = null;
    }
  } else {
    const apiAttempt = await runAndEvaluate("api", buildGptPrompt(promptInput));

    warnings = warnings.concat(apiAttempt.warnings);
    parsed = apiAttempt.parsed;
    parseError = apiAttempt.parseError;
    semantic = apiAttempt.semantic;
  }

  if (parseError !== null) {
    warnings = warnings.concat("semantic_fallback_applied", "semantic_rules_fallback_applied");
  }

  const fallbackSemantic = buildDeterministicSemanticFallback(text, entities, keywords);
  const finalSemantic = parseError === null
    ? semantic
    : mergeSemanticWithFallback(semantic, fallbackSemantic);

  return {
    route,
    model,
    attempts,
    totalLatencyMs,
    warnings: dedupeAndLimit(warnings, 12),
    rawResponse,
    promptHash,
    parseError,
    parsed,
    outputJson,
    semantic: finalSemantic,
  };
}

export async function computeEnrichedMetadata(
  chunk: { chunk_id: string; texto: string },
  logger?: Pick<Logger, "warn">,
): Promise<EnrichChunkComputeResult> {
  const config = buildConfigFromEnv();
  const entities = normalizeEntities(extractDeterministicEntities(chunk.texto));
  const keywords = extractKeywords(chunk.texto, 15);
  const complexity = classifyComplexity(chunk.texto, entities, config.complexityThreshold);
  const semanticState = await computeSemanticState(
    chunk.texto,
    entities,
    keywords,
    complexity,
    config,
  );

  if (semanticState.parseError !== null && logger) {
    logger.warn(
      {
        chunk_id: chunk.chunk_id,
        parse_error: semanticState.parseError,
        route: semanticState.route,
      },
      "metadata semantic extraction ended in fallback",
    );
  }

  const metadata = buildMetadataDocument(
    chunk.chunk_id,
    sha256(chunk.texto),
    entities,
    keywords,
    semanticState,
  );

  return {
    metadata,
    complexity,
    parsed: semanticState.parsed,
    raw_response: semanticState.rawResponse,
  };
}

export async function ensureMetadataEnrichedIndexes(db: Db): Promise<void> {
  const chunksCollection = db.collection<ChunkSemanticoDoc>("chunks_semanticos");
  await Promise.all([
    chunksCollection.createIndex(
      { "metadata_enriched.chunk_id": 1 },
      { unique: true, sparse: true, name: "uq_chunks_semanticos_metadata_chunk_id" },
    ),
    chunksCollection.createIndex(
      { "metadata_enriched.texto_hash": 1 },
      { sparse: true, name: "idx_chunks_semanticos_metadata_texto_hash" },
    ),
    chunksCollection.createIndex(
      { "metadata_enriched.entities.laws": 1 },
      { sparse: true, name: "idx_chunks_semanticos_metadata_entities_laws" },
    ),
    chunksCollection.createIndex(
      { "metadata_enriched.entities.boe_ids": 1 },
      { sparse: true, name: "idx_chunks_semanticos_metadata_entities_boe_ids" },
    ),
    chunksCollection.createIndex(
      { "metadata_enriched.scope_tags": 1 },
      { sparse: true, name: "idx_chunks_semanticos_metadata_scope_tags" },
    ),
    chunksCollection.createIndex(
      { "metadata_enriched.relevance_score": 1 },
      { sparse: true, name: "idx_chunks_semanticos_metadata_relevance_score" },
    ),
  ]);
}

export async function enrichChunk(
  db: Db,
  chunkId: string,
  logger: Pick<Logger, "warn">,
): Promise<EnrichChunkResult> {
  const chunksCollection = db.collection<ChunkSemanticoDoc>("chunks_semanticos");
  const chunk = await chunksCollection.findOne(
    { _id: chunkId },
    { projection: { _id: 1, texto: 1, texto_hash: 1, metadata_enriched: 1 } },
  );
  if (!chunk) {
    throw new Error(`Chunk not found for chunk_id=${chunkId}`);
  }
  const texto = typeof chunk.texto === "string" ? chunk.texto : "";
  const textoHash = sha256(texto);

  if (chunk.metadata_enriched?.texto_hash === textoHash) {
    return {
      chunk_id: chunkId,
      status: "skipped",
      texto_hash: textoHash,
      route: "local",
      quality_passed: true,
      warnings: [],
      attempts: 0,
      complexity: {
        complexity: "simple",
        score: 0,
        reasons: ["idempotent_skip_same_hash"],
      },
      parse_error: null,
    };
  }

  const computed = await computeEnrichedMetadata(
    { chunk_id: chunkId, texto },
    logger,
  );

  await chunksCollection.updateOne(
    { _id: chunkId },
    {
      $set: {
        metadata_enriched: computed.metadata,
        last_seen_at: new Date(),
      },
    },
  );

  return {
    chunk_id: chunkId,
    status: "enriched",
    texto_hash: computed.metadata.texto_hash,
    route: computed.metadata.extraction.route,
    quality_passed: computed.metadata.quality.passed,
    warnings: computed.metadata.quality.warnings,
    attempts: computed.metadata.extraction.attempts,
    complexity: computed.complexity,
    parse_error: computed.metadata.extraction.parse_error,
  };
}
