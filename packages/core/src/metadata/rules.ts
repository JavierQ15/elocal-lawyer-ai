export interface DeterministicEntities {
  laws: string[];
  articles: string[];
  organizations: string[];
  locations: string[];
  diseases: string[];
  person_roles: string[];
  boe_ids: string[];
  percentages: string[];
  deadlines: string[];
  amounts: string[];
}

interface DictionaryEntry {
  canonical: string;
  patterns: RegExp[];
}

const SPACE_RE = /\s+/g;
const EDGE_PUNCT_RE = /^[,;:.]+|[,;:.]+$/g;
const DIACRITICS_RE = /[\u0300-\u036f]/g;

const BOE_ID_RE = /\bBOE-A-\d{4}-\d+\b/gi;
const LAWS_RE =
  /\b(?:Ley\s+Organica|Ley\s+Org[a\u00e1]nica|Ley|Real\s+Decreto(?:\s*-\s*|\s+)ley|Real\s+Decreto|Decreto\s+Legislativo|RDL)\s+\d+\/\d{4}\b/gi;
const ARTICLES_RE = /\b(?:art(?:[i\u00ed]culo|\.)\s*\d+[a-z]?(?:\.\d+)?)\b/gi;
const DISPOSITIONS_RE =
  /\bdisposici[o\u00f3]n(?:es)?\s+(?:adicional(?:es)?|final(?:es)?|transitoria(?:s)?|derogatoria(?:s)?)\s+(?:unica|u(?:n|\u00f1)ica|primera|segunda|tercera|cuarta|quinta|sexta|septima|s[e\u00e9]ptima|octava|novena|decima|d[e\u00e9]cima|undecima|und[e\u00e9]cima|duodecima|duod[e\u00e9]cima|[ivxlcdm]+|\d+(?:\.\s*[a-z])?)\b/gi;
const PERCENTAGES_RE = /\b(\d+(?:[.,]\d+)?)\s*(?:%|por\s+ciento|por\s+100)(?=\b|[^\w])/gi;
const DEADLINES_RE = /\b(\d+)\s+(d[i\u00ed]as?|mes(?:es)?|a(?:n|\u00f1)os?|semanas?)(\s+h[a\u00e1]biles)?\b/gi;
const DEADLINE_PHRASE_RE =
  /\bplazo\s+(?:m[a\u00e1]ximo\s+)?(?:de\s+)?(\d+)\s+(d[i\u00ed]as?|mes(?:es)?|a(?:n|\u00f1)os?|semanas?)(\s+h[a\u00e1]biles)?\b/gi;
const AMOUNTS_RE = /\b\d[\d.,]*\s*(?:€|euros?)\b/gi;
const AMOUNTS_PHRASE_RE = /\b(?:salario|base)\s+m[i\u00ed]nimo\s+interprofesional\b/gi;

const ORGANIZATIONS: DictionaryEntry[] = [
  {
    canonical: "Seguridad Social",
    patterns: [/\bseguridad\s+social\b/i, /\bsistema\s+de\s+seguridad\s+social\b/i],
  },
  {
    canonical: "INSS",
    patterns: [/\bINSS\b/i, /\binstituto\s+nacional\s+de\s+la\s+seguridad\s+social\b/i],
  },
  {
    canonical: "TGSS",
    patterns: [/\bTGSS\b/i, /\btesorer[iÃ­]a\s+general\s+de\s+la\s+seguridad\s+social\b/i],
  },
  {
    canonical: "SEPE",
    patterns: [/\bSEPE\b/i, /\bservicio\s+publico\s+de\s+empleo\s+estatal\b/i],
  },
  {
    canonical: "FOGASA",
    patterns: [/\bFOGASA\b/i, /\bfondo\s+de\s+garant[iÃ­]a\s+salarial\b/i],
  },
  {
    canonical: "Agencia Tributaria",
    patterns: [/\bAEAT\b/i, /\bagencia\s+tributaria\b/i, /\bhacienda\b/i],
  },
  {
    canonical: "ITSS",
    patterns: [/\bITSS\b/i, /\binspecci[oÃ³]n\s+de\s+trabajo\s+y\s+seguridad\s+social\b/i],
  },
];

