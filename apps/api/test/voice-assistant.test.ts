import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AuthSession, VoiceChatResponse } from '@telecare/shared';
import { hashPassword } from '../src/modules/auth/passwords';
import { doctorProfiles } from '../src/modules/users/doctor-profile.schema';
import { users } from '../src/modules/users/users.schema';
import type { ChatMessage, ChatModel } from '../src/modules/voice/assistant';
import { listen, randomPhone, testApp, testDatabase } from './helpers';

/**
 * The AI receptionist with a scripted fake model: tools run on real data, the
 * model only proposes (offer/book come back as actions), emergencies skip it.
 */
const { db } = testDatabase();
const PASSWORD = 'green-mango-42';
const TAG = `va${randomUUID().slice(0, 8)}`;
// Monday 7 Jan 2030, 08:00 IST.
const NOW = new Date('2030-01-07T02:30:00Z');
const WEEK = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
  weekday,
  startTime: '09:00',
  endTime: '13:00',
  slotMinutes: 30,
}));

/** A model that plays back scripted turns and records what it was sent. */
function scripted(steps: ((msgs: ChatMessage[]) => ChatMessage)[]) {
  const seen: ChatMessage[][] = [];
  let i = 0;
  const chat: ChatModel = async (messages) => {
    seen.push(structuredClone(messages));
    const step = steps[Math.min(i++, steps.length - 1)]!;
    return step(messages);
  };
  return { chat, seen, calls: () => i };
}
const say = (content: string): ChatMessage => ({ role: 'assistant', content });
const use = (name: string, args: object): ChatMessage => ({
  role: 'assistant',
  content: null,
  tool_calls: [
    { id: `c${Math.random()}`, type: 'function', function: { name, arguments: JSON.stringify(args) } },
  ],
});
const lastTool = (msgs: ChatMessage[]) => JSON.parse(msgs.at(-1)!.content!) as unknown;

let doctorId = '';
let patientToken = '';
let doctorToken = '';

async function login(phone: string) {
  const s = await (
    await fetch(`${base.url}/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phone, password: PASSWORD }),
    })
  ).json();
  return (s as AuthSession).accessToken;
}
let base: Awaited<ReturnType<typeof listen>>;

beforeAll(async () => {
  base = await listen(testApp({ now: () => NOW }).app);
  const hash = await hashPassword(PASSWORD);
  const docPhone = randomPhone();
  const [doc] = await db
    .insert(users)
    .values({ phone: docPhone, fullName: `Dr Ear ${TAG}`, role: 'DOCTOR', passwordHash: hash })
    .returning({ id: users.id });
  doctorId = doc!.id;
  await db.insert(doctorProfiles).values({
    userId: doctorId,
    specializations: ['ENT'],
    languages: ['Hindi', 'English'],
    experienceYears: 9,
    feeInr: 400,
  });
  doctorToken = await login(docPhone);
  const res = await fetch(`${base.url}/v1/availability/rules`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${doctorToken}` },
    body: JSON.stringify({ rules: WEEK }),
  });
  expect(res.status).toBe(200);
  const patPhone = randomPhone();
  await db
    .insert(users)
    .values({ phone: patPhone, fullName: `Pat ${TAG}`, role: 'PATIENT', passwordHash: hash });
  patientToken = await login(patPhone);
});
afterAll(() => base.close());

