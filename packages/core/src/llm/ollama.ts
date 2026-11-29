export interface OllamaGenerateConfig {
  baseUrl: string;
  model: string;
  timeoutMs: number;
  numPredict: number;
  temperature?: number;
}

export interface LlmGenerateResult {
  response: string;
  latencyMs: number;
}

interface OllamaGenerateResponse {
  response?: string;
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

async function fetchWithTimeout(
  url: string,
  timeoutMs: number,
  init: RequestInit,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

export class OllamaGenerateClient {
  private readonly baseUrl: string;

  constructor(private readonly config: OllamaGenerateConfig) {
    this.baseUrl = normalizeBaseUrl(config.baseUrl);
  }

  async generate(prompt: string): Promise<LlmGenerateResult> {
    const started = Date.now();

    const callGenerate = async (stop: string[]): Promise<string> => {
      const response = await fetchWithTimeout(`${this.baseUrl}/api/generate`, this.config.timeoutMs, {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: this.config.model,
          prompt,
          stream: false,
          options: {
            temperature: this.config.temperature ?? 0,
            num_predict: this.config.numPredict,
            num_ctx: 2048,
            stop,
          },
        }),
      });

      if (!response.ok) {
        const body = await response.text();
        throw new Error(`Ollama generate failed (${response.status}): ${body.slice(0, 400)}`);
      }

      const payload = (await response.json()) as OllamaGenerateResponse;
      return payload.response?.trim() ?? "";
    };

    // Keep early stopping, but avoid stopping at the very first token when model starts with ```json.
    let content = await callGenerate(["\n\n\n", "\n```"]);
    if (!content) {
      // Fallback request without fence stop token to avoid empty completions.
      content = await callGenerate(["\n\n\n"]);
    }

    if (!content) {
      throw new Error("Ollama generate response is empty");
    }

    return {
      response: content,
      latencyMs: Date.now() - started,
    };
  }
}
