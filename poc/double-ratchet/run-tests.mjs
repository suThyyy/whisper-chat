import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  RatchetError,
  exportStateSnapshot,
  generateDhKeyPair,
  initAlice,
  initBob,
  ratchetDecrypt,
  ratchetEncrypt,
} from './double-ratchet.mjs';

const dec = new TextDecoder();
const AD = new TextEncoder().encode('whisperchat-poc-session-v1');

function setupPair(options = {}) {
  const sharedSecret = new Uint8Array(randomBytes(32));
  const bobIdentityDh = generateDhKeyPair();
  const alice = initAlice(sharedSecret, bobIdentityDh.publicKey, options);
  const bob = initBob(sharedSecret, bobIdentityDh, options);
  return { alice, bob };
}

test('1. Two-way multi-turn conversation encrypts and decrypts cleanly', () => {
  const { alice, bob } = setupPair();

  const turns = [
    ['alice', 'Hello Bob - turn 1a'],
    ['alice', 'Hello Bob - turn 1b'],
    ['bob', 'Hi Alice - turn 2a'],
    ['bob', 'Hi Alice - turn 2b'],
    ['alice', 'Got it - turn 3'],
    ['bob', 'Ack - turn 4'],
    ['alice', 'Final check - turn 5'],
  ];

  for (const [sender, text] of turns) {
    const msg = sender === 'alice' ? ratchetEncrypt(alice, text, AD) : ratchetEncrypt(bob, text, AD);
    const pt = sender === 'alice' ? ratchetDecrypt(bob, msg, AD) : ratchetDecrypt(alice, msg, AD);
    assert.equal(dec.decode(pt), text);
  }
});

test('2. Out-of-order messages within MAX_SKIP succeed, exceeding MAX_SKIP fails', () => {
  const { alice, bob } = setupPair({ maxSkip: 5 });

  // Same-epoch reordering
  const m0 = ratchetEncrypt(alice, 'msg-0', AD);
  const m1 = ratchetEncrypt(alice, 'msg-1', AD);
  const m2 = ratchetEncrypt(alice, 'msg-2', AD);
  const m3 = ratchetEncrypt(alice, 'msg-3', AD);

  assert.equal(dec.decode(ratchetDecrypt(bob, m3, AD)), 'msg-3');
  assert.equal(dec.decode(ratchetDecrypt(bob, m1, AD)), 'msg-1');

  // Bob replies while m0 and m2 are still in flight (crosses DH ratchet boundary)
  const b0 = ratchetEncrypt(bob, 'bob-reply-0', AD);
  assert.equal(dec.decode(ratchetDecrypt(alice, b0, AD)), 'bob-reply-0');
  const aNext = ratchetEncrypt(alice, 'alice-next-epoch', AD);
  assert.equal(dec.decode(ratchetDecrypt(bob, aNext, AD)), 'alice-next-epoch');

  // Delayed m0 and m2 from previous epoch still decrypt via MKSKIPPED
  assert.equal(dec.decode(ratchetDecrypt(bob, m0, AD)), 'msg-0');
  assert.equal(dec.decode(ratchetDecrypt(bob, m2, AD)), 'msg-2');

  // Replaying an already-consumed skipped message must fail
  assert.throws(() => ratchetDecrypt(bob, m0, AD), RatchetError);

  // Exceeding MAX_SKIP must fail without corrupting state
  const farMessages = Array.from({ length: 7 }, (_, i) => ratchetEncrypt(alice, `far-${i}`, AD));
  assert.throws(() => ratchetDecrypt(bob, farMessages[6], AD), (err) => err.code === 'MAX_SKIP_EXCEEDED');
  // In-order message farMessages[0] still works
  assert.equal(dec.decode(ratchetDecrypt(bob, farMessages[0], AD)), 'far-0');
});

test('3. Forward secrecy: compromising current state cannot decrypt previously consumed messages', () => {
  const { alice, bob } = setupPair();

  const oldMessages = [
    ratchetEncrypt(alice, 'secret-past-1', AD),
    ratchetEncrypt(alice, 'secret-past-2', AD),
    ratchetEncrypt(alice, 'secret-past-3', AD),
  ];

  // Bob receives and consumes all 3 messages (chain key advances & old message keys are zeroized)
  assert.equal(dec.decode(ratchetDecrypt(bob, oldMessages[0], AD)), 'secret-past-1');
  assert.equal(dec.decode(ratchetDecrypt(bob, oldMessages[1], AD)), 'secret-past-2');
  assert.equal(dec.decode(ratchetDecrypt(bob, oldMessages[2], AD)), 'secret-past-3');

  // Advance with a reply too
  const bReply = ratchetEncrypt(bob, 'bob-turn', AD);
  assert.equal(dec.decode(ratchetDecrypt(alice, bReply, AD)), 'bob-turn');

  // Attacker steals BOTH current states now
  const stolenBob = exportStateSnapshot(bob);
  const stolenAlice = exportStateSnapshot(alice);

  for (const oldMsg of oldMessages) {
    assert.throws(() => ratchetDecrypt(stolenBob, oldMsg, AD), RatchetError);
    assert.throws(() => ratchetDecrypt(stolenAlice, oldMsg, AD), RatchetError);
  }
});

