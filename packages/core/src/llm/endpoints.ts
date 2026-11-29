const SEPARATORS_RE = /[,\n;]+/;

function normalizeEndpoint(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

function splitEndpoints(raw: string | undefined): string[] {
  if (!raw) {
    return [];
  }

  return raw
    .split(SEPARATORS_RE)
    .map((value) => normalizeEndpoint(value))
    .filter((value) => value.length > 0);
}

function unique(values: string[]): string[] {
  return Array.from(new Set(values));
}

function parseEndpointsWithFallback(
  primaryRaw: string | undefined,
  secondaryRaw: string | undefined,
  fallback: string,
): string[] {
  const endpoints = unique([
    ...splitEndpoints(primaryRaw),
    ...splitEndpoints(secondaryRaw),
  ]);

  if (endpoints.length > 0) {
    return endpoints;
  }

  return [normalizeEndpoint(fallback)];
}

export function getOllamaBaseUrlsFromEnv(): string[] {
  return parseEndpointsWithFallback(
    process.env.OLLAMA_BASE_URLS,
    process.env.OLLAMA_BASE_URL,
    "http://127.0.0.1:11434",
  );
}

export function getLocalEmbeddingsUrlsFromEnv(): string[] {
  return parseEndpointsWithFallback(
    process.env.LOCAL_EMBEDDINGS_URLS,
    process.env.LOCAL_EMBEDDINGS_URL,
    "http://127.0.0.1:11434/api/embeddings",
  );
}

