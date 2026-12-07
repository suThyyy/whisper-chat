import { l2Session } from './l2Session';
import { resolveChatsAdapter } from './l2Chats';
import { createSessionRequest, friendsApi as defaultFriendsApi } from '../api/friendsApi';

/** Map direct chatId -> {peerUserId, name}; the contract has no name for direct chats. */
export const resolveDirectChatPeers = async (
  chats,
  { friendsApi = defaultFriendsApi, keyDirectory } = {}
) => {
  const direct = chats.filter((chat) => chat && chat.type === 'direct' && !chat.name);

  if (direct.length === 0) {
    return {};
  }

  const [identity, response] = await Promise.all([
    l2Session.getDeviceIdentity(),
    friendsApi.listFriends(),
  ]);
  const names = new Map(
    ((response && response.data && response.data.items) || []).map((friend) => [
      friend.id,
      friend.displayName,
    ])
  );
  const adapter = resolveChatsAdapter({ request: createSessionRequest() });
  const entries = await Promise.all(
    direct.map(async (chat) => {
      // Prefer the membership this device already locked over whatever the server says now.
      const record = keyDirectory ? keyDirectory.getChatRecord(chat.id) : null;
      const members = record
        ? record.members
        : await adapter
            .getRoster(chat.id)
            .then((roster) => roster.devices.map((device) => device.userId))
            .catch(() => []);
      const peers = [...new Set(members)].filter((userId) => userId !== identity.userId);
      const name = peers.length === 1 ? names.get(peers[0]) : null;

      return name ? [chat.id, { name, peerUserId: peers[0] }] : null;
    })
  );

  return Object.fromEntries(entries.filter(Boolean));
};
