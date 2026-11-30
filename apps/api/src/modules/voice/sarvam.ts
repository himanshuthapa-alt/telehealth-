import { SPECIALIZATIONS, VOICE_INTENT_KINDS, type VoiceIntent } from '@telecare/shared';

/**
 * Sarvam AI (Indian-language speech). Three calls, all with the
 * `api-subscription-key` header:
 * - speech-to-text, mode=translate: any of 23 Indian languages → English text,
 *   so the existing English keyword parser understands every language.
 * - translate: our English reply → the speaker's language.
 * - text-to-speech (Bulbul): that reply → WAV in the speaker's language.
 * - chat (sarvam-105b, thinking off, ~0.6 s): free-form English → an intent, for
 *   what the keyword parser can't read ("my son has had fever for 3 days").
 */
const BASE = 'https://api.sarvam.ai';

/** Languages Bulbul can speak. Anything else is answered in Indian English. */
export const TTS_LANGUAGES = [
  'hi-IN',
  'bn-IN',
  'ta-IN',
  'te-IN',
  'kn-IN',
  'ml-IN',
  'mr-IN',
  'gu-IN',
  'pa-IN',
  'od-IN',
  'en-IN',
] as const;
export type TtsLanguage = (typeof TTS_LANGUAGES)[number];
export const isTtsLanguage = (v: unknown): v is TtsLanguage =>
  typeof v === 'string' && (TTS_LANGUAGES as readonly string[]).includes(v);

export class SarvamError extends Error {
  constructor(readonly status: number) {
    super(`Sarvam returned ${status}`);
  }
}

export interface Sarvam {
  /** Audio (≤30 s) in any Indian language → English text + the detected language. */
  understand(audio: Buffer, mimeType: string): Promise<{ english: string; languageCode: string | null }>;
  /** English text → speech (WAV) in `lang`, translated first when lang isn't English. */
  speak(text: string, lang: TtsLanguage, opts?: { translate?: boolean }): Promise<Buffer>;
  /** English sentence → an intent from the fixed vocabulary, or null if the model can't say. */
  classify?(english: string): Promise<VoiceIntent | null>;
}

const CHAT_MODEL = 'sarvam-105b';
export const CLASSIFY_PROMPT = `You route patients of a telemedicine app. Read what the patient said and reply with ONLY one JSON object, no other text.
Allowed kinds: ${VOICE_INTENT_KINDS.join(', ')}.
- A health problem or wanting a doctor: {"kind":"find_doctor","specialization":S} where S is one of: ${SPECIALIZATIONS.join(', ')}. Children's problems: Pediatrics. Pregnancy, periods: Gynecology. Skin, hair: Dermatology. Bones, joints, back: Orthopedics. Ear, nose, throat: ENT. Heart, blood pressure: Cardiology. Stress, sleep, mood: Psychiatry. Otherwise or unsure: General Physician.
- Danger signs (chest pain, can't breathe, unconscious, heavy bleeding, stroke signs, self-harm): {"kind":"emergency"}.
- My bookings/appointments: list_appointments. My prescriptions/medicines: show_prescriptions. Home: go_home. Back: go_back. How to use the app: help.
- Anything else: {"kind":"unknown"}.
Never give medical advice.`;

/** Accepts only intents from our vocabulary, with a real specialization. */
export function toIntent(raw: string): VoiceIntent | null {
  const json = raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1);
  let v: { kind?: unknown; specialization?: unknown };
  try {
    v = JSON.parse(json) as typeof v;
  } catch {
    return null;
  }
  if (typeof v.kind !== 'string' || !(VOICE_INTENT_KINDS as readonly string[]).includes(v.kind)) return null;
  if (v.kind !== 'find_doctor') return { kind: v.kind } as VoiceIntent;
  const s = (SPECIALIZATIONS as readonly unknown[]).includes(v.specialization)
    ? (v.specialization as (typeof SPECIALIZATIONS)[number])
    : 'General Physician';
  return { kind: 'find_doctor', specialization: s };
}

/** Spoken replies repeat a lot ("say yes or no"); keep the last few in memory. */
const SPEECH_CACHE_MAX = 200;

export function createSarvam({ apiKey, fetch: f = fetch }: { apiKey: string; fetch?: typeof fetch }): Sarvam {
  const call = async (path: string, init: RequestInit) => {
    const res = await f(`${BASE}${path}`, {
      ...init,
      headers: { 'api-subscription-key': apiKey, ...init.headers },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new SarvamError(res.status);
    return res.json() as Promise<Record<string, unknown>>;
  };

  const translate = async (text: string, lang: TtsLanguage) => {
    if (lang === 'en-IN') return text;
    try {
      const out = await call('/translate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ input: text, source_language_code: 'en-IN', target_language_code: lang }),
      });
      return typeof out.translated_text === 'string' ? out.translated_text : text;
    } catch {
      return text; // ponytail: an English reply in an Indian voice beats silence
    }
  };

  const spoken = new Map<string, Buffer>();

  return {
    async understand(audio, mimeType) {
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(audio)], { type: mimeType }), 'speech');
      form.append('mode', 'translate');
      form.append('language_code', 'unknown');
      const out = await call('/speech-to-text', { method: 'POST', body: form });
      return {
        english: typeof out.transcript === 'string' ? out.transcript : '',
        languageCode: typeof out.language_code === 'string' ? out.language_code : null,
      };
    },
    async speak(text, lang, { translate: shouldTranslate = true } = {}) {
      const key = `${lang}|${shouldTranslate ? 't' : 'a'}|${text}`;
      const hit = spoken.get(key);
      if (hit) return hit;
      const out = await call('/text-to-speech', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text: shouldTranslate ? await translate(text, lang) : text,
          language_code: lang,
          model: 'bulbul:v3',
        }),
      });
      // One input text → one WAV (our replies are well under the 2,500-char limit).
      const wav = Array.isArray(out.audios) ? out.audios[0] : undefined;
      if (typeof wav !== 'string') throw new SarvamError(502);
      const audio = Buffer.from(wav, 'base64');
      if (spoken.size >= SPEECH_CACHE_MAX) spoken.delete(spoken.keys().next().value!);
      spoken.set(key, audio);
      return audio;
    },
    async classify(english) {
      const out = await call('/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: CHAT_MODEL,
          reasoning_effort: null, // thinking off: ~0.6 s instead of ~1.5 s and an empty answer
          temperature: 0,
          max_tokens: 60,
          messages: [
            { role: 'system', content: CLASSIFY_PROMPT },
            { role: 'user', content: english },
          ],
        }),
      });
      const choice = (out.choices as { message?: { content?: unknown } }[] | undefined)?.[0];
      return typeof choice?.message?.content === 'string' ? toIntent(choice.message.content) : null;
    },
  };
}
