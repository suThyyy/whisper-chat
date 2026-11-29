/*
 * Live stack smoke test: uses src/security + src/platform/security/authSigning to generate
 * real X25519 + Ed25519 device keys, sign deviceBundle and one-use challenge proofs,
 * register 2 accounts over HTTPS against the real gateway, verify GET /v1/me for both,
 * and verify login + GET /v1/me on an approved device.
 *
 * Usage (from repo root):
 *   NODE_EXTRA_CA_CERTS=infra/public/ca.crt node server/node_modules/tsx/dist/cli.mjs scripts/smoke-auth.mjs
 *   (optional: --base-url=https://localhost:8443/v1)
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// eslint-disable-next-line import/extensions
import securityPkg from '../src/security/index.js';
// eslint-disable-next-line import/extensions
import signingPkg from '../src/platform/security/authSigning.js';

const { generateDeviceKeys } = securityPkg.default || securityPkg;
const { signDeviceBundle, signAuthProof } = signingPkg.default || signingPkg;

const argBase = process.argv.find((a) => a.startsWith('--base-url='));
const baseUrl = (argBase ? argBase.slice('--base-url='.length) : process.env.WC_SMOKE_BASE_URL || 'https://localhost:8443/v1').replace(/\/$/, '');

if (!baseUrl.startsWith('https://')) {
  console.error('Refusing non-HTTPS base URL:', baseUrl);
  process.exit(2);
}

async function requestChallenge(purpose) {
  const res = await fetch(`${baseUrl}/auth/challenge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ purpose }),
  });
  const body = await res.json();
  assert.equal(res.status, 201, `POST /auth/challenge(${purpose}) expected 201, got ${res.status}: ${JSON.stringify(body)}`);
  return body;
}

async function registerAndVerifyMe({ label, email, password, displayName }) {
  const deviceId = randomUUID();
  const keyVersion = 1;
  const keys = generateDeviceKeys();
  const deviceBundle = signDeviceBundle({
    deviceId,
    keyVersion,
    keys,
    displayName: `${label} Smoke Device`,
  });

  const challenge = await requestChallenge('enroll');
  const proof = signAuthProof({ challenge, purpose: 'enroll', deviceId, keys });

  const regRes = await fetch(`${baseUrl}/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, displayName, deviceBundle, proof }),
  });
  const regBody = await regRes.json();
  assert.equal(regRes.status, 201, `POST /auth/register(${label}) expected 201, got ${regRes.status}: ${JSON.stringify(regBody)}`);
  assert.equal(typeof regBody.accessToken, 'string');
  assert.equal(typeof regBody.refreshToken, 'string');
  assert.equal(regBody.deviceId, deviceId);

  const meRes = await fetch(`${baseUrl}/me`, {
    method: 'GET',
    headers: { authorization: `Bearer ${regBody.accessToken}` },
  });
  const meBody = await meRes.json();
  assert.equal(meRes.status, 200, `GET /me(${label}) expected 200, got ${meRes.status}: ${JSON.stringify(meBody)}`);
  assert.equal(meBody.displayName, displayName);
  assert.equal(meBody.email, undefined, 'GET /me must not leak email');
  assert.equal(meBody.passwordHash, undefined, 'GET /me must not leak passwordHash');

  return {
    label,
    email,
    deviceId,
    keys,
    deviceBundle,
    userId: meBody.id,
    displayName: meBody.displayName,
    registerStatus: regRes.status,
    registerRequestId: regRes.headers.get('x-request-id') || null,
    meStatus: meRes.status,
    meRequestId: meRes.headers.get('x-request-id') || null,
  };
}

async function loginAndVerifyMe(account, password) {
  const challenge = await requestChallenge('login');
  const proof = signAuthProof({
    challenge,
    purpose: 'login',
    deviceId: account.deviceId,
    keys: account.keys,
  });

  const loginRes = await fetch(`${baseUrl}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: account.email,
      password,
      deviceBundle: account.deviceBundle,
      proof,
    }),
  });
  const loginBody = await loginRes.json();
  assert.equal(loginRes.status, 200, `POST /auth/login(${account.label}) expected 200, got ${loginRes.status}: ${JSON.stringify(loginBody)}`);
  assert.equal(typeof loginBody.accessToken, 'string');

  const meRes = await fetch(`${baseUrl}/me`, {
    method: 'GET',
    headers: { authorization: `Bearer ${loginBody.accessToken}` },
  });
  const meBody = await meRes.json();
  assert.equal(meRes.status, 200, `GET /me after login(${account.label}) expected 200, got ${meRes.status}`);
  assert.equal(meBody.id, account.userId);

  return {
    loginStatus: loginRes.status,
    loginRequestId: loginRes.headers.get('x-request-id') || null,
    meAfterLoginStatus: meRes.status,
    meAfterLoginRequestId: meRes.headers.get('x-request-id') || null,
  };
}

async function main() {
  const tag = Date.now().toString(36);
  const smokePass = `Smoke-Only-Test-${tag}-2026!`;

  console.log(`[smoke-auth] Target: ${baseUrl}`);
  const an = await registerAndVerifyMe({
    label: 'An',
    email: `smoke-an-${tag}@demo.local`,
    password: smokePass,
    displayName: 'Smoke An',
  });
  console.log(`[PASS] Register + GET /me (An): userId=${an.userId} reg=${an.registerStatus} me=${an.meStatus}`);

  const binh = await registerAndVerifyMe({
    label: 'Binh',
    email: `smoke-binh-${tag}@demo.local`,
    password: smokePass,
    displayName: 'Smoke Binh',
  });
  console.log(`[PASS] Register + GET /me (Binh): userId=${binh.userId} reg=${binh.registerStatus} me=${binh.meStatus}`);

  const loginResult = await loginAndVerifyMe(an, smokePass);
  console.log(`[PASS] Login + GET /me (An approved device): login=${loginResult.loginStatus} me=${loginResult.meAfterLoginStatus}`);

  // Summary without any tokens, passwords, or private keys
  console.log(
    JSON.stringify({
      ok: true,
      target: baseUrl,
      accounts: [
        {
          label: an.label,
          userId: an.userId,
          displayName: an.displayName,
          registerStatus: an.registerStatus,
          registerRequestId: an.registerRequestId,
          meStatus: an.meStatus,
          meRequestId: an.meRequestId,
          ...loginResult,
        },
        {
          label: binh.label,
          userId: binh.userId,
          displayName: binh.displayName,
          registerStatus: binh.registerStatus,
          registerRequestId: binh.registerRequestId,
          meStatus: binh.meStatus,
          meRequestId: binh.meRequestId,
        },
      ],
    })
  );
}

main().catch((err) => {
  console.error('[FAIL] smoke-auth:', err && err.message ? err.message : String(err));
  process.exit(1);
});
