import {
  LANGUAGES,
  SPECIALIZATIONS,
  parseVoiceIntent,
  type DoctorCard,
  type Language,
  type Specialization,
  type VoiceChatAction,
  type VoiceChatResponse,
  type VoiceChatTurn,
} from '@telecare/shared';
import type { DoctorDirectory } from '../discovery/discovery.repository';

/**
 * The AI receptionist: an LLM runs the conversation and uses tools on our real
 * data (doctor search, free times). It never acts by itself: offering, booking,
 * opening a screen are returned as an `action` the app performs through the
 * normal endpoints (with all their checks). Emergencies skip the model entirely.
 */

/** One chat-completions call (OpenAI-compatible). */
export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}
export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}
export type ChatModel = (messages: ChatMessage[], tools: unknown[]) => Promise<ChatMessage>;

export interface AssistantDeps {
  chat: ChatModel;
  directory: DoctorDirectory;
  /** Free slot start times (ISO) for a doctor over the next `days` days. */
  freeTimes: (doctorId: string, days: number) => Promise<string[]>;
  now: () => Date;
}

const LANGUAGE_NAMES: Record<string, string> = {
  'hi-IN': 'Hindi',
  'bn-IN': 'Bengali',
  'ta-IN': 'Tamil',
  'te-IN': 'Telugu',
  'kn-IN': 'Kannada',
  'ml-IN': 'Malayalam',
  'mr-IN': 'Marathi',
  'gu-IN': 'Gujarati',
  'pa-IN': 'Punjabi',
  'od-IN': 'Odia',
  'en-IN': 'English',
};
const MAX_TOOL_ROUNDS = 5;

export const EMERGENCY_REPLY = 'This may be an emergency. Please call 108 or 112 right now.';

/** "Tue 2 Dec, 9:30 AM" in India time. */
export const whenIst = (iso: string) =>
  new Date(iso).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
  });

const fn = (name: string, description: string, properties: object, required: string[] = []) => ({
  type: 'function',
  function: {
    name,
    description,
    parameters: { type: 'object', properties, required, additionalProperties: false },
  },
});
const specialization = { type: 'string', enum: SPECIALIZATIONS };
const language = { type: 'string', enum: LANGUAGES };
/** Action tools carry the spoken reply, so the turn ends without another model round (~2 s saved). */
const say = { type: 'string', description: 'What you say to the patient now, following the reply rules' };

export const TOOLS = [
  fn(
    'search_doctors',
    'Find doctors (best rated first) with their fee, languages and earliest free time. Use it before naming any doctor.',
    {
      specialization,
      language: { ...language, description: 'Only doctors who speak this language' },
      name: { type: 'string', description: "Part of the doctor's name" },
    },
  ),
  fn(
    'free_times',
    'Free appointment times of one doctor in the next 7 days.',
    { doctor_id: { type: 'string' } },
    ['doctor_id'],
  ),
  fn(
    'offer_appointment',
    'Show the patient one doctor and time as a card they can book, and ask if they want it. Use a doctor_id and start_at you got from the other tools.',
    {
      doctor_id: { type: 'string' },
      start_at: { type: 'string', description: 'ISO time from the tools' },
      say,
    },
    ['doctor_id', 'start_at', 'say'],
  ),
  fn(
    'book_appointment',
    'Book ONLY after the patient clearly agreed to the exact doctor and time you offered.',
    { doctor_id: { type: 'string' }, start_at: { type: 'string' }, say },
    ['doctor_id', 'start_at', 'say'],
  ),
  fn(
    'show_doctor_list',
    'Open the list of doctors in the app, optionally filtered.',
    { specialization, language, say },
    ['say'],
  ),
  fn(
    'open_screen',
    "Open the patient's bookings, prescriptions or home screen.",
    {
      screen: { type: 'string', enum: ['appointments', 'prescriptions', 'home'] },
      say,
    },
    ['screen', 'say'],
  ),
];

function systemPrompt(now: Date, lang: string) {
  const name = LANGUAGE_NAMES[lang] ?? 'English';
  return `You are the voice receptionist of TeleCare+, an Indian telemedicine app. Now: ${whenIst(now.toISOString())} (India time).
Talk like a friendly, patient human receptionist on the phone, not a menu. Have a real conversation: greet back, answer small talk and questions about the app (video consults, prescriptions in the app, fees, languages, timings) in your own words, and remember everything said earlier in this conversation.
Your job: understand the patient's problem, find the right kind of doctor with the tools, answer questions about doctors, fees, languages and times, and book an appointment when they agree.
- If the problem is vague, ask one short follow-up (who is it for, since when, what bothers most) before searching; don't force a booking.
- Patients speak loosely, mix Hindi and English, and speech-to-text makes mistakes: guess the meaning from context instead of asking them to repeat exact words.
Rules:
- Reply in ${name}${name === 'English' ? '' : ' (native script)'}, in 1-2 short, warm, spoken sentences. No lists, no markdown, no emojis.
- Never diagnose, never suggest medicines or treatment. If asked, say the doctor will advise.
- Danger signs (chest pain, can't breathe, unconscious, heavy bleeding, stroke signs, self-harm): tell them to call 108 or 112 now.
- Only mention doctors, fees and times that the tools returned. Never invent them.
- Children: Pediatrics. Pregnancy, periods: Gynecology. Skin, hair: Dermatology. Bones, joints, back: Orthopedics. Ear, nose, throat: ENT. Heart, BP: Cardiology. Stress, sleep, mood: Psychiatry. Otherwise: General Physician.
- Prefer doctors who speak the patient's language (${name}).
- To suggest a booking, call offer_appointment; then ask if they want it. Call book_appointment only after a clear yes to that exact offer.
- If they want to browse doctors themselves, call show_doctor_list.`;
}

