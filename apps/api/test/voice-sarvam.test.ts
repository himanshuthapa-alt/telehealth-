import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AuthSession } from '@telecare/shared';
import { createOpenAiClassifier } from '../src/modules/voice/openai-brain';
import { createSarvam, type Sarvam } from '../src/modules/voice/sarvam';
import { listen, randomPhone, testApp } from './helpers';

/** Indian-language voice: the Sarvam client (fake fetch) and the routes (fake client). */

describe('Sarvam client', () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const reply = (body: unknown, status = 200) =>
    Promise.resolve(new Response(JSON.stringify(body), { status }));
  const fakeFetch = ((url: string, init: RequestInit) => {
    calls.push({ url, init });
    if (url.endsWith('/speech-to-text'))
      return reply({ transcript: 'my child has fever', language_code: 'ta-IN' });
    if (url.endsWith('/translate')) return reply({ translated_text: 'डॉक्टर खोज रहे हैं' });
    return reply({ audios: [Buffer.from('RIFFwav').toString('base64')] });
  }) as typeof fetch;
  const sarvam = createSarvam({ apiKey: 'k', fetch: fakeFetch });

  it('sends audio in translate mode with auto language detection, and returns English', async () => {
    const out = await sarvam.understand(Buffer.alloc(2000), 'audio/mp4');
    expect(out).toEqual({ english: 'my child has fever', languageCode: 'ta-IN' });
    const form = calls[0]!.init.body as FormData;
    expect(form.get('mode')).toBe('translate');
    expect(form.get('language_code')).toBe('unknown');
    expect((calls[0]!.init.headers as Record<string, string>)['api-subscription-key']).toBe('k');
  });

  it('translates the reply before speaking it in Hindi; English skips translation', async () => {
    calls.length = 0;
    const wav = await sarvam.speak('Finding doctors', 'hi-IN');
    expect(wav.toString()).toBe('RIFFwav');
    expect(calls.map((c) => c.url.split('/').pop())).toEqual(['translate', 'text-to-speech']);
    expect(JSON.parse(calls[1]!.init.body as string)).toMatchObject({
      text: 'डॉक्टर खोज रहे हैं',
      language_code: 'hi-IN',
    });
    calls.length = 0;
    await sarvam.speak('Finding doctors', 'en-IN');
    expect(calls.map((c) => c.url.split('/').pop())).toEqual(['text-to-speech']);
  });

  it('speaks text that is already in the language without translating it', async () => {
    calls.length = 0;
    await sarvam.speak('डॉक्टर सुबह 9 बजे खाली हैं', 'hi-IN', { translate: false });
    expect(calls.map((c) => c.url.split('/').pop())).toEqual(['text-to-speech']);
  });

  it('speaks a repeated reply from memory, without calling Sarvam again', async () => {
    calls.length = 0;
    await sarvam.speak('Please say yes or no', 'hi-IN');
    await sarvam.speak('Please say yes or no', 'hi-IN');
    expect(calls.map((c) => c.url.split('/').pop())).toEqual(['translate', 'text-to-speech']);
  });

  it('classifies with the chat model (thinking off) and accepts only our vocabulary', async () => {
    const chat = (content: string) => {
      const seen: RequestInit[] = [];
      const client = createSarvam({
        apiKey: 'k',
        fetch: ((_url: string, init: RequestInit) => {
          seen.push(init);
          return reply({ choices: [{ message: { content } }] });
        }) as typeof fetch,
      });
      return { client, seen };
    };
    const kid = chat('```json\n{"kind":"find_doctor","specialization":"Pediatrics"}\n```');
    expect(await kid.client.classify!('my son has had fever for three days')).toEqual({
      kind: 'find_doctor',
      specialization: 'Pediatrics',
    });
    expect(JSON.parse(kid.seen[0]!.body as string)).toMatchObject({
      model: 'sarvam-105b',
      reasoning_effort: null,
    });
    expect(await chat('{"kind":"find_doctor","specialization":"Astrology"}').client.classify!('x')).toEqual({
      kind: 'find_doctor',
      specialization: 'General Physician',
    });
    expect(await chat('{"kind":"book_flight"}').client.classify!('x')).toBeNull();
    expect(await chat('sorry, I cannot help').client.classify!('x')).toBeNull();
  });

  it('surfaces upstream failures (e.g. out of credits)', async () => {
    const broke = createSarvam({ apiKey: 'k', fetch: (() => reply({}, 402)) as typeof fetch });
    await expect(broke.understand(Buffer.alloc(2000), 'audio/mp4')).rejects.toThrow('402');
  });
});

