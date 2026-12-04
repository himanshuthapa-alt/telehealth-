import { createAudioPlayer, setAudioModeAsync, type AudioPlayer } from 'expo-audio';
import { resolveApiBaseUrl } from '@/lib/config';

/**
 * URL the audio player streams spoken audio from. `lang` = reply language (needs Sarvam on the server).
 * `asIs` = the text is already in `lang` (AI replies), so the server must not translate it.
 */
export function speechUrl(text: string, lang?: string, asIs = false): string {
  const langParam = lang ? `&lang=${encodeURIComponent(lang)}` : '';
  return `${resolveApiBaseUrl()}/v1/speech?text=${encodeURIComponent(text.trim())}${langParam}${asIs ? '&as_is=1' : ''}`;
}

let current: AudioPlayer | null = null;
let generation = 0; // bumped by stopSpeaking, so a clip still downloading never starts after it

/**
 * Speaks `text` aloud through the Chatterbox TTS service. Resolves once playback
 * starts; rejects if the voice service is unreachable so the UI can show an error.
 * Replaces any audio already playing.
 */
export async function speak(text: string, lang?: string, asIs = false): Promise<void> {
  const body = text.trim();
  if (!body) return;
  const mine = ++generation;

  // Confirm the service is reachable first, so an offline TTS surfaces as a clear
  // error instead of a silent no-op. ponytail: double-fetches short clips; fine here.
  const res = await fetch(speechUrl(body, lang, asIs));
  if (!res.ok) throw new Error(`voice unavailable (${res.status})`);
  if (mine !== generation) return; // stopped (or replaced) while fetching

  await setAudioModeAsync({ playsInSilentMode: true }).catch(() => {});
  current?.remove();
  current = createAudioPlayer({ uri: speechUrl(body, lang, asIs) });
  current.play();
}

export function stopSpeaking(): void {
  generation += 1;
  current?.remove();
  current = null;
}
