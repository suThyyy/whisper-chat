/* Test fixtures for the client skeleton: in-memory AsyncStorage and REAL wc-e2ee-v1 envelopes. */
const helpers = require('../../security/e2ee-helpers');

const { sec } = helpers;

const createMemoryStorage = () => {
  const data = new Map();

  return {
    _data: data,
    getAllKeys: async () => [...data.keys()],
    getItem: async (key) => (data.has(key) ? data.get(key) : null),
    removeItem: async (key) => {
      data.delete(key);
    },
    setItem: async (key, value) => {
      data.set(key, String(value));
    },
  };
};

const CHAT_ID = helpers.CHAT_ID;
const messageIdOf = (n) => helpers.uuid('40000000', n);

/** Two users x one device; devices[senderIndex] is the local sender. */
const makeChat = ({ senderIndex = 0 } = {}) => {
  const group = helpers.makeGroup(2, 1);
  const me = group.devices[senderIndex];

  return {
    context: { deviceId: me.deviceId, uid: me.userId },
    group,
    me,
    encrypt: ({ n = 1, counter = String(n), text = `secret-${n}`, chatId = CHAT_ID } = {}) =>
      sec.encryptMessage(
        helpers.baseMessage(me, group, {
          chatId,
          messageId: messageIdOf(n),
          plaintext: sec.makeTextPlaintext(text),
          senderCounter: counter,
        })
      ),
  };
};

const receiptFor = (envelope, { idempotent = false, seq = '1' } = {}) => ({
  chatId: envelope.header.chatId,
  createdAt: 1794864000000,
  envelopeHash: sec.computeEnvelopeHash(envelope),
  idempotent,
  messageId: envelope.header.messageId,
  seq,
});

module.exports = { CHAT_ID, createMemoryStorage, makeChat, messageIdOf, receiptFor, sec };
