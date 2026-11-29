import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Schemas } from "@qdrant/js-client-rest";
import type { RagUnidadRecord } from "@boe/core/db/unidades";
import type { Embedder } from "@boe/core/embeddings";
import type { QdrantRagClient, RagSearchMode, RagVectorHit, RagVectorSearchOutput } from "@boe/core/qdrant";
import type { LlmChatClient } from "../llm/ollama";

export type RagScope = "ESTATAL" | "AUTONOMICO_MAS_ESTATAL";

const ESTATAL_TERRITORIO_CODIGO = "ES:STATE";
const DEFAULT_ANSWER_TOP_UNIDADES = 5;
const DEFAULT_ANSWER_MAX_UNIDAD_CHARS = 6000;
const DEFAULT_HYBRID_FETCH_MULTIPLIER = 3;
const MAX_HYBRID_FETCH_TOP_K = 50;
const CONTENT_TYPES = ["normativa", "procedimiento", "definicion", "derecho", "obligacion"] as const;
type HybridContentType = (typeof CONTENT_TYPES)[number];

type QueryIntent = "normativa_especifica" | "procedimiento" | "derecho" | "comparacion" | "general";

export interface ExpandedQuery {
  original: string;
  entities: {
    diseases: string[];
    laws: string[];
    keywords: string[];
  };
  intent: QueryIntent;
  filters: {
    must_contain_diseases: string[];
    preferred_content_types: HybridContentType[];
  };
}

export interface RagHybridConfig {
  enabled: boolean;
  rerank: boolean;
  queryExpansionEnabled: boolean;
  fetchMultiplier: number;
  debugMode: boolean;
}

interface QueryExpansionResult {
  expanded: ExpandedQuery;
  usedModel: boolean;
  error: string | null;
  timeMs: number;
}

interface HybridFilterDebug {
  must: Schemas["Condition"][];
  should: Schemas["Condition"][];
  must_not: Schemas["Condition"][];
}

interface RerankDebugResult {
  id_chunk: string;
  score_vectorial: number;
  score_reranked: number;
  boost_applied: {
    disease_match: number;
    keyword_match: number;
    relevance: number;
    intent_penalty: number;
  };
}

const optionalTrimmedStringSchema = z.preprocess(
  (value) => (typeof value === "string" && value.trim().length === 0 ? undefined : value),
  z.string().trim().optional(),
);

const booleanLikeSchema = z.preprocess((value) => {
  if (typeof value !== "string") {
    return value;
  }

  const normalized = value.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes") {
    return true;
  }
  if (normalized === "0" || normalized === "false" || normalized === "no" || normalized === "") {
    return false;
  }
  return value;
}, z.boolean());

const ragScopeSchema = z.enum(["ESTATAL", "AUTONOMICO_MAS_ESTATAL"]);

const ragSearchBodySchema = z
  .object({
    query: z.string().trim().min(3, "query must be at least 3 characters"),
    asOf: optionalTrimmedStringSchema,
    territorio: optionalTrimmedStringSchema,
    scope: ragScopeSchema.optional(),
    ccaaCodigo: optionalTrimmedStringSchema,
    mode: z.enum(["NORMATIVO", "VIGENCIA", "MIXTO"]).default("NORMATIVO"),
    topK: z.coerce.number().int().min(1).max(50).default(8),
    minScore: z.coerce.number().min(0).default(0),
    includePreambulo: booleanLikeSchema.default(false),
  })
  .superRefine((value, ctx) => {
    if (value.scope === "AUTONOMICO_MAS_ESTATAL" && !value.ccaaCodigo) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["ccaaCodigo"],
        message: "ccaaCodigo is required when scope is AUTONOMICO_MAS_ESTATAL",
      });
    }

    if (value.ccaaCodigo && !value.ccaaCodigo.startsWith("CCAA:")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["ccaaCodigo"],
        message: "ccaaCodigo must start with CCAA:",
      });
    }
  });

const unidadParamsSchema = z.object({
  id_unidad: z.string().trim().min(1, "id_unidad is required"),
});

export interface ParsedRagSearchRequest {
  query: string;
  asOf: Date;
  territorio?: string;
  scope?: RagScope;
  ccaaCodigo?: string;
  mode: RagSearchMode;
  topK: number;
  minScore: number;
  includePreambulo: boolean;
}

export interface RagUnidadStore {
  getUnidadesByIds(ids: string[]): Promise<RagUnidadRecord[]>;
  getUnidadById(idUnidad: string): Promise<RagUnidadRecord | null>;
}

export interface RagTerritorioStore {
  listAutonomicos(): Promise<
    Array<{
      codigo: string;
      nombre: string;
    }>
  >;
}

export interface RagRouteDependencies {
  embedder: Embedder;
  qdrant: QdrantRagClient;
  unidadStore?: RagUnidadStore;
  territorioStore?: RagTerritorioStore;
  answerModel?: LlmChatClient;
  queryExpansionModel?: LlmChatClient;
  answerTopUnidades?: number;
  answerMaxUnidadChars?: number;
  hybridConfig?: Partial<RagHybridConfig>;
  now?: () => Date;
}