const LOCATIONS: DictionaryEntry[] = [
  { canonical: "Ceuta", patterns: [/\bceuta\b/i] },
  { canonical: "Melilla", patterns: [/\bmelilla\b/i] },
  { canonical: "Andalucia", patterns: [/\bandaluc[iÃ­]a\b/i] },
  { canonical: "Aragon", patterns: [/\barag[oÃ³]n\b/i] },
  { canonical: "Asturias", patterns: [/\basturias\b/i] },
  { canonical: "Illes Balears", patterns: [/\billes\s+balears\b/i, /\bbaleares\b/i] },
  { canonical: "Canarias", patterns: [/\bcanarias\b/i] },
  { canonical: "Cantabria", patterns: [/\bcantabria\b/i] },
  {
    canonical: "Castilla y Leon",
    patterns: [/\bcastilla\s+y\s+le[oÃ³]n\b/i],
  },
  {
    canonical: "Castilla-La Mancha",
    patterns: [/\bcastilla\s*-\s*la\s+mancha\b/i, /\bcastilla\s+la\s+mancha\b/i],
  },
  { canonical: "Cataluna", patterns: [/\bcatalu(?:n|Ã±)a\b/i] },
  {
    canonical: "Comunidad de Madrid",
    patterns: [/\bcomunidad\s+de\s+madrid\b/i, /\bmadrid\b/i],
  },
  {
    canonical: "Comunitat Valenciana",
    patterns: [/\bcomunitat\s+valenciana\b/i, /\bcomunidad\s+valenciana\b/i],
  },
  { canonical: "Extremadura", patterns: [/\bextremadura\b/i] },
  { canonical: "Galicia", patterns: [/\bgalicia\b/i] },
  { canonical: "La Rioja", patterns: [/\bla\s+rioja\b/i] },
  { canonical: "Murcia", patterns: [/\bmurcia\b/i, /\bregion\s+de\s+murcia\b/i] },
  { canonical: "Navarra", patterns: [/\bnavarra\b/i, /\bcomunidad\s+foral\s+de\s+navarra\b/i] },
  { canonical: "Pais Vasco", patterns: [/\bpais\s+vasco\b/i, /\beuskadi\b/i] },
];

const DISEASES: DictionaryEntry[] = [
  {
    canonical: "ELA",
    patterns: [/\bELA\b/i, /\besclerosis\s+lateral\s+amiotrofica\b/i],
  },
  {
    canonical: "Esclerosis multiple",
    patterns: [/\besclerosis\s+multiple\b/i],
  },
  {
    canonical: "Parkinson",
    patterns: [/\bparkinson\b/i, /\benfermedad\s+de\s+parkinson\b/i],
  },
  {
    canonical: "Alzheimer",
    patterns: [/\balzheimer\b/i, /\benfermedad\s+de\s+alzheimer\b/i],
  },
  {
    canonical: "Cancer",
    patterns: [/\bcancer\b/i],
  },
  {
    canonical: "VIH",
    patterns: [/\bVIH\b/i, /\bsida\b/i],
  },
  {
    canonical: "EPOC",
    patterns: [/\bEPOC\b/i, /\benfermedad\s+pulmonar\s+obstructiva\s+cronica\b/i],
  },
];

const PERSON_ROLES: DictionaryEntry[] = [
  { canonical: "trabajador", patterns: [/\btrabajador(?:es|a|as)?\b/i] },
  { canonical: "pensionista", patterns: [/\bpensionista(?:s)?\b/i] },
  { canonical: "cuidador", patterns: [/\bcuidador(?:es|a|as)?\b/i] },
  { canonical: "autonomo", patterns: [/\bautonom(?:o|a|os|as)\b/i] },
  { canonical: "menor", patterns: [/\bmenor(?:es)?\b/i] },
  { canonical: "beneficiario", patterns: [/\bbeneficiari(?:o|a|os|as)\b/i] },
  { canonical: "solicitante", patterns: [/\bsolicitante(?:s)?\b/i] },
  { canonical: "desempleado", patterns: [/\bdesemplead(?:o|a|os|as)\b/i] },
  {
    canonical: "persona con discapacidad",
    patterns: [/\bpersonas?\s+con\s+discapacidad\b/i],
  },
];

function collapseSpaces(value: string): string {
  return value.replace(SPACE_RE, " ").trim();
}

function sanitizeToken(value: string): string {
  return collapseSpaces(value).replace(EDGE_PUNCT_RE, "").trim();
}

function normalizeKey(value: string): string {
  return sanitizeToken(value)
    .normalize("NFD")
    .replace(DIACRITICS_RE, "")
    .toLowerCase();
}

function dedupeCaseInsensitive(values: string[]): string[] {
  const seen = new Set<string>();
  const output: string[] = [];

  for (const value of values) {
    const candidate = sanitizeToken(value);
    if (candidate.length === 0) {
      continue;
    }

    const key = normalizeKey(candidate);
    if (key.length === 0 || seen.has(key)) {
      continue;
    }

    seen.add(key);
    output.push(candidate);
  }

  return output;
}