test('4. Post-compromise security (PCS): DH ratchet heals after state leak', () => {
  const { alice, bob } = setupPair();

  const m0 = ratchetEncrypt(alice, 'before-leak', AD);
  assert.equal(dec.decode(ratchetDecrypt(bob, m0, AD)), 'before-leak');

  // Attacker steals current state snapshots of both endpoints at this moment
  const compromisedAlice = exportStateSnapshot(alice);
  const compromisedBob = exportStateSnapshot(bob);

  // One full uncompromised DH ratchet exchange generates fresh ephemeral DH keypairs
  // on both sides (Bob's next DHs after receiving Alice's reply, then Alice's next DHs).
  const bobTurn1 = ratchetEncrypt(bob, 'bob-turn-1', AD);
  assert.equal(dec.decode(ratchetDecrypt(alice, bobTurn1, AD)), 'bob-turn-1');

  const aliceTurn1 = ratchetEncrypt(alice, 'alice-turn-1', AD);
  assert.equal(dec.decode(ratchetDecrypt(bob, aliceTurn1, AD)), 'alice-turn-1');

  // Bob now generates a fresh DHs_bob_2 unknown to compromisedBob; Alice generates DHs_alice_2 unknown to compromisedAlice
  const bobHealed = ratchetEncrypt(bob, 'bob-post-compromise-healed', AD);
  assert.equal(dec.decode(ratchetDecrypt(alice, bobHealed, AD)), 'bob-post-compromise-healed');

  const aliceHealed = ratchetEncrypt(alice, 'alice-post-compromise-healed', AD);
  assert.equal(dec.decode(ratchetDecrypt(bob, aliceHealed, AD)), 'alice-post-compromise-healed');

  // Neither compromised snapshot can decrypt messages after the fresh DH ratchet heals the root key
  assert.throws(() => ratchetDecrypt(compromisedAlice, bobHealed, AD), RatchetError);
  assert.throws(() => ratchetDecrypt(compromisedBob, bobHealed, AD), RatchetError);
  assert.throws(() => ratchetDecrypt(compromisedAlice, aliceHealed, AD), RatchetError);
  assert.throws(() => ratchetDecrypt(compromisedBob, aliceHealed, AD), RatchetError);
});

test('5. Tampering header, ciphertext, tag, or AD is rejected and leaves state intact', () => {
  const { alice, bob } = setupPair();

  assert.equal(dec.decode(ratchetDecrypt(bob, ratchetEncrypt(alice, 'ok-0', AD), AD)), 'ok-0');

  const target = ratchetEncrypt(alice, 'ok-1', AD);
  const nextValid = ratchetEncrypt(alice, 'ok-2', AD);

  const snapshotBefore = {
    nr: bob.Nr,
    ns: bob.Ns,
    pn: bob.PN,
    rk: Buffer.from(bob.RK).toString('hex'),
    ckr: Buffer.from(bob.CKr).toString('hex'),
    dhr: Buffer.from(bob.DHr).toString('hex'),
    skippedSize: bob.MKSKIPPED.size,
  };

  // Tamper tag
  const badTag = { ...target, header: { ...target.header, dh: new Uint8Array(target.header.dh) }, tag: new Uint8Array(target.tag) };
  badTag.tag[0] ^= 0xff;
  assert.throws(() => ratchetDecrypt(bob, badTag, AD), RatchetError);

  // Tamper ciphertext
  const badCt = { ...target, header: { ...target.header, dh: new Uint8Array(target.header.dh) }, ciphertext: new Uint8Array(target.ciphertext) };
  badCt.ciphertext[0] ^= 0x01;
  assert.throws(() => ratchetDecrypt(bob, badCt, AD), RatchetError);

  // Tamper header.n (attempts to pollute MKSKIPPED and advance Nr)
  const badN = { ...target, header: { ...target.header, dh: new Uint8Array(target.header.dh), n: target.header.n + 5 } };
  assert.throws(() => ratchetDecrypt(bob, badN, AD), RatchetError);

  // Tamper header.pn
  const badPn = { ...target, header: { ...target.header, dh: new Uint8Array(target.header.dh), pn: 99 } };
  assert.throws(() => ratchetDecrypt(bob, badPn, AD), RatchetError);

  // Tamper header.dh (attempts to trigger fake DH ratchet step)
  const fakeDh = generateDhKeyPair().publicKey;
  const badDh = { ...target, header: { ...target.header, dh: fakeDh } };
  assert.throws(() => ratchetDecrypt(bob, badDh, AD), RatchetError);

  // Wrong AD
  assert.throws(() => ratchetDecrypt(bob, target, new TextEncoder().encode('wrong-ad')), RatchetError);

  // State must be byte-for-byte identical after all rejected tampering attempts
  assert.deepEqual(
    {
      nr: bob.Nr,
      ns: bob.Ns,
      pn: bob.PN,
      rk: Buffer.from(bob.RK).toString('hex'),
      ckr: Buffer.from(bob.CKr).toString('hex'),
      dhr: Buffer.from(bob.DHr).toString('hex'),
      skippedSize: bob.MKSKIPPED.size,
    },
    snapshotBefore
  );

  // Legitimate messages still decrypt cleanly
  assert.equal(dec.decode(ratchetDecrypt(bob, target, AD)), 'ok-1');
  assert.equal(dec.decode(ratchetDecrypt(bob, nextValid, AD)), 'ok-2');
});
