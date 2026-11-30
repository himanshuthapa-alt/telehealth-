import { ScrollView, StyleSheet } from 'react-native';
import { router } from 'expo-router';
import { PrescriptionCard } from '@/features/prescriptions/PrescriptionCard';
import { usePrescriptions } from '@/features/prescriptions/prescription-queries';
import { ICONS } from '@/features/shell/icons';
import { EmptyState, QueryState, Screen, spacing } from '@/ui';

/** Every prescription this doctor has written (drafts too); opens the consultation's prescription screen. */
export default function DoctorPrescriptions() {
  const prescriptions = usePrescriptions();
  return (
    <Screen>
      <QueryState
        query={prescriptions}
        isEmpty={(list) => list.length === 0}
        empty={
          <EmptyState
            icon={ICONS.medicines}
            title="No prescriptions yet."
            body="Prescriptions you write during consultations appear here."
          />
        }
      >
        {(list) => (
          <ScrollView contentContainerStyle={styles.list}>
            {list.map((p) => (
              <PrescriptionCard
                key={p.id}
                prescription={p}
                viewer="DOCTOR"
                onPress={() =>
                  router.push({
                    pathname: '/prescription/[consultationId]',
                    params: { consultationId: p.consultationId },
                  })
                }
              />
            ))}
          </ScrollView>
        )}
      </QueryState>
    </Screen>
  );
}

const styles = StyleSheet.create({ list: { gap: spacing.md, paddingVertical: spacing.sm } });