async function withModel(chat: ChatModel, body: object, token = patientToken) {
  const server = await listen(testApp({ now: () => NOW, voiceChat: chat }).app);
  try {
    const res = await fetch(`${server.url}/v1/voice/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    return {
      status: res.status,
      body: (await res.json()) as VoiceChatResponse & { error?: { code: string } },
    };
  } finally {
    await server.close();
  }
}

describe('AI receptionist', () => {
  it('searches real doctors, offers a real free time, replies in the patient language', async () => {
    let earliest = '';
    const model = scripted([
      () => use('search_doctors', { specialization: 'ENT', name: TAG }),
      (msgs) => {
        const found = lastTool(msgs) as { id: string; earliest_free: { start_at: string } }[];
        expect(found.map((d) => d.id)).toContain(doctorId);
        earliest = found.find((d) => d.id === doctorId)!.earliest_free.start_at;
        return use('offer_appointment', {
          doctor_id: doctorId,
          start_at: earliest,
          say: 'डॉ. ईयर आज सुबह 9 बजे खाली हैं। बुक कर दूँ?',
        });
      },
      () => say('डॉ. ईयर आज सुबह 9 बजे खाली हैं। बुक कर दूँ?'),
    ]);
    const { status, body } = await withModel(model.chat, {
      messages: [{ role: 'user', content: 'My son has ear pain all night' }],
      languageCode: 'hi-IN',
    });
    expect(status).toBe(200);
    expect(body.replyLanguage).toBe('hi-IN');
    expect(body.reply).toContain('बुक');
    expect(body.action).toMatchObject({ kind: 'offer', startAt: earliest, doctor: { id: doctorId } });
    expect(earliest).toBe('2030-01-07T03:30:00.000Z'); // 09:00 IST, the first free slot
    expect(model.calls()).toBe(2); // search, then offer-with-words: no third round
    // The model is told the language and the rules.
    expect(model.seen[0]![0]!.content).toContain('Reply in Hindi');
    expect(model.seen[0]![0]!.content).toContain('Never diagnose');
  });

  it('cannot offer or book a doctor or time the tools did not return', async () => {
    const model = scripted([
      () => use('book_appointment', { doctor_id: doctorId, start_at: '2030-01-07T20:00:00Z' }), // 01:30 IST: not a slot
      (msgs) => {
        expect(String(lastTool(msgs))).toContain('not available');
        return use('book_appointment', { doctor_id: randomUUID(), start_at: '2030-01-07T03:30:00.000Z' });
      },
      () => say('Sorry, that time is not free.'),
    ]);
    const { body } = await withModel(model.chat, {
      messages: [{ role: 'user', content: 'book it at 1:30 at night' }],
    });
    expect(body.action).toBeNull();
  });

  it('booking is only an action for the app, which books through the normal endpoint', async () => {
    const model = scripted([
      () => use('book_appointment', { doctor_id: doctorId, start_at: '2030-01-07T04:00:00.000Z' }),
      () => say('Booked request sent.'),
    ]);
    const { body } = await withModel(model.chat, {
      messages: [
        { role: 'user', content: 'ear pain' },
        { role: 'assistant', content: 'Dr Ear at 9:30, shall I book?' },
        { role: 'user', content: 'haan kar do' },
      ],
    });
    expect(body.action).toEqual({ kind: 'book', doctorId, startAt: '2030-01-07T04:00:00.000Z' });
    // Nothing was booked by the assistant itself.
    const slots = await (
      await fetch(`${base.url}/v1/doctors/${doctorId}/slots?days=1`, {
        headers: { authorization: `Bearer ${patientToken}` },
      })
    ).json();
    expect(JSON.stringify(slots)).toContain('2030-01-07T04:00:00.000Z');
  });

  it('can open the doctor list or a screen', async () => {
    const list = scripted([
      () => use('show_doctor_list', { specialization: 'Dermatology', language: 'Tamil' }),
      () => say('Here they are.'),
    ]);
    expect(
      (await withModel(list.chat, { messages: [{ role: 'user', content: 'show me skin doctors' }] })).body
        .action,
    ).toEqual({
      kind: 'show_doctors',
      specialization: 'Dermatology',
      language: 'Tamil',
    });
    const screen = scripted([() => use('open_screen', { screen: 'appointments' }), () => say('Opening.')]);
    expect(
      (await withModel(screen.chat, { messages: [{ role: 'user', content: 'my bookings' }] })).body.action,
    ).toEqual({
      kind: 'open',
      screen: 'appointments',
    });
  });

  it('an emergency never reaches the model', async () => {
    const model = scripted([() => say('should not be called')]);
    const { body } = await withModel(model.chat, {
      messages: [{ role: 'user', content: 'he is not breathing, help' }],
    });
    expect(body.action).toEqual({ kind: 'emergency' });
    expect(body.reply).toContain('108');
    expect(model.calls()).toBe(0);
  });

  it('patients only; checks the conversation; a model failure is a clean 502', async () => {
    const ok = scripted([() => say('hi')]);
    expect(
      (await withModel(ok.chat, { messages: [{ role: 'user', content: 'hi' }] }, doctorToken)).status,
    ).toBe(403);
    expect((await withModel(ok.chat, { messages: [{ role: 'assistant', content: 'hi' }] })).status).toBe(400);
    const broken: ChatModel = async () => {
      throw new Error('OpenAI returned 429');
    };
    const res = await withModel(broken, { messages: [{ role: 'user', content: 'fever' }] });
    expect(res.status).toBe(502);
    expect(res.body.error?.code).toBe('SERVICE_UNAVAILABLE');
  });

  it('is off without a model (the app keeps the scripted receptionist)', async () => {
    const caps = await (await fetch(`${base.url}/v1/voice/capabilities`)).json();
    expect(caps).toMatchObject({ assistant: false });
    const res = await fetch(`${base.url}/v1/voice/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${patientToken}` },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'fever' }] }),
    });
    expect(res.status).toBe(503);
  });
});
