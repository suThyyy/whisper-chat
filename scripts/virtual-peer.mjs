/*
 * Virtual peer CLI for live E2EE testing against https://127.0.0.1:8443 with strict CA verification.
 * Uses real src/security (X25519 + Ed25519 + AES-256-GCM + WCFILE1 + signed recall controls)
 * and persists state/device keys only under infra/secrets/virtual-peer/ (gitignored).
 *
 * Usage:
 *   node server/node_modules/tsx/dist/cli.mjs scripts/virtual-peer.mjs <command> [options]
 */
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// eslint-disable-next-line import/extensions
import signingPkg from '../src/platform/security/authSigning.js';
// eslint-disable-next-line import/extensions
import securityPkg from '../src/security/index.js';
// eslint-disable-next-line import/extensions
import chatsPkg from '../src/services/l2Chats.js';

const {
  createRecallControl,
  decryptFile,
  decryptMessage,
  deviceKeysFromSecrets,
  encryptFile,
  encryptMessage,
  exportDeviceSecrets,
  formatFingerprint,
  generateDeviceKeys,
  importDeviceSecrets,
  makeAttachmentPlaintext,
  makeTextPlaintext,
  safetyNumber,
  verifyRecallControl,
} = securityPkg.default || securityPkg;
const { signAuthProof, signDeviceBundle } = signingPkg.default || signingPkg;
const { parseRosterResponse } = chatsPkg.default || chatsPkg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_BASE_URL = 'https://127.0.0.1:8443/v1';
const DEFAULT_CA_PATH = path.join(REPO_ROOT, 'infra', 'public', 'ca.crt');
const STATE_DIR = path.join(REPO_ROOT, 'infra', 'secrets', 'virtual-peer');

// Minimal valid 1x1 JPEG without EXIF/metadata segments.
const MINIMAL_JPEG_BASE64 =
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};
  for (const arg of argv) {
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq >= 0) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        flags[arg.slice(2)] = true;
      }
    } else {
      positionals.push(arg);
    }
  }
  return { command: positionals[0] || 'help', flags, positionals: positionals.slice(1) };
}

function createCaFetch({ caPath = DEFAULT_CA_PATH } = {}) {
  if (!fs.existsSync(caPath)) {
    throw new Error(`Missing CA certificate: ${caPath}`);
  }
  const ca = fs.readFileSync(caPath);

  return async function caFetch(urlString, init = {}) {
    const url = new URL(urlString);
    if (url.protocol !== 'https:') {
      throw new Error(`Refusing non-HTTPS URL: ${urlString}`);
    }

    const method = init.method || 'GET';
    const headers = { ...(init.headers || {}) };
    let bodyBuf = null;
    if (init.body !== undefined && init.body !== null) {
      if (init.body instanceof Uint8Array || Buffer.isBuffer(init.body)) {
        bodyBuf = Buffer.from(init.body);
      } else if (init.body instanceof ArrayBuffer) {
        bodyBuf = Buffer.from(init.body);
      } else {
        bodyBuf = Buffer.from(String(init.body), 'utf8');
      }
      if (!headers['Content-Length'] && !headers['content-length']) {
        headers['Content-Length'] = String(bodyBuf.length);
      }
    }

    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          ca,
          headers,
          hostname: url.hostname,
          method,
          path: `${url.pathname}${url.search}`,
          port: url.port ? Number(url.port) : 443,
          rejectUnauthorized: true,
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const buffer = Buffer.concat(chunks);
            const respHeaders = new Map(
              Object.entries(res.headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(', ') : String(v)])
            );
            resolve({
              ok: res.statusCode >= 200 && res.statusCode < 300,
              status: res.statusCode || 0,
              headers: {
                get: (name) => respHeaders.get(String(name).toLowerCase()) || null,
              },
              async arrayBuffer() {
                return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
              },
              async text() {
                return buffer.toString('utf8');
              },
              async json() {
                const text = buffer.toString('utf8');
                return text ? JSON.parse(text) : null;
              },
            });
          });
        }
      );
      req.on('error', reject);
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  };
}

