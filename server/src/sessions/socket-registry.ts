import type { Socket } from 'socket.io';

export interface SessionDisconnector {
  disconnectSession(sessionId: string, reason: string): void;
}

/**
 * Tracks active Socket.IO connections per session so revocation (logout, refresh reuse,
 * device/session revoke) and JWT expiration disconnect sockets promptly.
 */
export class SessionSocketRegistry implements SessionDisconnector {
  private readonly bySession = new Map<string, Set<Socket>>();
  private readonly timers = new WeakMap<Socket, NodeJS.Timeout>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  track(socket: Socket, sessionId: string, expiresAtMs: number): void {
    let sockets = this.bySession.get(sessionId);
    if (!sockets) {
      sockets = new Set();
      this.bySession.set(sessionId, sockets);
    }
    sockets.add(socket);

    const remainingMs = Math.max(0, expiresAtMs - this.now().getTime());
    const timer = setTimeout(() => {
      socket.emit('session.revoked', { sessionId, reason: 'access_expired' });
      socket.disconnect(true);
    }, remainingMs);
    timer.unref();
    this.timers.set(socket, timer);

    socket.once('disconnect', () => {
      const existingTimer = this.timers.get(socket);
      if (existingTimer) {
        clearTimeout(existingTimer);
        this.timers.delete(socket);
      }
      const set = this.bySession.get(sessionId);
      if (!set) return;
      set.delete(socket);
      if (set.size === 0) this.bySession.delete(sessionId);
    });
  }

  disconnectSession(sessionId: string, reason: string): void {
    const sockets = this.bySession.get(sessionId);
    if (!sockets) return;
    for (const socket of [...sockets]) {
      const timer = this.timers.get(socket);
      if (timer) {
        clearTimeout(timer);
        this.timers.delete(socket);
      }
      socket.emit('session.revoked', { sessionId, reason });
      socket.disconnect(true);
    }
    this.bySession.delete(sessionId);
  }

  close(): void {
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
  }
}