function collectMatches(
  text: string,
  regex: RegExp,
  transform?: (value: string) => string,
): string[] {
  const withGlobal = regex.flags.includes("g")
    ? new RegExp(regex.source, regex.flags)
    : new RegExp(regex.source, `${regex.flags}g`);
  const output: string[] = [];

  for (const match of text.matchAll(withGlobal)) {
    const fullMatch = match[0] ?? "";
    if (fullMatch.length === 0) {
      continue;
    }
    output.push(transform ? transform(fullMatch) : fullMatch);
  }

  return dedupeCaseInsensitive(output);
}

function collectCapturedMatches(
  text: string,
  regex: RegExp,
  transform: (match: RegExpMatchArray) => string | null,
): string[] {
  const withGlobal = regex.flags.includes("g")
    ? new RegExp(regex.source, regex.flags)
    : new RegExp(regex.source, `${regex.flags}g`);
  const output: string[] = [];

  for (const match of text.matchAll(withGlobal)) {
    const transformed = transform(match);
    if (!transformed) {
      continue;
    }
    output.push(transformed);
  }

  return dedupeCaseInsensitive(output);
}

function normalizePercentageNumber(value: string): string | null {
  const numeric = Number.parseFloat(value.replace(",", "."));
  if (!Number.isFinite(numeric)) {
    return null;
  }
  return Number.isInteger(numeric) ? String(numeric) : String(numeric);
}

function normalizeDeadlineUnit(unit: string): string {
  return unit.toLowerCase().normalize("NFD").replace(DIACRITICS_RE, "");
}

function extractFromDictionary(text: string, dictionary: DictionaryEntry[]): string[] {
  const output: string[] = [];
  for (const entry of dictionary) {
    if (entry.patterns.some((pattern) => pattern.test(text))) {
      output.push(entry.canonical);
    }
  }

  return dedupeCaseInsensitive(output);
}

export function extractBOEIds(text: string): string[] {
  const safeText = typeof text === "string" ? text : "";
  return collectMatches(safeText, BOE_ID_RE, (value) => value.toUpperCase());
}

export function extractPercentages(text: string): string[] {
  const safeText = typeof text === "string" ? text : "";
  return collectCapturedMatches(safeText, PERCENTAGES_RE, (match) => {
    const numberRaw = match[1] ?? "";
    const normalized = normalizePercentageNumber(numberRaw);
    if (!normalized) {
      return null;
    }
    return `${normalized}%`;
  });
}

export function extractDeadlines(text: string): string[] {
  const safeText = typeof text === "string" ? text : "";
  const directDeadlines = collectCapturedMatches(safeText, DEADLINES_RE, (match) => {
    const amount = match[1] ?? "";
    const unit = normalizeDeadlineUnit(match[2] ?? "");
    const hasHabiles = (match[3] ?? "").trim().length > 0;
    if (amount.length === 0 || unit.length === 0) {
      return null;
    }
    return `${amount} ${unit}${hasHabiles ? " habiles" : ""}`;
  });

  const phraseDeadlines = collectCapturedMatches(safeText, DEADLINE_PHRASE_RE, (match) => {
    const amount = match[1] ?? "";
    const unit = normalizeDeadlineUnit(match[2] ?? "");
    const hasHabiles = (match[3] ?? "").trim().length > 0;
    if (amount.length === 0 || unit.length === 0) {
      return null;
    }
    return `${amount} ${unit}${hasHabiles ? " habiles" : ""}`;
  });

  return dedupeCaseInsensitive([...phraseDeadlines, ...directDeadlines]);
}

export function extractAmounts(text: string): string[] {
  const safeText = typeof text === "string" ? text : "";
  return dedupeCaseInsensitive([
    ...collectMatches(safeText, AMOUNTS_RE),
    ...collectMatches(safeText, AMOUNTS_PHRASE_RE, (value) => collapseSpaces(value.toLowerCase())),
  ]);
}

export function extractDeterministicEntities(text: string): DeterministicEntities {
  const safeText = typeof text === "string" ? text : "";

  const boeIds = extractBOEIds(safeText);
  const laws = collectMatches(safeText, LAWS_RE);
  const articleTokens = [
    ...collectMatches(safeText, ARTICLES_RE),
    ...collectMatches(safeText, DISPOSITIONS_RE),
  ];
  const percentages = extractPercentages(safeText);
  const deadlines = extractDeadlines(safeText);
  const amounts = extractAmounts(safeText);

  return {
    laws,
    articles: dedupeCaseInsensitive(articleTokens),
    organizations: extractFromDictionary(safeText, ORGANIZATIONS),
    locations: extractFromDictionary(safeText, LOCATIONS),
    diseases: extractFromDictionary(safeText, DISEASES),
    person_roles: extractFromDictionary(safeText, PERSON_ROLES),
    boe_ids: boeIds,
    percentages,
    deadlines,
    amounts,
  };
}

export function normalizeEntityList(values: string[]): string[] {
  return dedupeCaseInsensitive(values);
}



