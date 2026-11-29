# src/security — public API (wc-e2ee-v1)

Import from `src/security` (index.js). Pure JS on @noble 2.4.0, runs on Hermes and Node. The app must import `react-native-get-random-values` first (src/App.js already does this). Byte values are `Uint8Array`. Protocol strings use base64url without padding.

## Errors
- `E2EEVerificationError` (`code = 'E2EE_VERIFICATION_FAILED'`, message `'E2EE verification failed'`): the only error the receiver throws (decrypt, file, recall, parseEnvelope). It never says which check failed.
- `E2EEInputError` (`code = 'E2EE_INVALID_INPUT'`): thrown on the sender side for bad input.

## Keys
- `generateDeviceKeys() -> {x25519SecretKey, x25519PublicKey, ed25519Seed, ed25519PublicKey}`: the two secrets come from separate random draws.
- `deviceKeysFromSecrets({x25519SecretKey, ed25519Seed}) -> keys`
- `exportDeviceSecrets(keys) -> {format:'wc-device-secrets-v1', x25519SecretKey, ed25519Seed}` and `importDeviceSecrets(obj) -> keys`: for the secure store. Storing them is the caller's job.
- `makePublicBundle({userId, deviceId, keyVersion, keys}) -> {userId, deviceId, keyVersion, x25519Public, ed25519Public}`: the same shape as a roster entry.

## Roster
- `normalizeRoster(roster) -> sorted copy`: rejects bad entries, unknown fields, duplicates and more than 30 devices.
- `computeRosterHash(roster) -> b64url(SHA256(JCS(sorted roster)))`
- `validateRosterEntry(entry)`

## Messages
- `encryptMessage({sender:{userId,deviceId,keyVersion,keys}, chatId, messageId, senderCounter (string|bigint), type:'text'|'attachment', clientSentAt, expiresAt|null, rosterRevision, roster, plaintext:object}) -> envelope`
  - Wraps for every device in `roster`. The roster must include the sender's device, and its keys must match the sender's keys.
- `decryptMessage(input: string|Uint8Array|object, {recipient:{userId,deviceId,keyVersion,keys}, roster, expectedChatId?, expectedMessageId?}) -> {header, plaintext, envelope}`
  - Checks run in this order: strict JSON, schema, roster (the hash and the recipients set must match exactly), Ed25519 signature, unwrap, GCM, then UTF-8 decode and JSON parse.
  - `roster` is the TRUSTED roster for that message. The caller applies the TOFU and key-change policy.
- `parseEnvelope(input) -> envelope`: strict parse plus schema.
- `validateEnvelope(obj)`: throws a format error. Covers the schema plus the FROZEN.md rules: byte lengths, canonical base64url, sorted recipients, wraps matched 1:1 with recipients, sorted deviceVersions, sender included in recipients.
- `verifyEnvelopeSignature(envelope, senderEd25519Public: b64|bytes) -> boolean`: server-side check.
- `serializeEnvelope(env) -> JCS text`, `computeEnvelopeHash(env) -> b64url(SHA256(JCS(env)))`.
- Building blocks, for the server and for tests: `envelopeSigningBytes`, `buildContentAad`, `buildWrapContext`, `buildWrapInfo`, `buildWrapAad`.
- Constants: `VERSION`, `SUITE`, `MAX_ENVELOPE_BYTES` (256 KiB).

## Plaintext helpers
- `makeTextPlaintext(text) -> {text}`, `parseTextPlaintext(pt)`
- `makeAttachmentPlaintext({attachmentId, fileKey, ciphertextHash, size, filename, mime})`, `parseAttachmentPlaintext(pt)`

## Files (WCFILE1 = "WCFILE1" || nonce12 || ct || tag16)
- `encryptFile(bytes, {chatId, messageId, attachmentId}) -> {blob, fileKey (b64), ciphertextHash (b64 SHA256 of the whole blob), size, blobSize}`
- `decryptFile(blob, {fileKey, chatId, messageId, attachmentId, ciphertextHash?}) -> Uint8Array`
- `buildFileAad(ids)`, `computeBlobHash(blob)`, `FILE_MAGIC`, `FILE_OVERHEAD` (35)

## Recall control
- `createRecallControl({actor:{userId,deviceId,keyVersion,keys}, chatId, messageId, controlId, issuedAt}) -> control`
- `verifyRecallControl(input, {actorEd25519Public, expectedChatId?, expectedMessageId?}) -> control`
- `controlSigningBytes(control)`: `"whisperchat/control/v1" || 0x00 || JCS(control without signature)`. The plan does not specify this prefix. It is my choice, made to mirror the envelope signature.

## Fingerprint / safety number
- `deviceFingerprint(bundle) -> b64url(SHA256(JCS(bundle)))`, `formatFingerprint(bundle) -> "ABCD EF01 ..."`
- `safetyNumber({userId, bundles}, {userId, bundles}) -> "12345 ... (12x5 digits)"`: built with SHA-512 over JCS `{domain:'whisperchat/safety-number/v1', users}`. The result does not depend on argument order or device order.

## Encoding
- `canonicalize(value)`, `canonicalBytes(value)`: RFC 8785.
- `parseStrictJson(text|bytes, {maxLength?})`: rejects duplicate keys, lone surrogates, non-finite numbers, a BOM and trailing data.
- `toBase64Url`, `fromBase64Url(text, expectedLength?)` (strict), `utf8Encode`, `utf8Decode` (strict), `secureRandomBytes(n)`.

## Golden vectors
`tests/security/vectors.json` holds device keys (TEST ONLY), the direct text message, the group attachment message, every intermediate value (Z, salt, HKDF info, KW, AADs, CK, signing input), the WCFILE1 blob, the recall control, the safety number, and negative envelopes with the layer that must reject them (`rejectedAt`).

To regenerate: `WC_WRITE_VECTORS=1 npx jest tests/security/e2ee-golden`.
