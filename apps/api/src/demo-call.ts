import { DEMO_CALL_APPOINTMENT_ID } from '@telecare/shared';
import { eq } from 'drizzle-orm';
import { appointments } from './modules/appointments/appointments.schema';
import { users } from './modules/users/users.schema';
import type { Database } from './platform/db/client';

/**
 * The permanent Asha Devi ↔ Dr. Rakesh test video call: always joinable (see joinWindow).
 * Dated 2099 so it never blocks a real booking. Run by the seed and at every server start,
 * so it comes back after a demo reset or a cancel. No-op without the demo accounts.
 */
export async function ensureDemoCall(db: Database): Promise<boolean> {
  const id = async (phone: string) =>
    (await db.select({ id: users.id }).from(users).where(eq(users.phone, phone)))[0]?.id;
  const patientId = await id('+919000000001');
  const doctorId = await id('+919000000002');
  if (!patientId || !doctorId) return false;
  await db
    .insert(appointments)
    .values({
      id: DEMO_CALL_APPOINTMENT_ID,
      patientId,
      doctorId,
      startAt: new Date('2099-01-01T04:30:00Z'),
      endAt: new Date('2099-01-01T05:00:00Z'),
      reasonNote: 'Permanent test video call',
      idempotencyKey: DEMO_CALL_APPOINTMENT_ID,
    })
    .onConflictDoUpdate({ target: appointments.id, set: { status: 'BOOKED', updatedAt: new Date() } });
  return true;
}
