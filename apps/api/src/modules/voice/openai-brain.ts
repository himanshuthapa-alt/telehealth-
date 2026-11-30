import type { VoiceIntent } from '@telecare/shared';
import { CLASSIFY_PROMPT, toIntent } from './sarvam';

/**
 * The voice "brain" on OpenAI instead of Sarvam's model: same prompt, same
 * vocabulary check. Sarvam still does the listening and speaking.
 * Only model + messages are sent, so any current OpenAI chat model works
 * (newer models reject temperature / max_tokens).
 */
export function createOpenAiClassifier({
  apiKey,
  model,
  fetch: f = fetch,
}: {
  apiKey: string;
  model: string;
  fetch?: typeof fetch;
}): (english: string) => Promise<VoiceIntent | null> {
  return async (english) => {
    const res = await f('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: CLASSIFY_PROMPT },
          { role: 'user', content: english },
        ],
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`OpenAI returned ${res.status}`);
    const out = (await res.json()) as { choices?: { message?: { content?: unknown } }[] };
    const content = out.choices?.[0]?.message?.content;
    return typeof content === 'string' ? toIntent(content) : null;
  };
}
