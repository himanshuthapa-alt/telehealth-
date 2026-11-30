import express, { Router } from 'express';
import { z } from 'zod';
import {
  isVoiceIntent,
  parseVoiceIntent,
  SPOKEN_LOCALES,
  VOICE_CHAT_MAX_CHARS,
  VOICE_CHAT_MAX_TURNS,
} from '@telecare/shared';
import { getActor, type AuthGuards } from '../../platform/http/auth';
import { AppError } from '../../platform/http/errors';
import { createRateLimiter } from '../../platform/http/rate-limit';
import { parseBody } from '../../platform/http/validate';
import type { Logger } from '../../platform/logger';
import type { VoiceAssistant } from './assistant';
import type { Sarvam } from './sarvam';

const IntentRequest = z.strictObject({
  transcript: z.string().trim().min(1, 'Nothing was said').max(500),
  locale: z.enum(SPOKEN_LOCALES).optional(),
  // Which screen the user is on, so a server-side parser could use context later.
  screen: z.string().trim().max(60).optional(),
});

const ChatRequest = z.strictObject({
  messages: z
    .array(
      z.strictObject({
        role: z.enum(['user', 'assistant']),
        content: z.string().trim().min(1).max(VOICE_CHAT_MAX_CHARS),
      }),
    )
    .min(1)
    .max(VOICE_CHAT_MAX_TURNS)
    .refine((m) => m.at(-1)?.role === 'user', "The last message must be the patient's"),
  languageCode: z.string().max(10).optional(),
});

const intentOf = (text: string) => {
  const intent = parseVoiceIntent(text);
  // Defensive: anything outside the fixed vocabulary becomes `unknown`.
  return isVoiceIntent(intent) ? intent : ({ kind: 'unknown' } as const);
};

/** Short answers ("yes", "haan") and clear keyword hits don't need the model. */
const MODEL_MIN_WORDS = 4;
const MODEL_TIMEOUT_MS = 5000;

/**
 * Keywords first: an emergency always wins instantly, and clear navigation stays
 * instant. Problems and anything unclear go to Sarvam's model, which understands
 * free-form speech; if it is slow or fails, the keyword answer stands.
 */
async function smartIntent(english: string, sarvam: Sarvam, logger?: Logger) {
  const keyword = intentOf(english);
  const needsModel = keyword.kind === 'unknown' || keyword.kind === 'find_doctor';
  if (keyword.kind === 'emergency' || !needsModel || !sarvam.classify) return keyword;
  if (english.trim().split(/\s+/).length < MODEL_MIN_WORDS) return keyword;
  const timeout = new Promise<null>((r) => setTimeout(() => r(null), MODEL_TIMEOUT_MS).unref());
  // Never log what was said (health data); only that the model failed and why.
  const ask = sarvam.classify(english).catch((e: unknown) => {
    logger?.warn('voice model failed, using keywords', {
      reason: e instanceof Error ? e.message : 'unknown',
    });
    return null;
  });
  const fromModel = await Promise.race([ask, timeout]);
  return fromModel ?? keyword;
}

/**
 * Interprets a spoken phrase into a typed intent from the fixed vocabulary.
 * It only interprets — it never books, orders or cancels; the app performs
 * actions through the existing endpoints, so all auth/ownership/stock rules
 * still apply.
 *
 * `/v1/voice/intent` is public: it reads no data and maps text to an enum.
 * `/v1/voice/understand` takes recorded audio in any Indian language (Sarvam),
 * so it needs a signed-in user and is rate limited: every call spends credits.
 *
 * Privacy: transcripts and audio are never logged or stored.
 */
export function voiceRoutes(
  guards: AuthGuards,
  sarvam: Sarvam | null,
  logger?: Logger,
  assistant: VoiceAssistant | null = null,
): Router {
  const router = Router();
  const perUser = createRateLimiter({ max: 40, windowMs: 15 * 60 * 1000 });

  router.get('/v1/voice/capabilities', (_req, res) => {
    res.json({ indianLanguages: sarvam !== null, assistant: assistant !== null });
  });

  router.post('/v1/voice/intent', (req, res) => {
    const { transcript } = parseBody(IntentRequest, req);
    res.json({ intent: intentOf(transcript) });
  });

  router.post(
    '/v1/voice/understand',
    guards.requireAuth,
    express.raw({ type: ['audio/*', 'video/webm', 'application/octet-stream'], limit: '2mb' }),
    async (req, res) => {
      if (!sarvam) throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Indian-language voice is not set up.');
      perUser.hit(getActor(res).id);
      if (!Buffer.isBuffer(req.body) || req.body.length < 1000)
        throw new AppError(400, 'VALIDATION_FAILED', 'No audio was recorded.');
      let heard: Awaited<ReturnType<Sarvam['understand']>>;
      try {
        heard = await sarvam.understand(req.body, req.get('content-type') ?? 'audio/mp4');
      } catch {
        throw new AppError(502, 'SERVICE_UNAVAILABLE', 'Could not understand the audio. Please try again.');
      }
      res.json({
        transcript: heard.english,
        languageCode: heard.languageCode,
        intent: heard.english ? await smartIntent(heard.english, sarvam, logger) : { kind: 'unknown' },
      });
    },
  );

  /** The AI receptionist: one patient turn in, a reply (+ an action for the app) out. */
  router.post('/v1/voice/chat', guards.requireAuth, guards.requireRole('PATIENT'), async (req, res) => {
    if (!assistant) throw new AppError(503, 'SERVICE_UNAVAILABLE', 'The AI receptionist is not set up.');
    perUser.hit(getActor(res).id);
    const { messages, languageCode } = parseBody(ChatRequest, req);
    try {
      res.json(await assistant.respond(messages, languageCode));
    } catch (e) {
      // Never log the conversation (health data); only why it failed.
      logger?.warn('voice assistant failed', { reason: e instanceof Error ? e.message : 'unknown' });
      throw new AppError(502, 'SERVICE_UNAVAILABLE', 'The receptionist is busy. Please try again.');
    }
  });

  return router;
}
