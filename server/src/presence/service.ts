import type { Server as SocketServer, Socket } from 'socket.io';
import type { AccessStore } from '../chats/store.js';
import type { AuthContext } from '../messages/ports.js';
import { badRequest, normalizeUuid } from '../policy/index.js';
import { RULES, type RateLimiter } from '../rate-limit/limiter.js';

export const PRESENCE_GRACE_MS = 10_000;
export const MAX_PRESENCE_QUERY_IDS = 10;

export interface PresenceWire {
  userId: string;
  online: boolean;
  lastSeen: number;
}

export interface PresenceServiceDeps {
  io: SocketServer;
  store: AccessStore;
  limiter?: RateLimiter;
  graceMs?: number;
  now?: () => Date;
}

const userRoom = (userId: string): string => `user:${userId}`;

export class PresenceService {
  private readonly now: () => Date;
  private readonly graceMs: number;
  private readonly socketsByUser = new Map<string, Set<Socket>>();
  private readonly onlineUsers = new Set<string>();
  private readonly lastSeenByUser = new Map<string, number>();
  private readonly graceTimers = new Map<string, NodeJS.Timeout>();

  constructor(private readonly deps: PresenceServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    this.graceMs = deps.graceMs ?? PRESENCE_GRACE_MS;
  }

  onConnect(socket: Socket, userId: string): void {
    void socket.join(userRoom(userId));

    const pendingTimer = this.graceTimers.get(userId);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.graceTimers.delete(userId);
    }

    let set = this.socketsByUser.get(userId);
    if (!set) {
      set = new Set();
      this.socketsByUser.set(userId, set);
    }
    set.add(socket);

    const nowMs = this.now().getTime();
    this.lastSeenByUser.set(userId, nowMs);

    const becameOnline = !this.onlineUsers.has(userId);
    if (becameOnline) {
      this.onlineUsers.add(userId);
      void this.broadcast(userId, true, nowMs);
    }

    socket.once('disconnect', () => {
      this.onDisconnect(socket, userId);
    });
  }

  private onDisconnect(socket: Socket, userId: string): void {
    const set = this.socketsByUser.get(userId);
    if (set) {
      set.delete(socket);
      if (set.size === 0) this.socketsByUser.delete(userId);
    }
    if ((this.socketsByUser.get(userId)?.size ?? 0) > 0) return;

    this.lastSeenByUser.set(userId, this.now().getTime());
    if (this.graceTimers.has(userId)) return;

    const timer = setTimeout(() => {
      this.graceTimers.delete(userId);
      if ((this.socketsByUser.get(userId)?.size ?? 0) > 0) return;
      if (!this.onlineUsers.has(userId)) return;
      this.onlineUsers.delete(userId);
      const offlineMs = this.now().getTime();
      this.lastSeenByUser.set(userId, offlineMs);
      void this.broadcast(userId, false, offlineMs);
    }, this.graceMs);
    timer.unref();
    this.graceTimers.set(userId, timer);
  }

  private async broadcast(userId: string, online: boolean, lastSeen: number): Promise<void> {
    try {
      const peers = await this.deps.store.listPresencePeers(userId);
      if (this.onlineUsers.has(userId) !== online) return;
      const payload: PresenceWire = { userId, online, lastSeen };
      for (const peerId of peers) {
        this.deps.io.to(userRoom(peerId)).emit('presence.changed', payload);
      }
    } catch {
      // Presence hints are best-effort; GET /presence remains authoritative.
    }
  }

  isOnline(userId: string): boolean {
    return this.onlineUsers.has(userId);
  }

  async query(auth: AuthContext, rawUserIds: string | undefined): Promise<PresenceWire[]> {
    if (this.deps.limiter) {
      await this.deps.limiter.consume([RULES.presenceDevice, auth.deviceId]);
    }
    if (typeof rawUserIds !== 'string' || rawUserIds.trim().length === 0) {
      throw badRequest('BAD_REQUEST', 'userIds query parameter is required');
    }
    const parts = rawUserIds.split(',');
    if (parts.length === 0 || parts.length > MAX_PRESENCE_QUERY_IDS) {
      throw badRequest('BAD_REQUEST', `userIds must contain 1..${MAX_PRESENCE_QUERY_IDS} UUIDs`);
    }
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const part of parts) {
      const id = normalizeUuid(part.trim());
      if (!id) throw badRequest('BAD_REQUEST', 'userIds must contain valid UUIDs');
      if (!seen.has(id)) {
        seen.add(id);
        unique.push(id);
      }
    }
    const allowed = await this.deps.store.filterPresenceTargets(auth.userId, unique);
    return allowed.map((userId) => ({
      userId,
      online: this.onlineUsers.has(userId),
      lastSeen: this.lastSeenByUser.get(userId) ?? 0
    }));
  }

  close(): void {
    for (const timer of this.graceTimers.values()) {
      clearTimeout(timer);
    }
    this.graceTimers.clear();
    this.socketsByUser.clear();
    this.onlineUsers.clear();
  }
}