const asSpecialization = (v: unknown) =>
  (SPECIALIZATIONS as readonly unknown[]).includes(v) ? (v as Specialization) : undefined;
const asLanguage = (v: unknown) =>
  (LANGUAGES as readonly unknown[]).includes(v) ? (v as Language) : undefined;

export function createVoiceAssistant({ chat, directory, freeTimes, now }: AssistantDeps) {
  async function doctorSummary(d: DoctorCard) {
    const next = (await freeTimes(d.id, 7))[0];
    return {
      id: d.id,
      name: d.name,
      specializations: d.specializations,
      languages: d.languages,
      experience_years: d.experienceYears,
      fee_inr: d.feeInr,
      rating: d.ratingAvg,
      earliest_free: next ? { start_at: next, when: whenIst(next) } : null,
    };
  }

  /** A doctor + time the tools can vouch for: the doctor exists and the time is free. */
  async function checkedSlot(doctorId: unknown, startAt: unknown) {
    if (typeof doctorId !== 'string' || typeof startAt !== 'string') return null;
    const doctor = await directory.get(doctorId).catch(() => null);
    if (!doctor) return null;
    const times = await freeTimes(doctorId, 14);
    const match = times.find((t) => Date.parse(t) === Date.parse(startAt));
    return match ? { doctor, startAt: match } : null;
  }

  /** Runs one tool. Returns what the model sees, and an action when the tool is one. */
  async function runTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ result: unknown; action?: VoiceChatAction }> {
    switch (name) {
      case 'search_doctors': {
        const page = await directory.search({
          specialization: asSpecialization(args.specialization),
          language: asLanguage(args.language),
          q: typeof args.name === 'string' && args.name.trim() ? args.name.trim().slice(0, 60) : undefined,
          sort: 'rating',
        });
        return { result: await Promise.all(page.items.slice(0, 6).map(doctorSummary)) };
      }
      case 'free_times': {
        if (typeof args.doctor_id !== 'string') return { result: 'doctor_id is required' };
        const times = await freeTimes(args.doctor_id, 7).catch(() => []);
        return { result: times.slice(0, 10).map((t) => ({ start_at: t, when: whenIst(t) })) };
      }
      case 'offer_appointment':
      case 'book_appointment': {
        const slot = await checkedSlot(args.doctor_id, args.start_at);
        if (!slot) return { result: 'That doctor or time is not available. Search again.' };
        const action: VoiceChatAction =
          name === 'offer_appointment'
            ? { kind: 'offer', doctor: slot.doctor, startAt: slot.startAt }
            : { kind: 'book', doctorId: slot.doctor.id, startAt: slot.startAt };
        return {
          result: `Done: shown to the patient (${slot.doctor.name}, ${whenIst(slot.startAt)}).`,
          action,
        };
      }
      case 'show_doctor_list':
        return {
          result: 'Opened the doctor list.',
          action: {
            kind: 'show_doctors',
            specialization: asSpecialization(args.specialization),
            language: asLanguage(args.language),
          },
        };
      case 'open_screen': {
        const screen = args.screen;
        if (screen !== 'appointments' && screen !== 'prescriptions' && screen !== 'home')
          return { result: 'Unknown screen' };
        return { result: `Opened ${screen}.`, action: { kind: 'open', screen } };
      }
      default:
        return { result: 'Unknown tool' };
    }
  }

  return {
    async respond(turns: VoiceChatTurn[], languageCode = 'en-IN'): Promise<VoiceChatResponse> {
      const lang = LANGUAGE_NAMES[languageCode] ? languageCode : 'en-IN';
      const last = turns.at(-1)?.content ?? '';
      // Safety first: red-flag words never wait for (or depend on) a model.
      if (parseVoiceIntent(last).kind === 'emergency')
        return { reply: EMERGENCY_REPLY, replyLanguage: 'en-IN', action: { kind: 'emergency' } };

      const messages: ChatMessage[] = [
        { role: 'system', content: systemPrompt(now(), lang) },
        ...turns.map((t) => ({ role: t.role, content: t.content })),
      ];
      let action: VoiceChatAction | null = null;
      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        const msg = await chat(messages, TOOLS);
        messages.push(msg);
        if (!msg.tool_calls?.length) {
          const reply = (msg.content ?? '').trim();
          return { reply: reply || '…', replyLanguage: lang, action };
        }
        let spoken = '';
        for (const call of msg.tool_calls) {
          let args: Record<string, unknown> = {};
          try {
            args = JSON.parse(call.function.arguments || '{}') as Record<string, unknown>;
          } catch {
            // the model sent broken JSON: the tool answers with an error below
          }
          const out = await runTool(call.function.name, args).catch(() => ({
            result: 'Tool failed, try again.',
          }));
          // ponytail: the last action wins if the model calls several in one turn
          if ('action' in out && out.action) {
            action = out.action;
            if (typeof args.say === 'string' && args.say.trim()) spoken = args.say.trim();
          }
          messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(out.result) });
        }
        // An action that came with its words ends the turn now: no extra model round.
        if (spoken) return { reply: spoken, replyLanguage: lang, action };
      }
      return {
        reply: 'Sorry, let me show you the doctors.',
        replyLanguage: 'en-IN',
        action: action ?? { kind: 'show_doctors' },
      };
    },
  };
}

export type VoiceAssistant = ReturnType<typeof createVoiceAssistant>;