function sanitizePeerName(name) {
  const safe = String(name || 'alice-peer').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!safe) throw new Error('Invalid peer name');
  return safe;
}

function stateFilePath(peerName) {
  return path.join(STATE_DIR, `${sanitizePeerName(peerName)}.json`);
}

function loadPeerState(peerName) {
  const file = stateFilePath(peerName);
  if (!fs.existsSync(file)) return null;
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const keys = importDeviceSecrets(raw.keys);
  return {
    ...raw,
    keys,
  };
}

function savePeerState(peerName, state) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const file = stateFilePath(peerName);
  const serializable = {
    accessToken: state.accessToken,
    deviceBundle: state.deviceBundle,
    deviceId: state.deviceId,
    displayName: state.displayName,
    email: state.email,
    keyVersion: state.keyVersion,
    keys: exportDeviceSecrets(state.keys),
    nextCounter: String(state.nextCounter || '1'),
    password: state.password,
    peerName: sanitizePeerName(peerName),
    refreshToken: state.refreshToken,
    userId: state.userId,
  };
  fs.writeFileSync(file, JSON.stringify(serializable, null, 2), { encoding: 'utf8', mode: 0o600 });
}

async function apiJson(caFetch, baseUrl, apiPath, { method = 'GET', token = null, body = undefined, rawBody = undefined, headers = {}, responseType = 'json' } = {}) {
  const reqHeaders = {
    Accept: responseType === 'arrayBuffer' ? 'application/octet-stream' : 'application/json',
    ...headers,
  };
  let payload;
  if (rawBody !== undefined) {
    reqHeaders['Content-Type'] = 'application/octet-stream';
    payload = rawBody;
  } else if (body !== undefined) {
    reqHeaders['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  if (token) {
    reqHeaders.Authorization = `Bearer ${token}`;
  }

  const res = await caFetch(`${baseUrl}${apiPath}`, { body: payload, headers: reqHeaders, method });
  const data = responseType === 'arrayBuffer' ? await res.arrayBuffer() : await res.json().catch(() => null);
  if (!res.ok) {
    const code = data && typeof data === 'object' && data.code ? data.code : `HTTP_${res.status}`;
    const msg = data && typeof data === 'object' && data.message ? data.message : `Request failed (${res.status})`;
    const err = new Error(`${method} ${apiPath} -> ${res.status} ${code}: ${msg}`);
    err.status = res.status;
    err.code = code;
    throw err;
  }
  return { data, headers: res.headers, status: res.status };
}

async function requestChallenge(caFetch, baseUrl, purpose) {
  const { data } = await apiJson(caFetch, baseUrl, '/auth/challenge', {
    body: { purpose },
    method: 'POST',
  });
  return data;
}

async function ensurePeerSession({ peerName, baseUrl, caFetch, email, password, displayName }) {
  const existing = loadPeerState(peerName);
  if (existing) {
    try {
      const { data: me } = await apiJson(caFetch, baseUrl, '/me', { token: existing.accessToken });
      existing.userId = me.id;
      existing.displayName = me.displayName;
      savePeerState(peerName, existing);
      return existing;
    } catch (err) {
      if (err.status !== 401) throw err;
    }

    // Try refresh token first, else login with stored device keys
    try {
      const { data: refreshed } = await apiJson(caFetch, baseUrl, '/auth/refresh', {
        body: { refreshToken: existing.refreshToken },
        method: 'POST',
      });
      existing.accessToken = refreshed.accessToken;
      existing.refreshToken = refreshed.refreshToken;
      savePeerState(peerName, existing);
      return existing;
    } catch {
      const challenge = await requestChallenge(caFetch, baseUrl, 'login');
      const proof = signAuthProof({
        challenge,
        deviceId: existing.deviceId,
        keys: existing.keys,
        purpose: 'login',
      });
      const { data: logged } = await apiJson(caFetch, baseUrl, '/auth/login', {
        body: {
          deviceBundle: existing.deviceBundle,
          email: existing.email,
          password: existing.password,
          proof,
        },
        method: 'POST',
      });
      existing.accessToken = logged.accessToken;
      existing.refreshToken = logged.refreshToken;
      savePeerState(peerName, existing);
      return existing;
    }
  }

  const tag = `${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  const resolvedEmail = email || `vp-${sanitizePeerName(peerName)}-${tag}@demo.local`;
  const resolvedPassword = password || `Vp-${randomBytes(16).toString('base64url')}!9`;
  const resolvedDisplayName = displayName || `Virtual Peer ${sanitizePeerName(peerName)}`;
  const deviceId = randomUUID();
  const keyVersion = 1;
  const keys = generateDeviceKeys();
  const deviceBundle = signDeviceBundle({
    deviceId,
    displayName: `${resolvedDisplayName} Node`,
    keyVersion,
    keys,
  });

  const challenge = await requestChallenge(caFetch, baseUrl, 'enroll');
  const proof = signAuthProof({ challenge, deviceId, keys, purpose: 'enroll' });
  const { data: reg } = await apiJson(caFetch, baseUrl, '/auth/register', {
    body: {
      deviceBundle,
      displayName: resolvedDisplayName,
      email: resolvedEmail,
      password: resolvedPassword,
      proof,
    },
    method: 'POST',
  });
  const { data: me } = await apiJson(caFetch, baseUrl, '/me', { token: reg.accessToken });

  const state = {
    accessToken: reg.accessToken,
    deviceBundle,
    deviceId,
    displayName: me.displayName,
    email: resolvedEmail,
    keyVersion,
    keys,
    nextCounter: '1',
    password: resolvedPassword,
    refreshToken: reg.refreshToken,
    userId: me.id,
  };
  savePeerState(peerName, state);
  return state;
}

async function getVerifiedRoster(caFetch, baseUrl, state, chatId) {
  const { data } = await apiJson(caFetch, baseUrl, `/chats/${encodeURIComponent(chatId)}/roster`, {
    token: state.accessToken,
  });
  return parseRosterResponse(data, chatId);
}

function nextSenderCounter(peerName, state) {
  const counter = BigInt(state.nextCounter || '1');
  state.nextCounter = (counter + 1n).toString();
  savePeerState(peerName, state);
  return counter.toString();
}

async function sendTextMessage({ caFetch, baseUrl, peerName, state, chatId, text, ttlSeconds = null }) {
  const rosterInfo = await getVerifiedRoster(caFetch, baseUrl, state, chatId);
  if (!rosterInfo.rosterRevision) {
    throw new Error('Roster revision unavailable');
  }
  const messageId = randomUUID();
  const now = Date.now();
  const expiresAt = ttlSeconds ? now + Number(ttlSeconds) * 1000 : null;
  const envelope = encryptMessage({
    chatId,
    clientSentAt: now,
    expiresAt,
    messageId,
    plaintext: makeTextPlaintext(text),
    roster: rosterInfo.devices,
    rosterRevision: rosterInfo.rosterRevision,
    sender: {
      deviceId: state.deviceId,
      keyVersion: state.keyVersion,
      keys: state.keys,
      userId: state.userId,
    },
    senderCounter: nextSenderCounter(peerName, state),
    type: 'text',
  });
  const { data } = await apiJson(caFetch, baseUrl, `/chats/${encodeURIComponent(chatId)}/messages`, {
    body: envelope,
    headers: { 'Idempotency-Key': messageId },
    method: 'POST',
    token: state.accessToken,
  });
  return { expiresAt, messageId, seq: data.seq };
}

async function sendImageMessage({ caFetch, baseUrl, peerName, state, chatId, filePath = null, ttlSeconds = null }) {
  const rosterInfo = await getVerifiedRoster(caFetch, baseUrl, state, chatId);
  if (!rosterInfo.rosterRevision) {
    throw new Error('Roster revision unavailable');
  }
  const bytes = filePath
    ? new Uint8Array(fs.readFileSync(filePath))
    : new Uint8Array(Buffer.from(MINIMAL_JPEG_BASE64, 'base64'));
  const filename = filePath ? path.basename(filePath) : `vp-img-${Date.now()}.jpg`;
  const mime = 'image/jpeg';
  const messageId = randomUUID();
  const encrypted = encryptFile(bytes, { attachmentId: messageId, chatId, messageId });

  const { data: reserved } = await apiJson(caFetch, baseUrl, `/chats/${encodeURIComponent(chatId)}/uploads`, {
    body: {
      ciphertextBytes: encrypted.blobSize,
      ciphertextSha256: encrypted.ciphertextHash,
      messageId,
    },
    method: 'POST',
    token: state.accessToken,
  });
  const { data: uploaded } = await apiJson(caFetch, baseUrl, `/uploads/${encodeURIComponent(reserved.uploadId)}`, {
    method: 'PUT',
    rawBody: encrypted.blob,
    token: state.accessToken,
  });
  assert.equal(uploaded.attachmentId, reserved.attachmentId);

  const now = Date.now();
  const expiresAt = ttlSeconds ? now + Number(ttlSeconds) * 1000 : null;
  const envelope = encryptMessage({
    chatId,
    clientSentAt: now,
    expiresAt,
    messageId,
    plaintext: makeAttachmentPlaintext({
      attachmentId: reserved.attachmentId,
      ciphertextHash: encrypted.ciphertextHash,
      fileKey: encrypted.fileKey,
      filename,
      mime,
      size: encrypted.size,
    }),
    roster: rosterInfo.devices,
    rosterRevision: rosterInfo.rosterRevision,
    sender: {
      deviceId: state.deviceId,
      keyVersion: state.keyVersion,
      keys: state.keys,
      userId: state.userId,
    },
    senderCounter: nextSenderCounter(peerName, state),
    type: 'attachment',
  });
  const { data: sent } = await apiJson(caFetch, baseUrl, `/chats/${encodeURIComponent(chatId)}/messages`, {
    body: envelope,
    headers: { 'Idempotency-Key': messageId },
    method: 'POST',
    token: state.accessToken,
  });
  return { attachmentId: reserved.attachmentId, expiresAt, messageId, seq: sent.seq };
}

async function readAndDecryptMessages({ caFetch, baseUrl, state, chatId, verifyAttachments = true }) {
  const rosterInfo = await getVerifiedRoster(caFetch, baseUrl, state, chatId);
  const { data } = await apiJson(caFetch, baseUrl, `/chats/${encodeURIComponent(chatId)}/messages`, {
    token: state.accessToken,
  });
  const items = Array.isArray(data.items) ? data.items : [];
  const results = [];

  for (const item of items) {
    if (item.recalledAt && item.recallControl) {
      results.push({
        kind: 'recalled',
        messageId: item.recallControl.messageId,
        recalledAt: item.recalledAt,
        seq: item.seq,
      });
      continue;
    }
    if (!item.envelope) continue;
    const decrypted = decryptMessage(item.envelope, {
      expectedChatId: chatId,
      recipient: {
        deviceId: state.deviceId,
        keyVersion: state.keyVersion,
        keys: state.keys,
        userId: state.userId,
      },
      roster: rosterInfo.devices,
    });
    const entry = {
      expiresAt: decrypted.header.expiresAt,
      kind: decrypted.header.type,
      messageId: decrypted.header.messageId,
      senderUid: decrypted.header.senderUid,
      seq: item.seq,
    };
    if (decrypted.header.type === 'text') {
      entry.text = decrypted.plaintext.text;
    } else if (decrypted.header.type === 'attachment') {
      const att = decrypted.plaintext;
      entry.attachment = {
        attachmentId: att.attachmentId,
        filename: att.filename,
        mime: att.mime,
        size: att.size,
      };
      if (verifyAttachments) {
        const { data: buf } = await apiJson(caFetch, baseUrl, `/attachments/${encodeURIComponent(att.attachmentId)}`, {
          responseType: 'arrayBuffer',
          token: state.accessToken,
        });
        const plainBytes = decryptFile(new Uint8Array(buf), {
          attachmentId: decrypted.header.messageId,
          chatId,
          ciphertextHash: att.ciphertextHash,
          fileKey: att.fileKey,
          messageId: decrypted.header.messageId,
        });
        entry.attachment.decryptedBytes = plainBytes.length;
        entry.attachment.hasExif = Buffer.from(plainBytes).includes('Exif');
      }
    }
    results.push(entry);
  }
  return results;
}

async function recallMessage({ caFetch, baseUrl, state, chatId, messageId }) {
  const control = createRecallControl({
    actor: {
      deviceId: state.deviceId,
      keyVersion: state.keyVersion,
      keys: state.keys,
      userId: state.userId,
    },
    chatId,
    controlId: randomUUID(),
    issuedAt: Date.now(),
    messageId,
  });
  const { data } = await apiJson(
    caFetch,
    baseUrl,
    `/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/recall`,
    { body: control, method: 'POST', token: state.accessToken }
  );
  return data;
}

async function runSelfTest({ baseUrl, caPath }) {
  const caFetch = createCaFetch({ caPath });
  const tag = Date.now().toString(36);
  const peerA = 'selftest-a';
  const peerB = 'selftest-b';

  const stateA = await ensurePeerSession({
    baseUrl,
    caFetch,
    displayName: 'PeerA SelfTest',
    peerName: peerA,
  });
  const stateB = await ensurePeerSession({
    baseUrl,
    caFetch,
    displayName: 'PeerB SelfTest',
    peerName: peerB,
  });

  // Ensure friendship and direct chat exist idempotently
  const { data: friendsB } = await apiJson(caFetch, baseUrl, '/friends', { token: stateB.accessToken });
  const alreadyFriends = (friendsB.items || []).some((f) => f.id === stateA.userId || f.userId === stateA.userId);
  if (!alreadyFriends) {
    try {
      await apiJson(caFetch, baseUrl, '/friend-requests', {
        body: { targetUserId: stateB.userId },
        method: 'POST',
        token: stateA.accessToken,
      });
    } catch (err) {
      if (err.status !== 409) throw err;
    }
    const { data: incoming } = await apiJson(caFetch, baseUrl, '/friend-requests?direction=incoming', {
      token: stateB.accessToken,
    });
    const reqItem = (incoming.items || []).find((r) => r.requesterId === stateA.userId);
    if (reqItem) {
      await apiJson(caFetch, baseUrl, `/friend-requests/${encodeURIComponent(reqItem.id)}/accept`, {
        method: 'POST',
        token: stateB.accessToken,
      });
    }
  }

  const { data: chat } = await apiJson(caFetch, baseUrl, '/chats/direct', {
    body: { otherUserId: stateB.userId },
    method: 'POST',
    token: stateA.accessToken,
  });
  const chatId = chat.id;

  const textMsg = await sendTextMessage({
    baseUrl,
    caFetch,
    chatId,
    peerName: peerA,
    state: stateA,
    text: `Hello E2EE ${tag}`,
  });
  const imgMsg = await sendImageMessage({
    baseUrl,
    caFetch,
    chatId,
    peerName: peerA,
    state: stateA,
  });
  const ephMsg = await sendTextMessage({
    baseUrl,
    caFetch,
    chatId,
    peerName: peerA,
    state: stateA,
    text: `Ephemeral ${tag}`,
    ttlSeconds: 90,
  });

  const readB = await readAndDecryptMessages({
    baseUrl,
    caFetch,
    chatId,
    state: stateB,
    verifyAttachments: true,
  });
  assert.ok(readB.some((m) => m.messageId === textMsg.messageId && m.text === `Hello E2EE ${tag}`));
  assert.ok(readB.some((m) => m.messageId === imgMsg.messageId && m.attachment?.decryptedBytes > 0));
  assert.ok(readB.some((m) => m.messageId === ephMsg.messageId && Number.isFinite(m.expiresAt)));

  await recallMessage({
    baseUrl,
    caFetch,
    chatId,
    messageId: textMsg.messageId,
    state: stateA,
  });
  const readAfterRecall = await readAndDecryptMessages({
    baseUrl,
    caFetch,
    chatId,
    state: stateB,
    verifyAttachments: false,
  });
  assert.ok(!readAfterRecall.some((m) => m.messageId === textMsg.messageId));
  const { data: recalledResource } = await apiJson(
    caFetch,
    baseUrl,
    `/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(textMsg.messageId)}`,
    { token: stateB.accessToken }
  );
  assert.ok(recalledResource && recalledResource.recalledAt && recalledResource.recallControl);
  const rosterA = await getVerifiedRoster(caFetch, baseUrl, stateA, chatId);
  const senderDevice = rosterA.devices.find(
    (d) =>
      d.userId === recalledResource.recallControl.actorUid &&
      d.deviceId === recalledResource.recallControl.actorDid &&
      d.keyVersion === recalledResource.recallControl.actorKeyVersion
  );
  assert.ok(senderDevice, 'Sender device must exist in verified roster');
  verifyRecallControl(recalledResource.recallControl, {
    actorEd25519Public: senderDevice.ed25519Public,
    expectedChatId: chatId,
    expectedMessageId: textMsg.messageId,
  });

  const sn = safetyNumber(
    {
      bundles: rosterA.devices.filter((d) => d.userId === stateA.userId),
      userId: stateA.userId,
    },
    {
      bundles: rosterA.devices.filter((d) => d.userId === stateB.userId),
      userId: stateB.userId,
    }
  );

  console.log(
    JSON.stringify({
      chatId,
      ephemeralMessageId: ephMsg.messageId,
      imageMessageId: imgMsg.messageId,
      ok: true,
      peerAUserId: stateA.userId,
      peerBUserId: stateB.userId,
      recalledMessageId: textMsg.messageId,
      safetyNumber: sn,
      textMessageId: textMsg.messageId,
    })
  );
}

async function main() {
  const { command, flags } = parseCliArgs(process.argv.slice(2));
  const baseUrl = String(flags['base-url'] || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const caPath = flags.ca ? path.resolve(String(flags.ca)) : DEFAULT_CA_PATH;
  const peerName = String(flags.peer || 'alice-peer');

  if (command === 'self-test') {
    await runSelfTest({ baseUrl, caPath });
    return;
  }

  if (command === 'help') {
    console.log(
      'Commands: init | whoami | find-user | friend-request | accept-friends | accept-groups | direct-chat | list-chats | safety-number | send-text | send-image | read-messages | recall | self-test'
    );
    return;
  }

  const caFetch = createCaFetch({ caPath });
  const state = await ensurePeerSession({
    baseUrl,
    caFetch,
    displayName: typeof flags['display-name'] === 'string' ? flags['display-name'] : undefined,
    email: typeof flags.email === 'string' ? flags.email : undefined,
    password: typeof flags.password === 'string' ? flags.password : undefined,
    peerName,
  });

  if (command === 'init' || command === 'whoami') {
    console.log(
      JSON.stringify({
        deviceId: state.deviceId,
        displayName: state.displayName,
        email: state.email,
        keyVersion: state.keyVersion,
        peerName,
        userId: state.userId,
      })
    );
    return;
  }

  if (command === 'find-user') {
    const query = encodeURIComponent(String(flags.query || ''));
    const { data } = await apiJson(caFetch, baseUrl, `/users?query=${query}`, { token: state.accessToken });
    console.log(JSON.stringify(data));
    return;
  }

  if (command === 'friend-request') {
    const targetUserId = String(flags.to || '');
    const { data } = await apiJson(caFetch, baseUrl, '/friend-requests', {
      body: { targetUserId },
      method: 'POST',
      token: state.accessToken,
    });
    console.log(JSON.stringify(data));
    return;
  }

  if (command === 'accept-friends') {
    const { data } = await apiJson(caFetch, baseUrl, '/friend-requests?direction=incoming', {
      token: state.accessToken,
    });
    const accepted = [];
    for (const item of data.items || []) {
      if (flags.from && item.requesterId !== flags.from) continue;
      if (flags['request-id'] && item.id !== flags['request-id']) continue;
      const res = await apiJson(caFetch, baseUrl, `/friend-requests/${encodeURIComponent(item.id)}/accept`, {
        method: 'POST',
        token: state.accessToken,
      });
      accepted.push({ requestId: item.id, requesterId: item.requesterId, status: res.status });
    }
    console.log(JSON.stringify({ accepted }));
    return;
  }

  if (command === 'accept-groups') {
    const { data } = await apiJson(caFetch, baseUrl, '/group-invites', { token: state.accessToken });
    const accepted = [];
    for (const item of data.items || []) {
      if (flags['invite-id'] && item.id !== flags['invite-id']) continue;
      const res = await apiJson(caFetch, baseUrl, `/group-invites/${encodeURIComponent(item.id)}/accept`, {
        method: 'POST',
        token: state.accessToken,
      });
      accepted.push({ chatId: item.chatId, inviteId: item.id, status: res.status });
    }
    console.log(JSON.stringify({ accepted }));
    return;
  }

  if (command === 'direct-chat') {
    const otherUserId = String(flags.with || '');
    const { data } = await apiJson(caFetch, baseUrl, '/chats/direct', {
      body: { otherUserId },
      method: 'POST',
      token: state.accessToken,
    });
    console.log(JSON.stringify(data));
    return;
  }

  if (command === 'list-chats') {
    const { data } = await apiJson(caFetch, baseUrl, '/chats', { token: state.accessToken });
    console.log(JSON.stringify(data));
    return;
  }

  if (command === 'safety-number') {
    const chatId = String(flags['chat-id'] || '');
    const rosterInfo = await getVerifiedRoster(caFetch, baseUrl, state, chatId);
    const otherUsers = [...new Set(rosterInfo.devices.map((d) => d.userId))].filter((id) => id !== state.userId);
    if (otherUsers.length === 1) {
      const peerId = otherUsers[0];
      const sn = safetyNumber(
        { bundles: rosterInfo.devices.filter((d) => d.userId === state.userId), userId: state.userId },
        { bundles: rosterInfo.devices.filter((d) => d.userId === peerId), userId: peerId }
      );
      console.log(JSON.stringify({ chatId, peerUserId: peerId, safetyNumber: sn }));
    } else {
      console.log(
        JSON.stringify({
          chatId,
          devices: rosterInfo.devices.map((d) => ({
            deviceId: d.deviceId,
            fingerprint: formatFingerprint(d),
            userId: d.userId,
          })),
        })
      );
    }
    return;
  }

  if (command === 'send-text') {
    const res = await sendTextMessage({
      baseUrl,
      caFetch,
      chatId: String(flags['chat-id'] || ''),
      peerName,
      state,
      text: String(flags.text || ''),
      ttlSeconds: flags.ttl ? Number(flags.ttl) : null,
    });
    console.log(JSON.stringify(res));
    return;
  }

  if (command === 'send-image') {
    const res = await sendImageMessage({
      baseUrl,
      caFetch,
      chatId: String(flags['chat-id'] || ''),
      filePath: typeof flags.file === 'string' ? path.resolve(flags.file) : null,
      peerName,
      state,
      ttlSeconds: flags.ttl ? Number(flags.ttl) : null,
    });
    console.log(JSON.stringify(res));
    return;
  }

  if (command === 'read-messages') {
    const messages = await readAndDecryptMessages({
      baseUrl,
      caFetch,
      chatId: String(flags['chat-id'] || ''),
      state,
      verifyAttachments: flags['no-download'] !== true,
    });
    console.log(JSON.stringify({ messages }));
    return;
  }

  if (command === 'recall') {
    const res = await recallMessage({
      baseUrl,
      caFetch,
      chatId: String(flags['chat-id'] || ''),
      messageId: String(flags['message-id'] || ''),
      state,
    });
    console.log(JSON.stringify(res));
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

main().catch((err) => {
  console.error('[virtual-peer] FAIL:', err && err.message ? err.message : String(err));
  process.exit(1);
});
