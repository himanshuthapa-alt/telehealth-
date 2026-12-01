import { useCallback, useEffect, useRef, useState, type ComponentRef } from 'react';
import { Linking, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { router } from 'expo-router';
import * as Crypto from 'expo-crypto';
import {
  VOICE_CHAT_MAX_TURNS,
  type VoiceChatAction,
  type VoiceChatResponse,
  type VoiceChatTurn,
} from '@telecare/shared';
import { useBookAppointment } from '@/features/appointments/appointment-queries';
import { formatWhen } from '@/features/appointments/format';
import { DoctorCardView } from '@/features/doctors/DoctorCardView';
import { api } from '@/lib/api';
import { ApiError } from '@/lib/api-client';
import { AppText, Button, Icon, MicButton, TextField, colors, radius, spacing } from '@/ui';
import { useVoiceCapabilities, useVoiceTurn, type Understood } from './cloud-voice';
import { speak } from './speech-api';

type Offer = Extract<VoiceChatAction, { kind: 'offer' }>;
const GREETING =
  "Namaste! I'm the TeleCare receptionist. Tell me what's wrong, or ask me about doctors, fees or times.";

/**
 * The AI receptionist: the server's model runs the conversation (and looks up
 * real doctors and times); this screen shows and speaks its replies and does
 * what it proposes. Booking is always done here, through the normal endpoint,
 * and only for the offer on screen.
 */
export function AiConversation({ onClose, listen = false }: { onClose: () => void; listen?: boolean }) {
  const cloud = useVoiceCapabilities().data?.indianLanguages === true;
  const book = useBookAppointment();
  const [turns, setTurns] = useState<VoiceChatTurn[]>([]);
  const [offer, setOffer] = useState<Offer | null>(null);
  const [booked, setBooked] = useState<Offer | null>(null);
  const [emergency, setEmergency] = useState(false);
  const [busy, setBusy] = useState(false);
  const [typed, setTyped] = useState('');
  const lang = useRef('hi-IN');
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const history = useRef<VoiceChatTurn[]>([]);

  const show = useCallback((t: VoiceChatTurn) => {
    history.current = [...history.current, t].slice(-VOICE_CHAT_MAX_TURNS);
    setTurns(history.current);
  }, []);

  /** Shows and speaks a line from the receptionist. */
  const reply = useCallback(
    (text: string, language = 'en-IN', asIs = false) => {
      show({ role: 'assistant', content: text });
      void speak(text, language, asIs).catch(() => {});
    },
    [show],
  );

  const doBook = useCallback(
    async (o: Offer) => {
      setBusy(true);
      try {
        await book.mutateAsync({
          request: {
            doctorId: o.doctor.id,
            startAt: o.startAt,
            reasonNote: 'Booked with the voice receptionist',
          },
          idempotencyKey: Crypto.randomUUID(),
        });
        setOffer(null);
        setBooked(o);
        reply(`Done! You are booked with ${o.doctor.name}, ${formatWhen(o.startAt)}.`, lang.current);
      } catch (err) {
        const taken =
          err instanceof ApiError && err.failure.kind === 'http' && err.failure.code === 'SLOT_TAKEN';
        reply(
          taken
            ? 'That time was just taken. Shall I find another?'
            : "Sorry, I couldn't book that. Please try again.",
          lang.current,
        );
      } finally {
        setBusy(false);
      }
    },
    [book, reply],
  );

  const act = useCallback(
    async (action: VoiceChatAction | null) => {
      if (!action) return;
      switch (action.kind) {
        case 'emergency':
          return setEmergency(true);
        case 'offer':
          return setOffer(action);
        case 'book':
          // Only ever the offer the patient can see; anything else is shown first.
          if (offer && offer.doctor.id === action.doctorId && offer.startAt === action.startAt)
            return doBook(offer);
          return;
        case 'show_doctors':
          onClose();
          return router.navigate({
            pathname: '/patient/doctors',
            params: {
              ...(action.specialization && { specialization: action.specialization }),
              ...(action.language && { language: action.language }),
            },
          });
        case 'open':
          onClose();
          return router.navigate(
            action.screen === 'appointments'
              ? '/patient/appointments'
              : action.screen === 'prescriptions'
                ? '/patient/medicines'
                : '/patient/home',
          );
      }
    },
    [offer, doBook, onClose],
  );

  /** One thing the patient said or typed. */
  const send = useCallback(
    async (text: string) => {
      const content = text.trim();
      if (!content || busy) return;
      show({ role: 'user', content });
      setBusy(true);
      try {
        // A turn with a doctor search takes 5-10 s, more on a slow network.
        const res = await api.post<VoiceChatResponse>(
          '/v1/voice/chat',
          { messages: history.current, languageCode: lang.current },
          undefined,
          { timeoutMs: 45_000 },
        );
        reply(res.reply, res.replyLanguage, true);
        await act(res.action);
      } catch {
        reply('Sorry, I could not answer just now. Please try again.', lang.current);
      } finally {
        setBusy(false);
      }
    },
    [busy, show, reply, act],
  );

  const onHeard = useCallback(
    async (u: Understood) => {
      if (u.languageCode) lang.current = u.languageCode;
      if (!u.transcript) return reply("Sorry, I couldn't hear that. Please try again.", lang.current);
      await send(u.transcript);
    },
    [send, reply],
  );
  const { mic, press: onMic } = useVoiceTurn(onHeard, (m) => reply(m, lang.current));

  // Opened from the floating mic: start listening at once (no greeting, it would be recorded).
  useEffect(() => {
    if (listen) void onMic();
    else void speak(GREETING, lang.current).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on open
  }, []);

  const sendTyped = () => {
    const text = typed;
    setTyped('');
    void send(text);
  };

  return (
    <View style={styles.sheet}>
      <View style={styles.header}>
        <View style={styles.avatar}>
          <Icon
            name={{ android: 'support_agent', ios: 'person.crop.circle.badge.questionmark' }}
            size={28}
            color="primary"
          />
        </View>
        <View style={{ flex: 1 }}>
          <AppText variant="heading">Receptionist</AppText>
          <AppText variant="caption" color="textMuted">
            Speak in any Indian language. I find doctors and book for you; I do not give medical advice.
          </AppText>
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel="Close" onPress={onClose} hitSlop={12}>
          <Icon name={{ android: 'close', ios: 'xmark' }} size={28} color="text" />
        </Pressable>
      </View>

      <ScrollView
        ref={scroll}
        contentContainerStyle={styles.chat}
        onContentSizeChange={() => scroll.current?.scrollToEnd({ animated: true })}
      >
        <View style={[styles.bubble, styles.theirs]}>
          <AppText>{GREETING}</AppText>
        </View>
        {turns.map((t, i) => (
          <View key={i} style={[styles.bubble, t.role === 'user' ? styles.mine : styles.theirs]}>
            <AppText color={t.role === 'user' ? 'onPrimary' : 'text'}>{t.content}</AppText>
          </View>
        ))}
        {busy && (
          <AppText color="textMuted" accessibilityLiveRegion="polite">
            Thinking…
          </AppText>
        )}
        {offer && !booked && (
          <View style={{ gap: spacing.sm }}>
            <DoctorCardView doctor={offer.doctor} onPress={() => {}} showAction={false} />
            <AppText variant="label">{formatWhen(offer.startAt)}</AppText>
            <View style={styles.row}>
              <View style={{ flex: 1 }}>
                <Button
                  label="Book this"
                  icon={{ android: 'check', ios: 'checkmark' }}
                  disabled={busy}
                  onPress={() => {
                    show({ role: 'user', content: 'Yes, book it.' });
                    void doBook(offer);
                  }}
                />
              </View>
              <View style={{ flex: 1 }}>
                <Button
                  label="Someone else"
                  variant="secondary"
                  disabled={busy}
                  onPress={() => void send('No, show me someone else.')}
                />
              </View>
            </View>
          </View>
        )}
        {booked && (
          <Button
            label="See my booking"
            onPress={() => {
              onClose();
              router.navigate('/patient/appointments');
            }}
          />
        )}
        {emergency && (
          <View style={styles.row}>
            {['108', '112'].map((n) => (
              <View key={n} style={{ flex: 1 }}>
                <Button label={`Call ${n}`} variant="danger" onPress={() => Linking.openURL(`tel:${n}`)} />
              </View>
            ))}
          </View>
        )}
      </ScrollView>

      <View style={styles.footer}>
        {cloud && <MicButton status={busy ? 'thinking' : mic} onPress={() => void onMic()} />}
        <View style={styles.row}>
          <View style={{ flex: 1 }}>
            <TextField
              label={cloud ? 'Or type' : 'Type your message'}
              value={typed}
              onChangeText={setTyped}
              onSubmitEditing={sendTyped}
              returnKeyType="send"
              placeholder="e.g. mere bete ko bukhar hai"
            />
          </View>
          <View style={{ justifyContent: 'flex-end' }}>
            <Button label="Send" variant="secondary" onPress={sendTyped} disabled={!typed.trim() || busy} />
          </View>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  sheet: { flex: 1, backgroundColor: colors.background },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    padding: spacing.md,
    backgroundColor: colors.surface,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  avatar: {
    width: 48,
    height: 48,
    borderRadius: radius.pill,
    backgroundColor: colors.primarySoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  chat: { padding: spacing.md, gap: spacing.sm },
  bubble: { maxWidth: '85%', padding: spacing.md, borderRadius: radius.lg },
  theirs: {
    alignSelf: 'flex-start',
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  mine: { alignSelf: 'flex-end', backgroundColor: colors.primary },
  row: { flexDirection: 'row', gap: spacing.sm },
  footer: {
    padding: spacing.md,
    gap: spacing.sm,
    alignItems: 'stretch',
    backgroundColor: colors.surface,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
});
