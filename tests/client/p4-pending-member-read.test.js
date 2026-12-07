import { generateDeviceKeys } from '../../src/security';
import { signDeviceBundle } from '../../src/platform/security/authSigning';
import { createKeyDirectory } from '../../src/services/l2KeyDirectory';

jest.mock('@react-native-async-storage/async-storage', () => ({ getItem: jest.fn(), setItem: jest.fn() }));

const uuid = (n) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const device = (userId, deviceId) => ({
  userId,
  ...signDeviceBundle({ deviceId, keyVersion: 1, keys: generateDeviceKeys() }),
});

const openGroup = () => {
  const me = device(uuid(1), uuid(4));
  const directory = createKeyDirectory();
  const sync = async (signedDevices) => {
    const result = await directory.syncChatRoster({
      chatId: uuid(7),
      chatType: 'group',
      myUserId: me.userId,
      rosterRevision: {
        deviceVersions: signedDevices.map(({ userId }) => ({ userId, version: 1 })),
        membershipVersion: signedDevices.length,
      },
      signedDevices,
    });
    await directory.learn(signedDevices, { skipUserIds: result.skipUserIds });
  };

  return { directory, me, sync };
};

it('reads messages that also address a member waiting for confirmation, without trusting them', async () => {
  const { directory, me, sync } = openGroup();
  const [binh, chi] = [device(uuid(2), uuid(5)), device(uuid(3), uuid(6))];

  await sync([me, binh]);
  await sync([me, binh, chi]);

  expect(directory.rosterFor([me, binh, chi])).toBeNull();
  expect(directory.rosterFor([me, binh, chi], { includePending: true })).toHaveLength(3);
  expect(directory.isPending(chi)).toBe(true);
  expect(directory.isPending(binh)).toBe(false);
});

it('asks again when a removed member is back before any roster without them was fetched', async () => {
  const { directory, me, sync } = openGroup();
  const binh = device(uuid(2), uuid(5));

  await sync([me, binh]);
  await directory.forgetMember(uuid(7), binh.userId);
  await sync([me, binh]);

  expect(directory.pendingMembersFor(uuid(7)).map(({ userId }) => userId)).toEqual([binh.userId]);
});
