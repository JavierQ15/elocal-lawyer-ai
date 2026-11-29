import type { DeterministicEntities } from "./rules";

export type Complexity = "simple" | "complex";

export interface ComplexityResult {
  complexity: Complexity;
  score: number;
  reasons: string[];
}

const CONDITION_MARKERS = [
  "si",
  "cuando",
  "no obstante",
  "salvo",
  "siempre que",
];

function countWords(text: string): number {
  return text
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0).length;
}

function countOccurrences(text: string, marker: string): number {
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`\\b${escaped}\\b`, "gi");
  return [...text.matchAll(pattern)].length;
}

function clamp01(value: number): number {
  if (value <= 0) {
    return 0;
  }
  if (value >= 1) {
    return 1;
  }
  return value;
}

export function classifyComplexity(
  text: string,
  entities: DeterministicEntities,
  threshold = 0.6,
): ComplexityResult {
  const safeText = typeof text === "string" ? text : "";
  const lowered = safeText.toLowerCase();
  const reasons: string[] = [];
  let score = 0;

  const wordCount = countWords(safeText);
  if (wordCount > 450) {
    score += 0.35;
    reasons.push("word_count_gt_450");
  }
  if (wordCount > 650) {
    score += 0.1;
    reasons.push("word_count_gt_650");
  }

  const legalEntityCount = entities.laws.length + entities.articles.length;
  if (legalEntityCount > 4) {
    score += 0.2;
    reasons.push("many_law_article_refs");
  }

  const punctuationEnumerations = (safeText.match(/[;:]/g) ?? []).length;
  const numberedLists = (safeText.match(/(?:^|\n)\s*(?:\d+\.|[a-z]\))/gim) ?? []).length;
  if (punctuationEnumerations + numberedLists >= 6) {
    score += 0.15;
    reasons.push("long_enumerations");
  }

  const thresholdsCount =
    entities.percentages.length + entities.deadlines.length + entities.amounts.length;
  if (thresholdsCount >= 3) {
    score += 0.2;
    reasons.push("multiple_thresholds_deadlines");
  }

  const conditionCount = CONDITION_MARKERS.reduce(
    (acc, marker) => acc + countOccurrences(lowered, marker),
    0,
  );
  const conditionDensity = wordCount === 0 ? 0 : (conditionCount / wordCount) * 100;
  if (conditionDensity >= 2) {
    score += 0.2;
    reasons.push("high_condition_density");
  }

  const hasEla = entities.diseases.some((value) => value.toUpperCase() === "ELA");
  if (hasEla && thresholdsCount >= 2 && conditionDensity >= 1.5) {
    score += 0.05;
    reasons.push("ela_plus_thresholds_conditions");
  }

  const finalScore = clamp01(score);
  return {
    complexity: finalScore >= threshold ? "complex" : "simple",
    score: finalScore,
    reasons,
  };
}
