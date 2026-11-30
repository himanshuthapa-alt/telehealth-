import type { VoiceIntent } from '@telecare/shared';
import type { ChatMessage, ChatModel } from './assistant';
import { CLASSIFY_PROMPT, toIntent } from './sarvam';

/**
 * The voice "brain" on OpenAI instead of Sarvam's model: same prompt, same
 * vocabulary check. Sarvam still does the listening and speaking.
 * Only model + messages (+ reasoning_effort when set) are sent, so any current
 * OpenAI chat model works (newer models reject temperature / max_tokens).
 * reasoning_effort 'none' (where the model supports it) skips thinking: much faster.
 */
export function createOpenAiClassifier({
  apiKey,
  model,
  reasoningEffort,
  fetch: f = fetch,
}: {
  apiKey: string;
  model: string;
  reasoningEffort?: string;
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
        ...(reasoningEffort && { reasoning_effort: reasoningEffort }),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`OpenAI returned ${res.status}`);
    const out = (await res.json()) as { choices?: { message?: { content?: unknown } }[] };
    const content = out.choices?.[0]?.message?.content;
    return typeof content === 'string' ? toIntent(content) : null;
  };
}

/** Chat completions with tools, for the AI receptionist (see assistant.ts). */
export function createOpenAiChat({
  apiKey,
  model,
  reasoningEffort,
  fetch: f = fetch,
}: {
  apiKey: string;
  model: string;
  reasoningEffort?: string;
  fetch?: typeof fetch;
}): ChatModel {
  return async (messages, tools) => {
    const res = await f('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        messages,
        tools,
        ...(reasoningEffort && { reasoning_effort: reasoningEffort }),
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`OpenAI returned ${res.status}`);
    const out = (await res.json()) as { choices?: { message?: ChatMessage }[] };
    const msg = out.choices?.[0]?.message;
    if (!msg) throw new Error('OpenAI returned no message');
    return {
      role: 'assistant',
      content: msg.content ?? null,
      ...(msg.tool_calls && { tool_calls: msg.tool_calls }),
    };
  };
}
