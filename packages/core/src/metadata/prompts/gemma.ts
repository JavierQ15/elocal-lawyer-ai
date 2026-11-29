import type { DeterministicEntities } from "../rules";

export type SemanticContentType =
  | "normativa"
  | "procedimiento"
  | "definicion"
  | "derecho"
  | "obligacion";

export const CONTENT_TYPE_ENUM: SemanticContentType[] = [
  "normativa",
  "procedimiento",
  "definicion",
  "derecho",
  "obligacion",
];

export const SCOPE_TAG_TAXONOMY = [
  "territorialidad_ceuta_melilla",
  "mecanismo_red",
  "discapacidad_grado",
  "incapacidad_gran_invalidez",
  "cotizacion_exenciones",
  "cuidado_menor_enfermedad_grave",
  "dependencia",
  "desempleo",
  "pension_jubilacion",
  "trabajadores_autonomos",
  "proteccion_social",
  "ERTE",
] as const;

export type ScopeTag = (typeof SCOPE_TAG_TAXONOMY)[number];

export interface GemmaPromptInput {
  text: string;
  entities: DeterministicEntities;
  keywords: string[];
}

function renderArray(values: string[]): string {
  if (values.length === 0) {
    return "[]";
  }

  return `[${values.map((value) => `"${value}"`).join(", ")}]`;
}

function buildSharedContext(input: GemmaPromptInput): string {
  const entityHints = [
    ...input.entities.laws,
    ...input.entities.articles,
    ...input.entities.organizations,
    ...input.entities.locations,
    ...input.entities.diseases,
    ...input.entities.person_roles,
    ...input.entities.boe_ids,
  ].slice(0, 12);

  const keywordHints = input.keywords.slice(0, 10);

  return [
    `TEXTO: """${input.text}"""`,
    `ENTITIES: ${renderArray(entityHints)}`,
    `KEYWORDS: ${renderArray(keywordHints)}`,
  ].join("\n");
}

export function buildGemmaPrompt(input: GemmaPromptInput): string {
  return [
    "Analiza texto legal espanol y responde SOLO JSON valido.",
    "Reglas:",
    "- topics y legal_concepts no pueden estar vacios salvo texto puramente administrativo.",
    "- si hay listas a), b), c) usa esos elementos como topics/conceptos concretos.",
    "- legal_concepts: 2-5 frases de 2-6 palabras; incluir plazos/porcentajes; NO leyes ni articulos.",
    "- topics: 3-5 frases de 2-4 palabras; NO terminos vacios como articulo/boe/disposicion.",
    `- content_type: ${CONTENT_TYPE_ENUM.join("|")}.`,
    `- scope_tags: maximo 2 de ${SCOPE_TAG_TAXONOMY.join(",")}.`,
    "- relevance_score: numero decimal entre 0.00 y 1.00",
    "",
    buildSharedContext(input),
    "",
    "Salida JSON (claves exactas):",
    '{"legal_concepts":["concepto juridico 1","concepto juridico 2"],"topics":["tema 1","tema 2","tema 3"],"content_type":"normativa","scope_tags":[],"relevance_score":0.72}',
  ].join("\n");
}

export function buildGemmaStrictRetryPrompt(input: GemmaPromptInput): string {
  return [
    "REINTENTO ESTRICTO: SOLO JSON valido sin texto adicional.",
    "Sin claves extra. Sin markdown. Sin comentarios.",
    "",
    buildGemmaPrompt(input),
  ].join("\n");
}
