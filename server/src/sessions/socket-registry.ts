import type { Socket } from 'socket.io';

export interface SessionDisconnector {
  disconnectSession(sessionId: string, reason: string): void;
  disconnectDevice?(deviceId: string, reason: string): void;
  disconnectUser?(userId: string, reason: string): void;
}

export interface TrackedSocketMeta {
  sessionId: string;
  userId?: string;
  deviceId?: string;
}

function addToMap(map: Map<string, Set<Socket>>, key: string, socket: Socket): void {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(socket);
}

function removeFromMap(map: Map<string, Set<Socket>>, key: string, socket: Socket): void {
  const set = map.get(key);
  if (!set) return;
  set.delete(socket);
  if (set.size === 0) map.delete(key);
}

/**
 * Tracks active Socket.IO connections per session, device and user so revocation (logout,
 * refresh reuse, device/session revoke, user disable) and JWT expiration disconnect sockets
 * promptly, with an optional safety sweep (<=5s).
 */
export class SessionSocketRegistry implements SessionDisconnector {
  private readonly bySession = new Map<string, Set<Socket>>();
  private readonly byDevice = new Map<string, Set<Socket>>();
  private readonly byUser = new Map<string, Set<Socket>>();
  private readonly metaBySocket = new WeakMap<Socket, TrackedSocketMeta>();
  private readonly timers = new WeakMap<Socket, NodeJS.Timeout>();
  private sweepTimer: NodeJS.Timeout | null = null;
  private sweeping = false;

  constructor(private readonly now: () => Date = () => new Date()) {}

  track(socket: Socket, sessionId: string, expiresAtMs: number, extra?: { userId?: string; deviceId?: string }): void {
    const meta: TrackedSocketMeta = {
      sessionId,
      ...(extra?.userId ? { userId: extra.userId } : {}),
      ...(extra?.deviceId ? { deviceId: extra.deviceId } : {})
    };
    this.metaBySocket.set(socket, meta);
    addToMap(this.bySession, sessionId, socket);
    if (meta.deviceId) addToMap(this.byDevice, meta.deviceId, socket);
    if (meta.userId) addToMap(this.byUser, meta.userId, socket);

    const remainingMs = Math.max(0, expiresAtMs - this.now().getTime());
    const timer = setTimeout(() => {
      this.evictSocket(socket, 'access_expired');
    }, remainingMs);
    timer.unref();
    this.timers.set(socket, timer);

    socket.once('disconnect', () => {
      this.cleanupSocket(socket);
    });
  }

  disconnectSession(sessionId: string, reason: string): void {
    const sockets = this.bySession.get(sessionId);
    if (!sockets) return;
    for (const socket of [...sockets]) {
      this.evictSocket(socket, reason);
    }
  }

  disconnectDevice(deviceId: string, reason: string): void {
    const sockets = this.byDevice.get(deviceId);
    if (!sockets) return;
    for (const socket of [...sockets]) {
      this.evictSocket(socket, reason);
    }
  }

  disconnectUser(userId: string, reason: string): void {
    const sockets = this.byUser.get(userId);
    if (!sockets) return;
    for (const socket of [...sockets]) {
      this.evictSocket(socket, reason);
    }
  }

  startSweep(
    isUsable: (sessionId: string, userId: string, deviceId: string, now: Date) => Promise<boolean>,
    intervalMs = 5_000
  ): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      if (this.sweeping) return;
      this.sweeping = true;
      void this.sweepOnce(isUsable).finally(() => {
        this.sweeping = false;
      });
    }, intervalMs);
    this.sweepTimer.unref();
  }

  async sweepOnce(
    isUsable: (sessionId: string, userId: string, deviceId: string, now: Date) => Promise<boolean>
  ): Promise<void> {
    const now = this.now();
    const seen = new Map<string, { userId: string; deviceId: string }>();
    for (const [sessionId, sockets] of this.bySession.entries()) {
      for (const socket of sockets) {
        const meta = this.metaBySocket.get(socket);
        if (meta?.userId && meta.deviceId) {
          seen.set(sessionId, { userId: meta.userId, deviceId: meta.deviceId });
          break;
        }
      }
    }
    for (const [sessionId, info] of seen.entries()) {
      try {
        const ok = await isUsable(sessionId, info.userId, info.deviceId, now);
        if (!ok) this.disconnectSession(sessionId, 'session_revoked');
      } catch {
        // Keep trying on next sweep tick.
      }
    }
  }

  close(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    for (const sockets of this.bySession.values()) {
      for (const socket of sockets) {
        const timer = this.timers.get(socket);
        if (timer) {
          clearTimeout(timer);
          this.timers.delete(socket);
        }
      }
    }
    this.bySession.clear();
    this.byDevice.clear();
    this.byUser.clear();
  }

  private evictSocket(socket: Socket, reason: string): void {
    const meta = this.metaBySocket.get(socket);
    this.cleanupSocket(socket);
    if (meta) {
      socket.emit('session.revoked', { sessionId: meta.sessionId, reason });
    }
    socket.disconnect(true);
  }

  private cleanupSocket(socket: Socket): void {
    const timer = this.timers.get(socket);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(socket);
    }
    const meta = this.metaBySocket.get(socket);
    if (!meta) return;
    removeFromMap(this.bySession, meta.sessionId, socket);
    if (meta.deviceId) removeFromMap(this.byDevice, meta.deviceId, socket);
    if (meta.userId) removeFromMap(this.byUser, meta.userId, socket);
  }
}
