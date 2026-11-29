import { afterEach, describe, expect, it } from "vitest";
import { getLocalEmbeddingsUrlsFromEnv, getOllamaBaseUrlsFromEnv } from "../../src/llm/endpoints";

const ORIGINAL_ENV = {
  OLLAMA_BASE_URLS: process.env.OLLAMA_BASE_URLS,
  OLLAMA_BASE_URL: process.env.OLLAMA_BASE_URL,
  LOCAL_EMBEDDINGS_URLS: process.env.LOCAL_EMBEDDINGS_URLS,
  LOCAL_EMBEDDINGS_URL: process.env.LOCAL_EMBEDDINGS_URL,
};

afterEach(() => {
  process.env.OLLAMA_BASE_URLS = ORIGINAL_ENV.OLLAMA_BASE_URLS;
  process.env.OLLAMA_BASE_URL = ORIGINAL_ENV.OLLAMA_BASE_URL;
  process.env.LOCAL_EMBEDDINGS_URLS = ORIGINAL_ENV.LOCAL_EMBEDDINGS_URLS;
  process.env.LOCAL_EMBEDDINGS_URL = ORIGINAL_ENV.LOCAL_EMBEDDINGS_URL;
});

describe("llm endpoints env parsing", () => {
  it("parses and deduplicates ollama endpoint lists", () => {
    process.env.OLLAMA_BASE_URLS = "http://a:11434, http://b:11434 ; http://a:11434";
    process.env.OLLAMA_BASE_URL = "http://c:11434";

    expect(getOllamaBaseUrlsFromEnv()).toEqual([
      "http://a:11434",
      "http://b:11434",
      "http://c:11434",
    ]);
  });

  it("parses local embeddings endpoint lists with fallback", () => {
    process.env.LOCAL_EMBEDDINGS_URLS = "";
    process.env.LOCAL_EMBEDDINGS_URL = "http://one:11434/api/embeddings";

    expect(getLocalEmbeddingsUrlsFromEnv()).toEqual(["http://one:11434/api/embeddings"]);
  });
});

