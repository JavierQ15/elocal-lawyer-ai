export interface OpenAiChatConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
  timeoutMs: number;
  maxTokens: number;
  temperature?: number;
}

export interface OpenAiChatResult {
  response: string;
  latencyMs: number;
}

interface OpenAiChatPayload {
  choices?: Array<{
    message?: {
      content?: string;
    };
  }>;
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

export class OpenAiChatClient {
  private readonly baseUrl: string;

  constructor(private readonly config: OpenAiChatConfig) {
    this.baseUrl = normalizeBaseUrl(config.baseUrl);
  }

  async complete(prompt: string): Promise<OpenAiChatResult> {
    const apiKey = this.config.apiKey.trim();
    if (apiKey.length === 0) {
      throw new Error("OPENAI_API_KEY is required for OpenAI fallback");
    }

    const started = Date.now();
    const response = await fetchWithTimeout(`${this.baseUrl}/chat/completions`, this.config.timeoutMs, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: this.config.model,
        temperature: this.config.temperature ?? 0,
        max_tokens: this.config.maxTokens,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content: "Devuelve solo JSON valido sin texto adicional.",
          },
          {
            role: "user",
            content: prompt,
          },
        ],
      }),
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`OpenAI chat failed (${response.status}): ${body.slice(0, 400)}`);
    }

    const payload = (await response.json()) as OpenAiChatPayload;
    const content = payload.choices?.[0]?.message?.content?.trim();
    if (!content) {
      throw new Error("OpenAI response does not contain choices[0].message.content");
    }

    return {
      response: content,
      latencyMs: Date.now() - started,
    };
  }
}