interface ResolvedTerritorialFilter {
  territorio?: string;
  territorios?: string[];
}

interface RagSearchExecution {
  territorialFilter: ResolvedTerritorialFilter;
  embedTimeMs: number;
  searchOutput: RagVectorSearchOutput;
  finalResults: RagVectorHit[];
  hybridConfig: RagHybridConfig;
  expandedQuery: ExpandedQuery;
  queryExpansion: QueryExpansionResult;
  hybridFilter: HybridFilterDebug;
  rerankDebug: RerankDebugResult[];
  vectorQueryText: string;
}

interface RagSearchResultDto {
  id_chunk: string;
  score: number;
  score_vectorial?: number;
  text: string;
  meta: {
    id_unidad: string | null;
    id_norma: string | null;
    unidad_tipo: string | null;
    unidad_ref: string | null;
    titulo: string | null;
    territorio: {
      codigo: string | null;
      tipo: string | null;
      nombre: string | null;
    };
    fecha_vigencia_desde: string | null;
    fecha_vigencia_hasta: string | null;
    url_html_consolidada: string | null;
    url_eli: string | null;
    enriched?: {
      has_enriched_metadata: boolean;
      entities: {
        laws: string[];
        diseases: string[];
        organizations: string[];
      };
      topics: string[];
      keywords: string[];
      content_type: string | null;
      is_general: boolean | null;
      specific_conditions: string[];
      relevance_score: number | null;
    };
  };
  citation: {
    label: string;
    url: string;
    vigencia: {
      desde: string | null;
      hasta: string | null;
    };
  };
}

interface RagUsedCitationDto {
  id_chunk: string;
  id_unidad: string | null;
  id_norma: string | null;
  label: string;
  score: number;
  territorio: {
    codigo: string | null;
    tipo: string | null;
    nombre: string | null;
  };
  vigencia: {
    desde: string | null;
    hasta: string | null;
  };
  url_html_consolidada: string | null;
  url_eli: string | null;
  excerpt: string;
}

function toUtcDayStart(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function parseAsOfInput(asOf: string | undefined, nowProvider: () => Date): Date {
  if (!asOf || asOf.trim().length === 0) {
    return toUtcDayStart(nowProvider());
  }

  const normalized = asOf.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(normalized)) {
    return new Date(`${normalized}T00:00:00.000Z`);
  }

  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error("asOf must be a valid date");
  }

  return toUtcDayStart(parsed);
}

function dedupeTerritorios(values: string[]): string[] {
  return Array.from(
    new Set(
      values
        .map((item) => item.trim())
        .filter((item) => item.length > 0),
    ),
  );
}

export function resolveTerritorialFilter(input: ParsedRagSearchRequest): ResolvedTerritorialFilter {
  if (input.scope === "ESTATAL") {
    return { territorios: [ESTATAL_TERRITORIO_CODIGO] };
  }

  if (input.scope === "AUTONOMICO_MAS_ESTATAL") {
    return {
      territorios: dedupeTerritorios([ESTATAL_TERRITORIO_CODIGO, input.ccaaCodigo ?? ""]),
    };
  }

  if (input.territorio) {
    return { territorio: input.territorio };
  }

  return {};
}

function normalizeStringArray(values: unknown, maxItems = 20): string[] {
  if (!Array.isArray(values)) {
    return [];
  }

  const seen = new Set<string>();
  const output: string[] = [];

  for (const raw of values) {
    const value = typeof raw === "string" ? raw.trim() : String(raw ?? "").trim();
    if (value.length === 0) {
      continue;
    }
    const key = value.toLowerCase();
    if (seen.has(key)) {
      continue;
    }

    seen.add(key);
    output.push(value);
    if (output.length >= maxItems) {
      break;
    }
  }

  return output;
}

function normalizeHybridContentTypes(values: unknown): HybridContentType[] {
  const normalized = normalizeStringArray(values, CONTENT_TYPES.length).map((value) =>
    value.toLowerCase(),
  );
  return normalized.filter((value): value is HybridContentType =>
    CONTENT_TYPES.includes(value as HybridContentType),
  );
}

function inferIntentFromQuery(query: string): QueryIntent {
  const lowered = query.toLowerCase();
  if (/\bcompar(ar|acion)\b/i.test(lowered)) {
    return "comparacion";
  }
  if (/\bprocedimiento\b|\btramite\b|\bsolicitud\b|\bplazo\b/i.test(lowered)) {
    return "procedimiento";
  }
  if (/\bderecho(s)?\b|\btengo derecho\b|\bprestacion\b/i.test(lowered)) {
    return "derecho";
  }
  if (/\bley\b|\bart[íi]culo\b|\bdisposici[oó]n\b|\bnormativa\b/i.test(lowered)) {
    return "normativa_especifica";
  }
  return "general";
}

function inferPreferredContentTypes(intent: QueryIntent): HybridContentType[] {
  if (intent === "procedimiento") {
    return ["procedimiento"];
  }
  if (intent === "derecho") {
    return ["derecho", "normativa"];
  }
  if (intent === "normativa_especifica") {
    return ["normativa", "obligacion", "derecho"];
  }
  return [];
}

