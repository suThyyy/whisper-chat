/*
 * Wiring for attachments, message controls (recall / delete-for-me / clear) and the maintenance
 * jobs. Without `deps` every route is registered fail-closed (401), no volume is touched and no
 * job runs, until the auth, devices and chats modules provide real implementations.
 */
import type { FastifyInstance } from 'fastify';
import type { InboxNotifier } from '../events/inbox.js';
import { MaintenanceJobs } from '../jobs/maintenance.js';
import type { MaintenanceStore } from '../jobs/store.js';
import { controlRoutes } from '../messages/control-routes.js';
import { ControlService } from '../messages/control-service.js';
import type { ControlStore } from '../messages/control-store.js';
import {
  denyAllTokens,
  emptyChats,
  emptyDeviceKeys,
  type AccessTokenVerifier,
  type ChatDirectory,
  type DeviceKeyDirectory
} from '../messages/ports.js';
import { fileRoutes } from './routes.js';
import { FileService } from './service.js';
import type { FileStore } from './store.js';
import type { FileVolume } from './volume.js';

export interface FilesDeps {
  tokens: AccessTokenVerifier;
  deviceKeys: DeviceKeyDirectory;
  chats: ChatDirectory;
  files: FileStore & MaintenanceStore;
  controls: ControlStore;
  volume: FileVolume;
  /**
   * Real-time hint for recall events, normally `{ notify: (e) => messaging.notify(e) }` with the
   * MessageService from registerMessaging (same socket channel as messages); /sync is durable.
   */
  notifier?: InboxNotifier;
  now?: () => Date;
  /** Start the 30 s expiry / orphan jobs (default true). */
  startJobs?: boolean;
}

export interface FilesSlice {
  files: FileService | null;
  controls: ControlService | null;
  jobs: MaintenanceJobs | null;
}

const failClosedControls: ControlStore = {
  getMessage: async () => null,
  recall: async () => ({ kind: 'not_found' }),
  hide: async () => undefined,
  clear: async () => 0n
};

export function registerFilesSlice(app: FastifyInstance, deps?: FilesDeps): FilesSlice {
  const tokens = deps?.tokens ?? denyAllTokens;
  const chats = deps?.chats ?? emptyChats;
  const controls = new ControlService({
    store: deps?.controls ?? failClosedControls,
    chats,
    deviceKeys: deps?.deviceKeys ?? emptyDeviceKeys,
    ...(deps?.notifier ? { notifier: deps.notifier } : {}),
    ...(deps?.now ? { now: deps.now } : {})
  });
  const files = deps
    ? new FileService({ store: deps.files, volume: deps.volume, chats, ...(deps.now ? { now: deps.now } : {}) })
    : null;
  void app.register(async (scope) => controlRoutes(scope, { controls, tokens }), { prefix: '/v1' });
  // Without deps the same paths exist, but the deny-all verifier rejects every request first.
  void app.register(async (scope) => fileRoutes(scope, { files, tokens }), { prefix: '/v1' });

  let jobs: MaintenanceJobs | null = null;
  if (deps) {
    jobs = new MaintenanceJobs({
      store: deps.files,
      volume: deps.volume,
      ...(deps.now ? { now: deps.now } : {}),
      onError: (error) => app.log.error({ errName: error instanceof Error ? error.name : 'Error' }, 'maintenance job failed')
    });
    const started = jobs;
    app.addHook('onReady', async () => {
      await deps.volume.init();
      if (deps.startJobs !== false) started.start();
    });
    app.addHook('onClose', async () => started.stop());
  }
  return { files, controls: deps ? controls : null, jobs };
}

export { FileVolume } from './volume.js';
export { InMemoryFileStore } from './memory-store.js';
export { PrismaFileStore } from './prisma-store.js';
export { FileService } from './service.js';
export { InMemoryControlStore, PrismaControlStore } from '../messages/control-store.js';
