import { env } from '../config/env.js';
import { aiError } from '../lib/errors.js';
import { invalidStorageText } from '../lib/storage-text.js';

export interface LlmMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/**
 * One non-streaming call to any OpenAI-compatible Chat Completions API
 * (OpenRouter, Groq, Gemini's OpenAI endpoint, Ollama, OpenAI...).
 */
export async function complete(messages: LlmMessage[], opts: { maxTokens?: number; temperature?: number } = {}): Promise<string> {
  let res: Response;
  try {
    res = await fetch(`${env.AI_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.AI_API_KEY}`,
        'Content-Type': 'application/json',
        'X-Title': 'Kanbot', // OpenRouter app attribution; ignored elsewhere
      },
      body: JSON.stringify({
        model: env.AI_MODEL,
        messages,
        max_tokens: opts.maxTokens ?? 1500,
        temperature: opts.temperature ?? 0.4,
      }),
      signal: AbortSignal.timeout(env.AI_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === 'TimeoutError';
    throw aiError(timedOut ? 'The AI took too long to answer. Try again.' : 'Could not reach the AI provider.');
  }

  if (!res.ok) {
    const text = await res.text();
    console.error(`AI provider error ${res.status}: ${text.slice(0, 500)}`);
    if (res.status === 401 || res.status === 403) throw aiError('The AI provider rejected the API key (check AI_API_KEY).');
    if (res.status === 429) throw aiError('The AI provider rate limit was reached. Wait a moment and try again.');
    throw aiError(`The AI provider returned an error (${res.status}).`);
  }
  let content: string | undefined;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await res.arrayBuffer());
    const json = JSON.parse(text) as { choices?: { message?: { content?: string | null } }[] };
    content = json.choices?.[0]?.message?.content?.trim();
  } catch {
    // fall through
  }
  if (!content) throw aiError('The AI returned an empty answer. Try again.');
  if (invalidStorageText(content)) throw aiError('The AI returned text that cannot be saved.');
  return content;
}

/** Pulls the first JSON object out of a reply (models love wrapping JSON in ```fences``` or prose). */
export function extractJson(reply: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(reply)?.[1];
  const candidate = fenced ?? reply;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end <= start) throw aiError('The AI answer was not in the expected format. Try again.');
  try {
    const data: unknown = JSON.parse(candidate.slice(start, end + 1));
    if (invalidStorageText(data)) throw aiError('The AI answer contained invalid text.');
    return data;
  } catch {
    throw aiError('The AI answer was not in the expected format. Try again.');
  }
}
