/**
 * Language-model access for the scriptwriter, through any OpenAI-compatible
 * chat-completions endpoint (z.ai GLM, OpenAI, OpenRouter, a local model…).
 * Configure with RAWI_LLM_BASE_URL, RAWI_LLM_API_KEY and RAWI_LLM_MODEL. When
 * nothing is configured the built-in writer is used and nothing is called.
 */
export interface LlmConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export function llmConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig | null {
  const baseUrl = (env.RAWI_LLM_BASE_URL ?? '').trim().replace(/\/+$/, '');
  const apiKey = (env.RAWI_LLM_API_KEY ?? '').trim();
  const model = (env.RAWI_LLM_MODEL ?? '').trim();
  if (!apiKey || !model) return null;
  return { baseUrl: baseUrl || 'https://api.z.ai/api/paas/v4', apiKey, model };
}

export function llmConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return llmConfig(env) !== null;
}

/** Pulls the first JSON object out of a reply that may be wrapped in prose or code fences. */
export function extractJson(text: string): unknown {
  const stripped = text.replace(/```(?:json)?/gi, '').trim();
  const start = stripped.indexOf('{');
  const end = stripped.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('The model reply contained no JSON object.');
  return JSON.parse(stripped.slice(start, end + 1));
}

export interface ChatRequest {
  system: string;
  user: string;
  /** Seconds to wait for one attempt. */
  timeoutSec?: number;
  /** Extra attempts after the first. */
  retries?: number;
  temperature?: number;
}

export interface ChatResult<T> {
  data: T;
  attempts: number;
  model: string;
  usage?: { promptTokens?: number; completionTokens?: number };
}

/** One JSON-only chat completion with retries and a hard timeout. */
export async function chatJson<T>(cfg: LlmConfig, req: ChatRequest): Promise<ChatResult<T>> {
  const retries = req.retries ?? 2;
  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), (req.timeoutSec ?? 45) * 1000);
    try {
      const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify({
          model: cfg.model,
          temperature: req.temperature ?? 0.7,
          messages: [
            { role: 'system', content: `${req.system}\n\nReply with a single JSON object only: no prose before or after, no code fences.` },
            { role: 'user', content: attempt === 1 ? req.user : `${req.user}\n\nYour previous reply was not valid JSON for the requested shape. Reply again with the JSON object only.` },
          ],
        }),
      });
      if (!res.ok) throw new Error(`The language model answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const body = (await res.json()) as { choices?: Array<{ message?: { content?: string } }>; usage?: Record<string, number>; model?: string };
      const content = body.choices?.[0]?.message?.content ?? '';
      return { data: extractJson(content) as T, attempts: attempt, model: body.model ?? cfg.model, usage: { promptTokens: body.usage?.prompt_tokens, completionTokens: body.usage?.completion_tokens } };
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      if (lastError.name === 'AbortError') lastError = new Error(`The language model did not answer within ${req.timeoutSec ?? 45}s.`);
    } finally {
      clearTimeout(timer);
    }
  }
  // "fetch failed" alone says nothing about why; keep the connection error with it.
  const cause = (lastError as { cause?: { code?: string; message?: string } } | null)?.cause;
  const detail = cause?.code ?? cause?.message;
  throw new Error(lastError ? `${lastError.message}${detail && !lastError.message.includes(detail) ? ` (${detail})` : ''}` : 'The language model call failed.');
}
