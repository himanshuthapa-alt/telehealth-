import express from 'express';
import type { Database } from './platform/db/client';
import type { Logger } from './platform/logger';
import { createAccessTokens, createAuthGuards } from './platform/http/auth';
import { errorHandler, notFoundHandler } from './platform/http/errors';
import { requestContext } from './platform/http/request-context';
import { healthRoutes } from './modules/health/health.routes';
import { createAuditLog } from './modules/audit/audit';
import { createRefreshTokenRepository, createResetCodeRepository } from './modules/auth/auth.repository';
import { authRoutes } from './modules/auth/auth.routes';
import { createAuthService, type AuthRepos } from './modules/auth/auth.service';
import type { ResetCodeDelivery } from './modules/auth/reset-code-delivery';
import { createUsersRepository } from './modules/users/users.repository';
import { createPatientProfileRepository } from './modules/users/patient-profile.repository';
import { usersRoutes } from './modules/users/users.routes';
import { createDoctorProfileRepository } from './modules/users/doctor-profile.repository';
import { doctorProfileRoutes } from './modules/users/doctor-profile.routes';
import { createDoctorDirectory } from './modules/discovery/discovery.repository';
import { createPractoDirectory } from './modules/discovery/discovery.practo';
import { discoveryRoutes } from './modules/discovery/discovery.routes';
import { createScheduleRepository } from './modules/scheduling/scheduling.repository';
import { schedulingRoutes } from './modules/scheduling/scheduling.routes';
import { createSlotService } from './modules/scheduling/slot-service';
import { createAppointmentRepository } from './modules/appointments/appointments.repository';
import { appointmentRoutes } from './modules/appointments/appointments.routes';
import { createAppointmentService } from './modules/appointments/appointments.service';
import { createConsultationRepository } from './modules/consultations/consultations.repository';
import { consultationRoutes } from './modules/consultations/consultations.routes';
import { p2pRoutes, type TurnServer } from './modules/consultations/p2p';
import {
  createConsultationService,
  type ConsultationService,
} from './modules/consultations/consultations.service';
import { createNotifier } from './modules/consultations/notifier';
import type { VideoProvider } from './modules/consultations/video';
import { createMedicineCatalog } from './modules/pharmacy/medicines.repository';
import { medicineRoutes } from './modules/pharmacy/medicines.routes';
import { createPrescriptionRepository } from './modules/prescriptions/prescriptions.repository';
import { prescriptionRoutes } from './modules/prescriptions/prescriptions.routes';
import { createPrescriptionService } from './modules/prescriptions/prescriptions.service';
import { createOrderRepository } from './modules/orders/orders.repository';
import { createOrderService } from './modules/orders/orders.service';
import { orderRoutes } from './modules/orders/orders.routes';
import { createNotifications } from './modules/notifications/notifications';
import { speechRoutes } from './modules/speech/speech.routes';
import { createVoiceAssistant, type ChatModel } from './modules/voice/assistant';
import { voiceRoutes } from './modules/voice/voice.routes';
import type { Sarvam } from './modules/voice/sarvam';
import { addDays, istInstant, type DoctorSource, type FulfillmentSource } from '@telecare/shared';

export interface AppDeps {
  logger: Logger;
  version: string;
  pingDatabase: () => Promise<void>;
  db: Database;
  jwtSecret: string;
  /** TURN relay for P2P video; null = direct connections only. */
  turn?: TurnServer | null;
  resetCodeDelivery: ResetCodeDelivery;
  /** The clock for booking rules. Tests pass a fixed one. */
  now?: () => Date;
  /** null = consultations run in chat only. */
  video: VideoProvider | null;
  /** Chatterbox TTS service base URL for voice output. */
  ttsBaseUrl: string;
  /** Indian-language voice (Sarvam AI). null = on-device recognition + Chatterbox only. */
  sarvam?: Sarvam | null;
  /** The AI receptionist's model (OpenAI with tools). null = the scripted receptionist. */
  voiceChat?: ChatModel | null;
  /** Which doctor directory to serve: 'local' (Postgres) or 'practo' (external stub). */
  doctorProvider: DoctorSource;
  /** Who fulfils orders: 'local' (pharmacy queue) or 'partner' (external stub). */
  fulfillmentProvider: FulfillmentSource;
  /** Browser origins allowed to call the API (the web build). Native apps don't need CORS. */
  corsOrigins?: string[];
}

/**
 * Composes the HTTP application. Dependencies are passed in (not imported),
 * so tests can build the app with fakes and modules stay decoupled.
 */
