import { generateDeviceKeys } from '../../src/security';
import { signDeviceBundle } from '../../src/platform/security/authSigning';
import { createKeyDirectory } from '../../src/services/l2KeyDirectory';

jest.mock('@react-native-async-storage/async-storage', () => ({ getItem: jest.fn(), setItem: jest.fn() }));

const uuid = (n) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const device = (userId, deviceId) => ({
  userId,
  ...signDeviceBundle({ deviceId, keyVersion: 1, keys: generateDeviceKeys() }),
});

it('reads messages that also address a member waiting for confirmation, without trusting them', async () => {
  const [me, binh, chi] = [device(uuid(1), uuid(4)), device(uuid(2), uuid(5)), device(uuid(3), uuid(6))];
  const directory = createKeyDirectory();
  const sync = async (signedDevices) => {
    const { skipUserIds } = await directory.syncChatRoster({
      chatId: uuid(7),
      chatType: 'group',
      myUserId: me.userId,
      rosterRevision: {
        deviceVersions: signedDevices.map(({ userId }) => ({ userId, version: 1 })),
        membershipVersion: signedDevices.length,
      },
      signedDevices,
    });
    await directory.learn(signedDevices, { skipUserIds });
  };

  await sync([me, binh]);
  await sync([me, binh, chi]);

  expect(directory.rosterFor([me, binh, chi])).toBeNull();
  expect(directory.rosterFor([me, binh, chi], { includePending: true })).toHaveLength(3);
  expect(directory.isPending(chi)).toBe(true);
  expect(directory.isPending(binh)).toBe(false);
});
