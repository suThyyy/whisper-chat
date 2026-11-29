/*
 * Every response the access routes produce must satisfy its schema in contracts/openapi.yaml
 * (v1.3.0), including the cross-file rosterRevision $ref. Needs `ajv` and `yaml` from the repo
 * root devDependencies; the suite skips itself when they cannot be resolved (server-only install).
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAccessHarness, type AccessHarness } from './chats-helpers.js';

const require = createRequire(import.meta.url);
const contracts = new URL('../../contracts/', import.meta.url);
const OPENAPI_ID = 'https://whisperchat.lan/contracts/openapi.yaml';

interface Validator {
  (data: unknown): boolean;
  errors?: unknown;
}

function loadValidators(): ((name: string) => Validator) | null {
  try {
    const Ajv2020 = (require('ajv/dist/2020') as { default?: unknown }).default ?? require('ajv/dist/2020');
    const YAML = require('yaml') as { parse(text: string): unknown };
    const ajv = new (Ajv2020 as new (options: object) => { addSchema(schema: object): void; getSchema(ref: string): Validator | undefined })({
      strict: false,
      allErrors: true
    });
    try {
      (require('ajv-formats') as (instance: unknown) => void)(ajv);
    } catch {
      // formats are optional for these shapes
    }
    ajv.addSchema(JSON.parse(readFileSync(new URL('e2ee-envelope.schema.json', contracts), 'utf8')));
    const openapi = YAML.parse(readFileSync(new URL('openapi.yaml', contracts), 'utf8')) as object;
    ajv.addSchema({ ...openapi, $id: OPENAPI_ID });
    return (name) => {
      const validate = ajv.getSchema(`${OPENAPI_ID}#/components/schemas/${name}`);
      if (!validate) throw new Error(`schema ${name} not found`);
      return validate;
    };
  } catch {
    return null;
  }
}

const validators = loadValidators();

describe.skipIf(!validators)('access routes match contracts/openapi.yaml', () => {
  let h: AccessHarness;
  beforeAll(async () => {
    h = await createAccessHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  const conforms = (schema: string, body: unknown): void => {
    const validate = validators?.(schema);
    if (!validate) throw new Error('validators unavailable');
    const ok = validate(body);
    expect(ok, `${schema}: ${JSON.stringify(validate.errors)}`).toBe(true);
  };

  it('friends, requests, blocks and search', async () => {
    conforms('UserSearchPage', (await h.call(h.an, 'GET', '/v1/users?query=Bin')).body);
    const request = await h.call(h.an, 'POST', '/v1/friend-requests', { targetUserId: h.binh.userId });
    conforms('FriendRequest', request.body);
    conforms('FriendRequestList', (await h.call(h.binh, 'GET', '/v1/friend-requests')).body);
    conforms('FriendRequestList', (await h.call(h.an, 'GET', '/v1/friend-requests?direction=outgoing')).body);
    const accepted = await h.call(h.binh, 'POST', `/v1/friend-requests/${request.body.id}/accept`);
    conforms('Friendship', accepted.body);
    conforms('FriendPage', (await h.call(h.an, 'GET', '/v1/friends')).body);
    await h.call(h.an, 'PUT', `/v1/blocks/${h.chi.userId}`);
    conforms('BlockList', (await h.call(h.an, 'GET', '/v1/blocks')).body);
    conforms('Error', (await h.call(h.an, 'GET', '/v1/users?query=Bi')).body);
  });

  it('direct chats, groups, invites, members and roster', async () => {
    const direct = await h.call(h.an, 'POST', '/v1/chats/direct', { otherUserId: h.binh.userId });
    conforms('Chat', direct.body);
    conforms('ChatPage', (await h.call(h.an, 'GET', '/v1/chats')).body);
    conforms('Roster', (await h.call(h.an, 'GET', `/v1/chats/${direct.body.id}/roster`)).body);

    const group = await h.call(h.an, 'POST', '/v1/groups', { name: 'Security Class Demo' });
    conforms('Chat', group.body);
    conforms('Chat', (await h.call(h.an, 'PATCH', `/v1/groups/${group.body.id}`, { name: 'Renamed' })).body);
    await h.befriend(h.an, h.dung);
    const invite = await h.call(h.an, 'POST', `/v1/groups/${group.body.id}/invites`, { userId: h.dung.userId });
    conforms('GroupInvite', invite.body);
    conforms('GroupInviteList', (await h.call(h.dung, 'GET', '/v1/group-invites')).body);
    conforms('Chat', (await h.call(h.dung, 'POST', `/v1/group-invites/${invite.body.id}/accept`)).body);
    conforms('GroupMembers', (await h.call(h.an, 'GET', `/v1/groups/${group.body.id}/members`)).body);
    conforms('Membership', (await h.call(h.an, 'PATCH', `/v1/groups/${group.body.id}/members/${h.dung.userId}/role`, { role: 'admin' })).body);
    conforms('Roster', (await h.call(h.dung, 'GET', `/v1/chats/${group.body.id}/roster`)).body);
    conforms('Error', (await h.call(h.chi, 'GET', `/v1/chats/${group.body.id}/roster`)).body);
  });
});
