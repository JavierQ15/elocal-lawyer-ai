import {
  CONTENT_TYPE_ENUM,
  SCOPE_TAG_TAXONOMY,
  type GemmaPromptInput,
} from "./gemma";

function renderArray(values: string[]): string {
  if (values.length === 0) {
    return "[]";
  }
  return `[${values.map((value) => `"${value}"`).join(", ")}]`;
}

export function buildGptPrompt(input: GemmaPromptInput): string {
  const entityHints = [
    ...input.entities.laws,
    ...input.entities.articles,
    ...input.entities.organizations,
    ...input.entities.locations,
    ...input.entities.diseases,
    ...input.entities.person_roles,
    ...input.entities.boe_ids,
  ];

  return [
    "Analiza el texto legal y devuelve SOLO JSON valido.",
    "No incluyas markdown ni explicaciones.",
    "",
    "Objetivo:",
    "- topics: ideas principales accionables (3-5, 2-6 palabras cada uno).",
    "- legal_concepts: conceptos juridicos concretos (2-6).",
    `- content_type: ${CONTENT_TYPE_ENUM.join(" | ")}.`,
    `- scope_tags: maximo 2 de taxonomia cerrada (${SCOPE_TAG_TAXONOMY.join(", ")}).`,
    "- relevance_score: 0..1.",
    "",
    "Contexto de apoyo (rules, no inventar hechos):",
    `entities: ${renderArray(entityHints)}`,
    `keywords: ${renderArray(input.keywords)}`,
    "",
    `Texto: """${input.text}"""`,
    "",
    "Ejemplo valido:",
    '{"topics":["prestacion economica por cuidado","requisitos de acceso"],"legal_concepts":["plazo maximo de resolucion","porcentaje de base reguladora"],"content_type":"procedimiento","scope_tags":["proteccion_social"],"relevance_score":0.82}',
    "",
    "Salida obligatoria con este esquema:",
    "{",
    '  "topics": ["string"],',
    '  "legal_concepts": ["string"],',
    '  "content_type": "string",',
    '  "scope_tags": ["string"],',
    '  "relevance_score": 0.0',
    "}",
  ].join("\n");
}
