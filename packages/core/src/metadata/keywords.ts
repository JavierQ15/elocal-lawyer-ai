const DIACRITICS_RE = /[\u0300-\u036f]/g;
const TOKEN_RE = /[a-zA-Z\u00c0-\u024f0-9%]+/g;

const LEGAL_STOPWORDS = new Set<string>([
  "a",
  "al",
  "ante",
  "art",
  "articulo",
  "articulos",
  "apartado",
  "apartados",
  "boe",
  "con",
  "contra",
  "de",
  "del",
  "derecho",
  "disposicion",
  "disposiciones",
  "el",
  "en",
  "entre",
  "es",
  "esta",
  "este",
  "ha",
  "hasta",
  "la",
  "las",
  "ley",
  "los",
  "no",
  "numero",
  "o",
  "para",
  "por",
  "que",
  "real",
  "se",
  "segun",
  "ser",
  "si",
  "sin",
  "sobre",
  "su",
  "sus",
  "un",
  "una",
  "y",
]);

function normalizeToken(value: string): string {
  return value
    .normalize("NFD")
    .replace(DIACRITICS_RE, "")
    .toLowerCase();
}

function shouldKeepToken(token: string): boolean {
  if (token.length < 3 && !/\d/.test(token)) {
    return false;
  }
  if (LEGAL_STOPWORDS.has(token)) {
    return false;
  }
  if (/^\d+$/.test(token)) {
    return false;
  }
  return true;
}

function scoreToken(baseTf: number, token: string): number {
  let score = baseTf;
  if (/\d/.test(token)) {
    score += 0.5;
  }
  if (token.includes("%")) {
    score += 0.3;
  }
  if (token.length >= 12) {
    score += 0.2;
  }
  return score;
}

export function extractKeywords(text: string, limit = 10): string[] {
  const safeText = typeof text === "string" ? text : "";
  const normalizedTokens = (safeText.match(TOKEN_RE) ?? [])
    .map((token) => normalizeToken(token))
    .filter((token) => token.length > 0)
    .filter((token) => shouldKeepToken(token));

  if (normalizedTokens.length === 0) {
    return [];
  }

  const unigramTf = new Map<string, number>();
  for (const token of normalizedTokens) {
    unigramTf.set(token, (unigramTf.get(token) ?? 0) + 1);
  }

  const bigramTf = new Map<string, number>();
  for (let index = 0; index < normalizedTokens.length - 1; index += 1) {
    const left = normalizedTokens[index];
    const right = normalizedTokens[index + 1];
    if (!left || !right) {
      continue;
    }
    const bigram = `${left} ${right}`;
    bigramTf.set(bigram, (bigramTf.get(bigram) ?? 0) + 1);
  }

  const scored = new Map<string, number>();

  for (const [token, tf] of unigramTf.entries()) {
    scored.set(token, scoreToken(tf, token));
  }

  for (const [bigram, tf] of bigramTf.entries()) {
    const boosted = tf * 1.8 + (scored.get(bigram.split(" ")[0] ?? "") ?? 0) * 0.1;
    scored.set(bigram, boosted);
  }

  return [...scored.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, limit)
    .map(([token]) => token);
}

export function getLegalStopwords(): string[] {
  return [...LEGAL_STOPWORDS];
}