function inferDiseasesFromQuery(query: string): string[] {
  const diseases: string[] = [];
  const explicit = query.match(
    /\b(ELA|esclerosis lateral amiotr[oó]fica|alzheimer|parkinson|fibromialgia|esclerosis m[úu]ltiple|epoc)\b/gi,
  );
  if (explicit) {
    diseases.push(...explicit);
  }

  const acronyms = query.match(/\b[A-Z]{2,8}\b/g) ?? [];
  diseases.push(...acronyms);
  return normalizeStringArray(diseases, 10);
}

function inferLawsFromQuery(query: string): string[] {
  const laws: string[] = [];
  const normalizedMatches = query.match(/\bLey\s+\d+\/\d{4}\b/gi);
  if (normalizedMatches) {
    laws.push(...normalizedMatches);
  }
  const boeMatches = query.match(/\bBOE-[A-Z]-\d{4}-\d+\b/gi);
  if (boeMatches) {
    laws.push(...boeMatches);
  }
  return normalizeStringArray(laws, 10);
}

function inferKeywordsFromQuery(query: string): string[] {
  const tokens = query
    .toLowerCase()
    .match(/[a-záéíóúüñ0-9%]+/gi)
    ?.filter((token) => token.length >= 4) ?? [];
  return normalizeStringArray(tokens, 12);
}

function buildHeuristicExpandedQuery(query: string): ExpandedQuery {
  const diseases = inferDiseasesFromQuery(query);
  const intent = inferIntentFromQuery(query);
  return {
    original: query,
    entities: {
      diseases,
      laws: inferLawsFromQuery(query),
      keywords: inferKeywordsFromQuery(query),
    },
    intent,
    filters: {
      must_contain_diseases: [...diseases],
      preferred_content_types: inferPreferredContentTypes(intent),
    },
  };
}

function buildQueryExpansionPrompt(query: string): string {
  return [
    "Analiza esta pregunta de un usuario sobre legislacion espanola.",
    "",
    `PREGUNTA: "${query}"`,
    "",
    "Extrae:",
    "1) Entidades clave (enfermedades, leyes, conceptos).",
    "2) Intencion: normativa_especifica|procedimiento|derecho|comparacion|general.",
    "3) Filtros de retrieval: must_contain_diseases y preferred_content_types.",
    "",
    "Responde SOLO JSON valido con esta forma:",
    "{",
    '  "original": "...",',
    '  "entities": { "diseases": [], "laws": [], "keywords": [] },',
    '  "intent": "normativa_especifica|procedimiento|derecho|comparacion|general",',
    '  "filters": {',
    '    "must_contain_diseases": [],',
    '    "preferred_content_types": ["normativa|procedimiento|definicion|derecho|obligacion"]',
    "  }",
    "}",
  ].join("\n");
}

function parseJsonPayload(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    throw new Error("empty model response");
  }

  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    const first = trimmed.indexOf("{");
    const last = trimmed.lastIndexOf("}");
    if (first < 0 || last <= first) {
      throw new Error("JSON object not found in model response");
    }
    return JSON.parse(trimmed.slice(first, last + 1)) as unknown;
  }
}

function normalizeExpandedQuery(raw: unknown, originalQuery: string): ExpandedQuery {
  const fallback = buildHeuristicExpandedQuery(originalQuery);
  if (!raw || typeof raw !== "object") {
    return fallback;
  }

  const obj = raw as Record<string, unknown>;
  const intentValue = typeof obj.intent === "string" ? obj.intent.trim().toLowerCase() : "";
  const intent: QueryIntent =
    intentValue === "normativa_especifica" ||
    intentValue === "procedimiento" ||
    intentValue === "derecho" ||
    intentValue === "comparacion" ||
    intentValue === "general"
      ? intentValue
      : fallback.intent;

  const entities = (obj.entities ?? {}) as Record<string, unknown>;
  const filters = (obj.filters ?? {}) as Record<string, unknown>;
  const diseases = normalizeStringArray(entities.diseases, 10);

  return {
    original:
      typeof obj.original === "string" && obj.original.trim().length > 0
        ? obj.original.trim()
        : originalQuery,
    entities: {
      diseases,
      laws: normalizeStringArray(entities.laws, 10),
      keywords: normalizeStringArray(entities.keywords, 12),
    },
    intent,
    filters: {
      must_contain_diseases: normalizeStringArray(filters.must_contain_diseases, 10),
      preferred_content_types: normalizeHybridContentTypes(filters.preferred_content_types),
    },
  };
}

function resolveHybridConfig(input?: Partial<RagHybridConfig>): RagHybridConfig {
  return {
    enabled: input?.enabled ?? true,
    rerank: input?.rerank ?? true,
    queryExpansionEnabled: input?.queryExpansionEnabled ?? true,
    fetchMultiplier: Math.max(1, input?.fetchMultiplier ?? DEFAULT_HYBRID_FETCH_MULTIPLIER),
    debugMode: input?.debugMode ?? false,
  };
}

