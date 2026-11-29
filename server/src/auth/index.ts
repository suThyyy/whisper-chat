import type { FastifyInstance } from 'fastify';
import { DeviceSessionService, deviceSessionRoutes, StoreDeviceKeyDirectory } from '../devices/index.js';
import type { ReauthVerifier } from '../groups/service.js';
import { RateLimiter, type RateLimitStore } from '../rate-limit/index.js';
import { SessionAccessTokenVerifier, SessionReauthVerifier, type SessionDisconnector } from '../sessions/index.js';
import { userRoutes } from '../users/index.js';
import { AccessTokens, type JwtKeySet } from './jwt.js';
import { PasswordHasher } from './password.js';
import { authRoutes } from './routes.js';
import { AuthService } from './service.js';
import type { AuthStore } from './store.js';

export interface RegisterAuthDeps {
  store: AuthStore;
  rateLimitStore: RateLimitStore;
  jwtKeys: JwtKeySet;
  hmacKey: Uint8Array;
  hasher?: PasswordHasher;
  disconnector?: SessionDisconnector;
  now?: () => Date;
}

export interface AuthSlice {
  service: AuthService;
  devices: DeviceSessionService;
  tokens: AccessTokens;
  verifier: SessionAccessTokenVerifier;
  reauth: ReauthVerifier;
  deviceKeys: StoreDeviceKeyDirectory;
  limiter: RateLimiter;
}

export function registerAuth(app: FastifyInstance, deps: RegisterAuthDeps): AuthSlice {
  const now = deps.now ?? (() => new Date());
  const tokens = new AccessTokens(deps.jwtKeys, now);
  const hasher = deps.hasher ?? new PasswordHasher();
  const limiter = new RateLimiter(deps.rateLimitStore, deps.hmacKey, now);
  const verifier = new SessionAccessTokenVerifier(tokens, deps.store, now);
  const reauth = new SessionReauthVerifier(tokens, deps.store, now);
  const deviceKeys = new StoreDeviceKeyDirectory(deps.store);
  const service = new AuthService({
    store: deps.store,
    tokens,
    hasher,
    limiter,
    ...(deps.disconnector ? { disconnector: deps.disconnector } : {}),
    now
  });
  const devices = new DeviceSessionService({
    store: deps.store,
    limiter,
    ...(deps.disconnector ? { disconnector: deps.disconnector } : {}),
    now
  });

  void app.register(async (scope) => authRoutes(scope, { service, tokens: verifier }), { prefix: '/v1' });
  void app.register(async (scope) => userRoutes(scope, { service, tokens: verifier }), { prefix: '/v1' });
  void app.register(async (scope) => deviceSessionRoutes(scope, { service: devices, tokens: verifier }), { prefix: '/v1' });

  return { service, devices, tokens, verifier, reauth, deviceKeys, limiter };
}

export * from './errors.js';
export * from './jwt.js';
export * from './memory-store.js';
export * from './password.js';
export * from './prisma-store.js';
export * from './routes.js';
export * from './service.js';
export * from './signing.js';
export * from './store.js';
export * from './validation.js';