/** The Express app; `app.locals.sweepConsultations` is the consultation closer (see server.ts). */
export function createApp(deps: AppDeps) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use(requestContext(deps.logger));
  // Bearer tokens only (no cookies), so CORS just has to name the allowed web origins.
  const corsOrigins = new Set(deps.corsOrigins ?? []);
  app.use((req, res, next) => {
    const origin = req.get('origin');
    if (origin && corsOrigins.has(origin)) {
      res.set({
        'Access-Control-Allow-Origin': origin,
        Vary: 'Origin',
        'Access-Control-Allow-Headers': 'authorization, content-type, idempotency-key',
        'Access-Control-Allow-Methods': 'GET, POST, PATCH, PUT, DELETE',
        'Access-Control-Max-Age': '600',
      });
      if (req.method === 'OPTIONS') return void res.status(204).end();
    }
    next();
  });
  app.use(express.json({ limit: '100kb' }));

  const repos = (db: Parameters<typeof createAuditLog>[0]): AuthRepos => ({
    users: createUsersRepository(db),
    refreshTokens: createRefreshTokenRepository(db),
    resetCodes: createResetCodeRepository(db),
    audit: createAuditLog(db),
    doctorProfiles: createDoctorProfileRepository(db),
  });
  const accessTokens = createAccessTokens(deps.jwtSecret);
  const guards = createAuthGuards(
    accessTokens,
    createAuditLog(deps.db),
    createDoctorProfileRepository(deps.db).isBlocked,
  );
  const authService = createAuthService({
    repos: repos(deps.db),
    inTransaction: (work) => deps.db.transaction((tx) => work(repos(tx))),
    accessTokens,
    resetCodeDelivery: deps.resetCodeDelivery,
  });

  app.use(healthRoutes({ version: deps.version, pingDatabase: deps.pingDatabase }));
  app.use(authRoutes(authService, guards));
  app.use(usersRoutes(createPatientProfileRepository(deps.db), guards));
  const now = deps.now ?? (() => new Date());
  const inbox = createNotifications(deps.db);
  app.use(inbox.routes(guards));
  app.use(
    doctorProfileRoutes(
      createDoctorProfileRepository(deps.db, now),
      createAuditLog(deps.db),
      guards,
      inbox.notify,
    ),
  );
  const directory =
    deps.doctorProvider === 'practo' ? createPractoDirectory() : createDoctorDirectory(deps.db, now);
  const schedule = createScheduleRepository(deps.db);
  const appointmentRepo = createAppointmentRepository(deps.db, now);
  const slots = createSlotService({ schedule, busy: appointmentRepo.busy, now });

  app.use(discoveryRoutes(directory, guards));
  app.use(
    schedulingRoutes(
      {
        schedule,
        slots,
        doctorExists: async (id) => (await directory.get(id)) !== null,
        bookedOnDate: (doctorId, date) =>
          appointmentRepo.countBooked(doctorId, istInstant(date, 0), istInstant(addDays(date, 1), 0)),
      },
      guards,
    ),
  );
  const consultationService = createConsultationService({
    repo: createConsultationRepository(deps.db),
    appointments: appointmentRepo,
    video: deps.video,
    notifier: createNotifier(),
    audit: createAuditLog(deps.db),
    now,
  });
  app.use(consultationRoutes(consultationService, guards));
  app.use(p2pRoutes(deps.jwtSecret, deps.turn ?? null)); // free direct video call page + signalling
  const catalog = createMedicineCatalog(deps.db);
  app.use(medicineRoutes(catalog, guards));
  const prescriptionRepo = createPrescriptionRepository(deps.db, now);
  app.use(
    prescriptionRoutes(
      createPrescriptionService({
        repo: prescriptionRepo,
        consultations: consultationService,
        catalog,
        audit: createAuditLog(deps.db),
        now,
        notify: inbox.notify,
      }),
      guards,
    ),
  );
  // The server runs this every minute to close consultations whose window has passed.
  app.locals.sweepConsultations = consultationService.sweep;
  app.use(
    appointmentRoutes(
      createAppointmentService({
        repo: appointmentRepo,
        slots,
        audit: createAuditLog(deps.db),
        now,
        notify: inbox.notify,
      }),
      guards,
    ),
  );
  const orderService = createOrderService({
    repo: createOrderRepository(deps.db),
    prescriptions: prescriptionRepo,
    audit: createAuditLog(deps.db),
    now,
    fulfillmentProvider: deps.fulfillmentProvider,
    notify: inbox.notify,
  });
  app.use(orderRoutes(orderService, guards));
  app.use(speechRoutes(deps.ttsBaseUrl, deps.sarvam ?? null));
  const freeTimes = async (doctorId: string, days: number) =>
    (await slots.freeDays(doctorId, slots.today(), days)).flatMap((d) => d.slots.map((s) => s.startAt));
  const assistant = deps.voiceChat
    ? createVoiceAssistant({ chat: deps.voiceChat, directory, freeTimes, now })
    : null;
  app.use(voiceRoutes(guards, deps.sarvam ?? null, deps.logger, assistant));

  app.use(notFoundHandler);
  app.use(errorHandler(deps.logger));
  return app;
}

export type SweepConsultations = ConsultationService['sweep'];