describe('voice routes with Sarvam', () => {
  let server: Awaited<ReturnType<typeof listen>>;
  let token: string;
  const fake: Sarvam = {
    understand: async () => ({ english: 'please help, he is not breathing', languageCode: 'hi-IN' }),
    speak: async () => Buffer.from('RIFF'),
  };

  beforeAll(async () => {
    server = await listen(testApp({ sarvam: fake }).app);
    const phone = randomPhone();
    const res = await fetch(`${server.url}/v1/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ phone, password: 'green-mango-42', fullName: 'Voice Tester', consent: true }),
    });
    token = ((await res.json()) as AuthSession).accessToken;
  });
  afterAll(() => server.close());

  const understand = (auth?: string, bytes = 4000) =>
    fetch(`${server.url}/v1/voice/understand`, {
      method: 'POST',
      headers: { 'content-type': 'audio/mp4', ...(auth && { authorization: `Bearer ${auth}` }) },
      body: new Uint8Array(bytes),
    });

  it('turns speech in any language into an intent; emergency still wins', async () => {
    const res = await understand(token);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ languageCode: 'hi-IN', intent: { kind: 'emergency' } });
  });

  it('needs sign-in and real audio', async () => {
    expect((await understand()).status).toBe(401);
    expect((await understand(token, 10)).status).toBe(400);
  });

  it('advertises the capability and speaks in the asked language', async () => {
    expect(await (await fetch(`${server.url}/v1/voice/capabilities`)).json()).toEqual({
      indianLanguages: true,
      assistant: false,
    });
    const res = await fetch(`${server.url}/v1/speech?text=Hello&lang=ta-IN`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('audio/wav');
    expect((await fetch(`${server.url}/v1/speech?text=Hello&lang=xx`)).status).toBe(400);
  });

  it('without a key, says the feature is off', async () => {
    const plain = await listen(testApp().app);
    expect(await (await fetch(`${plain.url}/v1/voice/capabilities`)).json()).toEqual({
      indianLanguages: false,
      assistant: false,
    });
    await plain.close();
  });
});

describe('voice routes: keywords first, then the model', () => {
  let token: string;
  const run = async (english: string, classify: Sarvam['classify']) => {
    const fake: Sarvam = {
      understand: async () => ({ english, languageCode: 'hi-IN' }),
      speak: async () => Buffer.from('RIFF'),
      classify,
    };
    const server = await listen(testApp({ sarvam: fake }).app);
    try {
      if (!token) {
        const res = await fetch(`${server.url}/v1/auth/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            phone: randomPhone(),
            password: 'green-mango-42',
            fullName: 'Voice Two',
            consent: true,
          }),
        });
        token = ((await res.json()) as AuthSession).accessToken;
      }
      const res = await fetch(`${server.url}/v1/voice/understand`, {
        method: 'POST',
        headers: { 'content-type': 'audio/mp4', authorization: `Bearer ${token}` },
        body: new Uint8Array(4000),
      });
      return ((await res.json()) as { intent: unknown }).intent;
    } finally {
      await server.close();
    }
  };

  it('a long, unclear problem goes to the model', async () => {
    let asked = '';
    const intent = await run('my little one keeps crying and pulling at his ear all night', async (e) => {
      asked = e;
      return { kind: 'find_doctor', specialization: 'ENT' };
    });
    expect(asked).toContain('pulling at his ear');
    expect(intent).toEqual({ kind: 'find_doctor', specialization: 'ENT' });
  });

  it('an emergency never waits for the model; short answers skip it too', async () => {
    const never = async () => {
      throw new Error('model must not be called');
    };
    expect(await run('please help he is not breathing', never)).toEqual({ kind: 'emergency' });
    expect(await run('yes please', never)).toEqual({ kind: 'unknown' });
  });

  it('if the model fails, the keyword answer stands', async () => {
    const intent = await run('I have a skin rash on my arm since yesterday', async () => {
      throw new Error('402');
    });
    expect(intent).toMatchObject({ kind: 'find_doctor' });
  });
});

describe('OpenAI as the brain', () => {
  it('sends the same prompt with a Bearer key and only model + messages; checks the vocabulary', async () => {
    let sent: { url: string; init: RequestInit } | undefined;
    const classify = createOpenAiClassifier({
      apiKey: 'sk-test',
      model: 'some-mini-model',
      reasoningEffort: 'none',
      fetch: ((url: string, init: RequestInit) => {
        sent = { url, init };
        return Promise.resolve(
          new Response(
            JSON.stringify({
              choices: [{ message: { content: '{"kind":"find_doctor","specialization":"Dermatology"}' } }],
            }),
          ),
        );
      }) as typeof fetch,
    });
    expect(await classify('itchy red patches on my hands')).toEqual({
      kind: 'find_doctor',
      specialization: 'Dermatology',
    });
    expect(sent!.url).toBe('https://api.openai.com/v1/chat/completions');
    expect((sent!.init.headers as Record<string, string>).authorization).toBe('Bearer sk-test');
    expect(Object.keys(JSON.parse(sent!.init.body as string))).toEqual([
      'model',
      'messages',
      'reasoning_effort',
    ]);
  });

  it('a bad key or model is an error (so the route falls back to keywords and logs why)', async () => {
    const classify = createOpenAiClassifier({
      apiKey: 'bad',
      model: 'm',
      fetch: (() => Promise.resolve(new Response('{}', { status: 401 }))) as typeof fetch,
    });
    await expect(classify('x')).rejects.toThrow('401');
  });
});