async function expandQuery(
  query: string,
  dependencies: RagRouteDependencies,
  hybridConfig: RagHybridConfig,
  logger: { warn: (payload: Record<string, unknown>, message: string) => void },
): Promise<QueryExpansionResult> {
  const startedAt = Date.now();
  const fallback = buildHeuristicExpandedQuery(query);

  if (!hybridConfig.enabled || !hybridConfig.queryExpansionEnabled || !dependencies.queryExpansionModel) {
    return {
      expanded: fallback,
      usedModel: false,
      error: null,
      timeMs: Date.now() - startedAt,
    };
  }

  try {
    const modelResponse = await dependencies.queryExpansionModel.complete([
      {
        role: "system",
        content:
          "Eres un analizador de consultas juridicas. Devuelve solo JSON valido para retrieval semantico.",
      },
      {
        role: "user",
        content: buildQueryExpansionPrompt(query),
      },
    ]);
    const parsed = parseJsonPayload(modelResponse);
    const expanded = normalizeExpandedQuery(parsed, query);
    if (expanded.filters.must_contain_diseases.length === 0 && expanded.entities.diseases.length > 0) {
      expanded.filters.must_contain_diseases = [...expanded.entities.diseases];
    }
    return {
      expanded,
      usedModel: true,
      error: null,
      timeMs: Date.now() - startedAt,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn({ error: message }, "query expansion failed; using heuristic fallback");
    return {
      expanded: fallback,
      usedModel: false,
      error: message,
      timeMs: Date.now() - startedAt,
    };
  }
}

function buildVectorQueryText(expanded: ExpandedQuery): string {
  const terms = normalizeStringArray(
    [
      expanded.original,
      ...expanded.entities.diseases,
      ...expanded.entities.laws,
      ...expanded.entities.keywords,
    ],
    24,
  );
  return terms.join(" ");
}

function buildHybridFilter(
  expanded: ExpandedQuery,
  hybridConfig: RagHybridConfig,
): HybridFilterDebug {
  if (!hybridConfig.enabled) {
    return {
      must: [],
      should: [],
      must_not: [],
    };
  }

  const must: Schemas["Condition"][] = [];
  const should: Schemas["Condition"][] = [
    {
      key: "relevance_score",
      range: { gte: 0.7 },
    },
    {
      key: "has_enriched_metadata",
      match: { value: true },
    },
  ];

  if (expanded.filters.must_contain_diseases.length > 0) {
    must.push({
      key: "entities_diseases",
      match: { any: expanded.filters.must_contain_diseases },
    });
  }

  if (expanded.filters.preferred_content_types.length > 0) {
    should.push({
      key: "content_type",
      match: { any: expanded.filters.preferred_content_types },
    });
  }

  return {
    must,
    should,
    must_not: [],
  };
}

function countMatches(candidates: string[], values: string[]): number {
  if (candidates.length === 0 || values.length === 0) {
    return 0;
  }

  const normalizedValues = values.map((value) => value.toLowerCase());
  let matches = 0;
  for (const candidate of candidates) {
    const normalized = candidate.toLowerCase();
    if (normalizedValues.includes(normalized)) {
      matches += 1;
    }
  }
  return matches;
}

function countTextMatches(candidates: string[], text: string): number {
  if (candidates.length === 0) {
    return 0;
  }
  const loweredText = text.toLowerCase();
  return candidates.filter((candidate) => loweredText.includes(candidate.toLowerCase())).length;
}

function rerankResults(
  hits: RagVectorHit[],
  expanded: ExpandedQuery,
  topK: number,
  enabled: boolean,
): { results: RagVectorHit[]; debug: RerankDebugResult[] } {
  if (!enabled) {
    const base = hits.slice(0, topK);
    return {
      results: base,
      debug: base.map((hit) => ({
        id_chunk: hit.idChunk,
        score_vectorial: hit.vectorScore,
        score_reranked: hit.score,
        boost_applied: {
          disease_match: 0,
          keyword_match: 0,
          relevance: hit.meta.enriched?.relevance_score ?? 0.5,
          intent_penalty: 1,
        },
      })),
    };
  }

  const reranked = hits.map((hit) => {
    let score = hit.score;

    const diseaseMatches =
      countMatches(expanded.entities.diseases, hit.meta.enriched?.entities.diseases ?? []) +
      countTextMatches(expanded.entities.diseases, hit.text);
    if (diseaseMatches > 0) {
      score *= 1 + diseaseMatches * 0.5;
    }

    const keywordMatches =
      countMatches(expanded.entities.keywords, hit.meta.enriched?.keywords ?? []) +
      countTextMatches(expanded.entities.keywords, hit.text);
    if (keywordMatches > 0) {
      score *= 1 + keywordMatches * 0.2;
    }

    const relevance = hit.meta.enriched?.relevance_score ?? 0.5;
    score *= 0.5 + relevance * 0.5;

    let intentPenalty = 1;
    if (
      expanded.intent === "normativa_especifica" &&
      expanded.filters.must_contain_diseases.length === 0 &&
      hit.meta.enriched?.is_general === true
    ) {
      intentPenalty = 0.3;
      score *= intentPenalty;
    }

    if (
      expanded.filters.preferred_content_types.length > 0 &&
      hit.meta.enriched?.content_type &&
      expanded.filters.preferred_content_types.includes(
        hit.meta.enriched.content_type as HybridContentType,
      )
    ) {
      score *= 1.1;
    }

    return {
      hit: { ...hit, score },
      debug: {
        id_chunk: hit.idChunk,
        score_vectorial: hit.vectorScore,
        score_reranked: score,
        boost_applied: {
          disease_match: diseaseMatches * 0.5,
          keyword_match: keywordMatches * 0.2,
          relevance,
          intent_penalty: intentPenalty,
        },
      } satisfies RerankDebugResult,
    };
  });

  reranked.sort((left, right) => right.hit.score - left.hit.score);
  const sliced = reranked.slice(0, topK);

  return {
    results: sliced.map((item) => item.hit),
    debug: sliced.map((item) => item.debug),
  };
}

function buildFiltersResponse(
  parsed: ParsedRagSearchRequest,
  territorialFilter: ResolvedTerritorialFilter,
): Record<string, unknown> {
  const filters: Record<string, unknown> = {};

  if (parsed.scope) {
    filters.scope = parsed.scope;
  }
  if (parsed.scope === "AUTONOMICO_MAS_ESTATAL" && parsed.ccaaCodigo) {
    filters.ccaaCodigo = parsed.ccaaCodigo;
  }
  if (territorialFilter.territorios && territorialFilter.territorios.length > 0) {
    filters.territorios = territorialFilter.territorios;
  } else if (territorialFilter.territorio) {
    filters.territorio = territorialFilter.territorio;
  }

  return filters;
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars)}...`;
}

function looksLikeCurrentEventQuery(query: string): boolean {
  return /\b(hoy|ayer|actualidad|noticia|accidente|ultima hora|última hora|reciente|tras)\b/i.test(query);
}

function buildCitation(hit: RagVectorHit): { label: string; url: string; vigencia: { desde: string | null; hasta: string | null } } {
  const idNorma = hit.meta.id_norma ?? "NORMA";
  const unidadLabel = hit.meta.unidad_ref ?? hit.meta.unidad_tipo ?? "SIN_REF";
  const vigenciaDesde = hit.meta.fecha_vigencia_desde;
  const vigenciaLabel = vigenciaDesde
    ? `vigente desde ${vigenciaDesde.slice(0, 10)}`
    : "vigencia no disponible";
  const url = hit.meta.url_html_consolidada ?? hit.meta.url_eli ?? "";

  return {
    label: `${idNorma} - ${unidadLabel} (${vigenciaLabel})`,
    url,
    vigencia: {
      desde: hit.meta.fecha_vigencia_desde,
      hasta: hit.meta.fecha_vigencia_hasta,
    },
  };
}

function mapHitToSearchResult(hit: RagVectorHit): RagSearchResultDto {
  return {
    id_chunk: hit.idChunk,
    score: hit.score,
    score_vectorial: hit.vectorScore,
    text: hit.text,
    meta: {
      id_unidad: hit.meta.id_unidad,
      id_norma: hit.meta.id_norma,
      unidad_tipo: hit.meta.unidad_tipo,
      unidad_ref: hit.meta.unidad_ref,
      titulo: hit.meta.titulo,
      territorio: hit.meta.territorio,
      fecha_vigencia_desde: hit.meta.fecha_vigencia_desde,
      fecha_vigencia_hasta: hit.meta.fecha_vigencia_hasta,
      url_html_consolidada: hit.meta.url_html_consolidada,
      url_eli: hit.meta.url_eli,
      enriched: hit.meta.enriched ?? undefined,
    },
    citation: buildCitation(hit),
  };
}

function mapHitToUsedCitation(hit: RagVectorHit): RagUsedCitationDto {
  const citation = buildCitation(hit);
  return {
    id_chunk: hit.idChunk,
    id_unidad: hit.meta.id_unidad,
    id_norma: hit.meta.id_norma,
    label: citation.label,
    score: hit.score,
    territorio: hit.meta.territorio,
    vigencia: citation.vigencia,
    url_html_consolidada: hit.meta.url_html_consolidada,
    url_eli: hit.meta.url_eli,
    excerpt: truncateText(normalizeWhitespace(hit.text), 500),
  };
}

function collectTopUnidadIds(hits: RagVectorHit[], limit: number): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();

  for (const hit of hits) {
    const idUnidad = hit.meta.id_unidad?.trim();
    if (!idUnidad || seen.has(idUnidad)) {
      continue;
    }
    seen.add(idUnidad);
    ids.push(idUnidad);
    if (ids.length >= limit) {
      break;
    }
  }

  return ids;
}

function buildAnswerSystemPrompt(): string {
  return [
    "Eres un asistente juridico experto en normativa BOE.",
    "Reglas obligatorias:",
    "1) Responde solo con informacion soportada por el contexto proporcionado.",
    "2) No inventes hechos, fechas, medidas ni autoridades no presentes en el contexto.",
    "3) Cita explicitamente normas/unidades en formato (ID_NORMA, UNIDAD_REF).",
    "4) Si la pregunta es de actualidad o de un suceso concreto no verificable en el contexto, dilo con claridad y redirige al marco normativo disponible.",
    "5) Cierra siempre con un bloque titulado 'Citas' en bullets.",
    "6) Escribe en espanol formal y claro.",
  ].join("\n");
}

function buildAnswerUserPrompt(input: {
  parsed: ParsedRagSearchRequest;
  hits: RagVectorHit[];
  hydratedUnidades: RagUnidadRecord[];
  eventLikeQuery: boolean;
  maxUnidadChars: number;
}): string {
  const unidadesById = new Map(input.hydratedUnidades.map((unidad) => [unidad.id_unidad, unidad]));

  const retrievalEvidence = input.hits
    .slice(0, 8)
    .map((hit, index) => {
      const norm = hit.meta.id_norma ?? "NORMA";
      const unidadRef = hit.meta.unidad_ref ?? hit.meta.unidad_tipo ?? "SIN_REF";
      const territorio = hit.meta.territorio.codigo ?? "SIN_TERRITORIO";
      return [
        `[E${index + 1}] ${norm} - ${unidadRef} - score=${hit.score.toFixed(3)} - territorio=${territorio}`,
        `Extracto: ${truncateText(normalizeWhitespace(hit.text), 700)}`,
      ].join("\n");
    })
    .join("\n\n");

  const contextUnidades = collectTopUnidadIds(input.hits, input.hydratedUnidades.length || DEFAULT_ANSWER_TOP_UNIDADES)
    .map((idUnidad, index) => {
      const hydrated = unidadesById.get(idUnidad);
      if (hydrated) {
        const vigenciaHasta = hydrated.fecha_vigencia_hasta
          ? hydrated.fecha_vigencia_hasta.toISOString().slice(0, 10)
          : "vigente";
        return [
          `[U${index + 1}] id_unidad=${hydrated.id_unidad}`,
          `Norma: ${hydrated.id_norma}`,
          `Unidad: ${hydrated.unidad_ref} (${hydrated.unidad_tipo})`,
          `Vigencia: desde ${hydrated.fecha_vigencia_desde?.toISOString().slice(0, 10) ?? "N/D"} hasta ${vigenciaHasta}`,
          `Territorio: ${hydrated.territorio.nombre} (${hydrated.territorio.codigo})`,
          `Texto completo unidad:`,
          truncateText(hydrated.texto_plano, input.maxUnidadChars),
        ].join("\n");
      }

      const hit = input.hits.find((candidate) => candidate.meta.id_unidad === idUnidad);
      if (!hit) {
        return "";
      }

      return [
        `[U${index + 1}] id_unidad=${idUnidad}`,
        `Norma: ${hit.meta.id_norma ?? "NORMA"}`,
        `Unidad: ${hit.meta.unidad_ref ?? hit.meta.unidad_tipo ?? "SIN_REF"}`,
        "No se encontro la unidad completa en Mongo, usa solo este extracto como soporte:",
        truncateText(normalizeWhitespace(hit.text), input.maxUnidadChars),
      ].join("\n");
    })
    .filter((chunk) => chunk.length > 0)
    .join("\n\n---\n\n");

  const guidanceForEvent = input.eventLikeQuery
    ? "La consulta parece ligada a un suceso de actualidad. Debes aclarar que no puedes confirmar hechos noticiosos y limitarte al marco normativo recuperado."
    : "Si falta soporte textual para una afirmacion, di explicitamente que no consta en el contexto.";

  return [
    `Consulta: ${input.parsed.query}`,
    `As-of: ${input.parsed.asOf.toISOString().slice(0, 10)}`,
    `Modo retrieval: ${input.parsed.mode}`,
    guidanceForEvent,
    "",
    "Evidencia recuperada (chunks):",
    retrievalEvidence || "Sin evidencia recuperada.",
    "",
    "Contexto principal (unidades completas):",
    contextUnidades || "Sin unidades completas disponibles.",
    "",
    "Instruccion final: responde de forma util y prudente, citando explicitamente normas y unidades.",
  ].join("\n");
}

function buildFallbackAnswer(query: string, hits: RagVectorHit[], eventLike: boolean, llmError: string): string {
  const top = hits.slice(0, 3);
  const intro = eventLike
    ? "No puedo confirmar hechos de actualidad con este corpus; solo puedo aportar marco normativo aplicable."
    : "No fue posible generar redaccion con el modelo, pero si puedo devolverte las referencias recuperadas.";

  const referencias = top
    .map((hit) => `- (${hit.meta.id_norma ?? "NORMA"}, ${hit.meta.unidad_ref ?? hit.meta.unidad_tipo ?? "SIN_REF"})`)
    .join("\n");

  return [
    `${intro} Consulta: "${query}".`,
    "",
    "Referencias disponibles:",
    referencias || "- Sin referencias recuperadas.",
    "",
    `Nota tecnica: fallo del modelo (${llmError}).`,
  ].join("\n");
}

export function parseRagSearchRequest(
  input: unknown,
  nowProvider: () => Date = () => new Date(),
): ParsedRagSearchRequest {
  const body = ragSearchBodySchema.parse(input);
  const asOf = parseAsOfInput(body.asOf, nowProvider);

  return {
    query: body.query,
    asOf,
    territorio: body.territorio,
    scope: body.scope,
    ccaaCodigo: body.ccaaCodigo,
    mode: body.mode,
    topK: body.topK,
    minScore: body.minScore,
    includePreambulo: body.includePreambulo,
  };
}

async function runSearchExecution(
  parsed: ParsedRagSearchRequest,
  dependencies: RagRouteDependencies,
  logger: { warn: (payload: Record<string, unknown>, message: string) => void },
): Promise<RagSearchExecution> {
  const hybridConfig = resolveHybridConfig(dependencies.hybridConfig);
  const territorialFilter = resolveTerritorialFilter(parsed);
  const queryExpansion = await expandQuery(parsed.query, dependencies, hybridConfig, logger);
  const expandedQuery = queryExpansion.expanded;
  const hybridFilter = buildHybridFilter(expandedQuery, hybridConfig);
  const vectorQueryText = buildVectorQueryText(expandedQuery);
  const retrievalTopK = hybridConfig.enabled
    ? Math.min(MAX_HYBRID_FETCH_TOP_K, Math.max(parsed.topK, parsed.topK * hybridConfig.fetchMultiplier))
    : parsed.topK;

  const embedStartedAt = Date.now();
  const vector = await dependencies.embedder.embed(vectorQueryText);
  const embedTimeMs = Date.now() - embedStartedAt;

  const searchOutput = await dependencies.qdrant.search({
    vector,
    asOfMs: parsed.asOf.getTime(),
    territorio: territorialFilter.territorio,
    territorios: territorialFilter.territorios,
    mode: parsed.mode,
    topK: retrievalTopK,
    minScore: parsed.minScore,
    includePreambulo: parsed.includePreambulo,
    extraMust: hybridFilter.must,
    extraShould: hybridFilter.should,
    extraMustNot: hybridFilter.must_not,
  });

  const reranked = rerankResults(
    searchOutput.results,
    expandedQuery,
    parsed.topK,
    hybridConfig.enabled && hybridConfig.rerank,
  );

  return {
    territorialFilter,
    embedTimeMs,
    searchOutput,
    finalResults: reranked.results,
    hybridConfig,
    expandedQuery,
    queryExpansion,
    hybridFilter,
    rerankDebug: reranked.debug,
    vectorQueryText,
  };
}

export async function registerRagRoutes(
  app: FastifyInstance,
  dependencies: RagRouteDependencies,
): Promise<void> {
  const nowProvider = dependencies.now ?? (() => new Date());

  app.get("/rag/catalog/ccaa", async (request, reply) => {
    if (!dependencies.territorioStore) {
      return reply.status(503).send({
        error: "RAG_CCAA_CATALOG_NOT_READY",
        message: "territorioStore dependency is not configured",
      });
    }

    try {
      const items = await dependencies.territorioStore.listAutonomicos();
      return reply.send({ items });
    } catch (error) {
      request.log.error({ err: error }, "rag-catalog-ccaa failed");
      return reply.status(500).send({
        error: "RAG_CCAA_CATALOG_ERROR",
      });
    }
  });

  app.post("/rag/search", async (request, reply) => {
    let parsed: ParsedRagSearchRequest;
    try {
      parsed = parseRagSearchRequest(request.body, nowProvider);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return reply.status(400).send({
        error: "Invalid request",
        message,
      });
    }

    try {
      const execution = await runSearchExecution(parsed, dependencies, {
        warn: (payload, message) => request.log.warn(payload, message),
      });

      const response: Record<string, unknown> = {
        query: parsed.query,
        asOf: parsed.asOf.toISOString(),
        mode: parsed.mode,
        filters: buildFiltersResponse(parsed, execution.territorialFilter),
        results: execution.finalResults.map(mapHitToSearchResult),
        stats: {
          topK: parsed.topK,
          returned: execution.finalResults.length,
          retrievedCandidates: execution.searchOutput.results.length,
          qdrantTimeMs: execution.searchOutput.qdrantTimeMs,
          embedTimeMs: execution.embedTimeMs,
          queryExpansionTimeMs: execution.queryExpansion.timeMs,
          queryExpansionUsedModel: execution.queryExpansion.usedModel,
          rerankApplied: execution.hybridConfig.enabled && execution.hybridConfig.rerank,
        },
      };

      if (execution.hybridConfig.debugMode) {
        response.debug = {
          query: {
            original: parsed.query,
            vectorQueryText: execution.vectorQueryText,
            expanded: execution.expandedQuery,
            expansionError: execution.queryExpansion.error,
            filters_applied: execution.hybridFilter,
          },
          results: execution.rerankDebug,
        };
      }

      return reply.send(response);
    } catch (error) {
      request.log.error({ err: error }, "rag-search failed");
      return reply.status(500).send({
        error: "RAG_SEARCH_ERROR",
      });
    }
  });

  app.post("/rag/answer", async (request, reply) => {
    if (!dependencies.unidadStore || !dependencies.answerModel) {
      return reply.status(503).send({
        error: "RAG_ANSWER_NOT_READY",
        message: "answerModel/unidadStore dependencies are not configured",
      });
    }

    let parsed: ParsedRagSearchRequest;
    try {
      parsed = parseRagSearchRequest(request.body, nowProvider);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return reply.status(400).send({
        error: "Invalid request",
        message,
      });
    }

    try {
      const execution = await runSearchExecution(parsed, dependencies, {
        warn: (payload, message) => request.log.warn(payload, message),
      });
      const answerTopUnidades = Math.max(1, dependencies.answerTopUnidades ?? DEFAULT_ANSWER_TOP_UNIDADES);
      const answerMaxUnidadChars = Math.max(
        500,
        dependencies.answerMaxUnidadChars ?? DEFAULT_ANSWER_MAX_UNIDAD_CHARS,
      );

      const topUnidadIds = collectTopUnidadIds(execution.finalResults, answerTopUnidades);
      const hydratedUnidades = await dependencies.unidadStore.getUnidadesByIds(topUnidadIds);
      const eventLikeQuery = looksLikeCurrentEventQuery(parsed.query);

      const systemPrompt = buildAnswerSystemPrompt();
      const userPrompt = buildAnswerUserPrompt({
        parsed,
        hits: execution.finalResults,
        hydratedUnidades,
        eventLikeQuery,
        maxUnidadChars: answerMaxUnidadChars,
      });

      const llmStartedAt = Date.now();
      let llmError: string | null = null;
      let answer: string;

      try {
        answer = await dependencies.answerModel.complete([
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ]);
      } catch (error) {
        llmError = error instanceof Error ? error.message : String(error);
        request.log.error({ err: llmError }, "rag-answer llm failed; using fallback");
        answer = buildFallbackAnswer(parsed.query, execution.searchOutput.results, eventLikeQuery, llmError);
      }

      const llmTimeMs = Date.now() - llmStartedAt;

      return reply.send({
        query: parsed.query,
        asOf: parsed.asOf.toISOString(),
        mode: parsed.mode,
        filters: buildFiltersResponse(parsed, execution.territorialFilter),
        answer,
        usedCitations: execution.finalResults.map(mapHitToUsedCitation),
        stats: {
          topK: parsed.topK,
          returned: execution.finalResults.length,
          retrievedCandidates: execution.searchOutput.results.length,
          qdrantTimeMs: execution.searchOutput.qdrantTimeMs,
          embedTimeMs: execution.embedTimeMs,
          queryExpansionTimeMs: execution.queryExpansion.timeMs,
          queryExpansionUsedModel: execution.queryExpansion.usedModel,
          llmTimeMs,
          hydratedUnidades: hydratedUnidades.length,
        },
        debug: {
          llmFallback: llmError !== null,
          llmError,
          queryExpansion: {
            expanded: execution.expandedQuery,
            vectorQueryText: execution.vectorQueryText,
            error: execution.queryExpansion.error,
          },
          hybridFilter: execution.hybridFilter,
          rerank: execution.rerankDebug,
          retrieved: execution.finalResults.map((hit) => ({
            id_chunk: hit.idChunk,
            id_unidad: hit.meta.id_unidad,
            score: hit.score,
            score_vectorial: hit.vectorScore,
            id_norma: hit.meta.id_norma,
            unidad_ref: hit.meta.unidad_ref,
          })),
        },
      });
    } catch (error) {
      request.log.error({ err: error }, "rag-answer failed");
      return reply.status(500).send({
        error: "RAG_ANSWER_ERROR",
      });
    }
  });

  app.get("/rag/unidad/:id_unidad", async (request, reply) => {
    if (!dependencies.unidadStore) {
      return reply.status(503).send({
        error: "RAG_UNIDAD_NOT_READY",
        message: "unidadStore dependency is not configured",
      });
    }

    let params: { id_unidad: string };
    try {
      params = unidadParamsSchema.parse(request.params);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return reply.status(400).send({
        error: "Invalid params",
        message,
      });
    }

    try {
      const unidad = await dependencies.unidadStore.getUnidadById(params.id_unidad);
      if (!unidad) {
        return reply.status(404).send({
          error: "UNIDAD_NOT_FOUND",
        });
      }

      return reply.send({
        id_unidad: unidad.id_unidad,
        id_norma: unidad.id_norma,
        unidad_tipo: unidad.unidad_tipo,
        unidad_ref: unidad.unidad_ref,
        titulo: unidad.titulo,
        texto_plano: unidad.texto_plano,
        territorio: unidad.territorio,
        fecha_vigencia_desde: unidad.fecha_vigencia_desde?.toISOString() ?? null,
        fecha_vigencia_hasta: unidad.fecha_vigencia_hasta?.toISOString() ?? null,
        url_html_consolidada: unidad.url_html_consolidada,
        url_eli: unidad.url_eli,
      });
    } catch (error) {
      request.log.error({ err: error }, "rag-unidad failed");
      return reply.status(500).send({
        error: "RAG_UNIDAD_ERROR",
      });
    }
  });
}
