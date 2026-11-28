import { Redirect } from 'expo-router';
import type { Role } from '@telecare/shared';
import { session, useSession } from '@/lib/api';
import { PHARMACY_ENABLED } from '@/lib/features';
import { Button, EmptyState, Screen } from '@/ui';

const HOME = {
  PATIENT: '/patient/home',
  DOCTOR: '/doctor/today',
  PHARMACY_ADMIN: '/pharmacy/orders',
  ADMIN: '/admin/doctors',
} as const satisfies Record<Role, string>;

/** Entry point: sends each user to the right place. */
export default function Index() {
  const state = useSession();
  if (state.status !== 'signedIn') return <Redirect href="/welcome" />;
  if (state.user.role === 'PHARMACY_ADMIN' && !PHARMACY_ENABLED)
    return (
      <Screen edges={['top']}>
        <EmptyState
          icon={{ android: 'storefront', ios: 'storefront' }}
          title="Pharmacy is switched off for now."
          body="Patients buy medicines at any chemist using their prescription."
        />
        <Button label="Log out" variant="secondary" onPress={() => void session.logout()} />
      </Screen>
    );
  return <Redirect href={HOME[state.user.role]} />;
}
