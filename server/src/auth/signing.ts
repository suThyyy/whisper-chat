import { ed25519 } from '@noble/curves/ed25519.js';
import { canonicalBytes, concatBytes, fromBase64Url, utf8Encode } from '../crypto-verification/index.js';

export const DOMAIN_DEVICE_BUNDLE = 'whisperchat/device-bundle/v1';
export const DOMAIN_AUTH_PROOF = 'whisperchat/auth-proof/v1';
export const DOMAIN_DEVICE_APPROVAL = 'whisperchat/device-approval/v1';

export const AUTH_PURPOSES = ['login', 'refresh', 'enroll', 'approve_device', 'reauth'] as const;
export type AuthPurpose = (typeof AUTH_PURPOSES)[number];

export interface SignedBundleFields {
  deviceId: string;
  keyVersion: number;
  x25519Public: string;
  ed25519Public: string;
}

export interface AuthProofFields {
  challengeId: string;
  challenge: string;
  purpose: AuthPurpose;
  deviceId: string;
}

export interface DeviceApprovalFields {
  userId: string;
  approvingDeviceId: string;
  deviceId: string;
  keyVersion: number;
  x25519Public: string;
  ed25519Public: string;
}

const KEY_BYTES = 32;
const SIGNATURE_BYTES = 64;

/** UTF8("whisperchat/device-bundle/v1") || 0x00 || UTF8(JCS({deviceId, keyVersion, x25519Public, ed25519Public})). */
export function deviceBundleSigningBytes(bundle: SignedBundleFields): Uint8Array {
  const signed = {
    deviceId: bundle.deviceId,
    keyVersion: bundle.keyVersion,
    x25519Public: bundle.x25519Public,
    ed25519Public: bundle.ed25519Public
  };
  return concatBytes(utf8Encode(DOMAIN_DEVICE_BUNDLE), Uint8Array.of(0), canonicalBytes(signed));
}

/** UTF8("whisperchat/auth-proof/v1") || 0x00 || UTF8(JCS({challengeId, challenge, purpose, deviceId})). */
export function authProofSigningBytes(proof: AuthProofFields): Uint8Array {
  const signed = {
    challengeId: proof.challengeId,
    challenge: proof.challenge,
    purpose: proof.purpose,
    deviceId: proof.deviceId
  };
  return concatBytes(utf8Encode(DOMAIN_AUTH_PROOF), Uint8Array.of(0), canonicalBytes(signed));
}

/** Strict RFC 8032 verification (zip215 off, like the envelope check). Never throws. */
export function verifyEd25519(ed25519Public: string, signature: string, message: Uint8Array): boolean {
  try {
    const publicKey = fromBase64Url(ed25519Public, KEY_BYTES);
    const sig = fromBase64Url(signature, SIGNATURE_BYTES);
    return ed25519.verify(sig, message, publicKey, { zip215: false }) === true;
  } catch {
    return false;
  }
}

export function verifyBundleSignature(bundle: SignedBundleFields & { bundleSignature: string }): boolean {
  return verifyEd25519(bundle.ed25519Public, bundle.bundleSignature, deviceBundleSigningBytes(bundle));
}

export function verifyAuthProof(ed25519Public: string, signature: string, fields: AuthProofFields): boolean {
  return verifyEd25519(ed25519Public, signature, authProofSigningBytes(fields));
}

/**
 * UTF8("whisperchat/device-approval/v1") || 0x00 ||
 * UTF8(JCS({userId, approvingDeviceId, deviceId, keyVersion, x25519Public, ed25519Public})).
 */
export function deviceApprovalSigningBytes(fields: DeviceApprovalFields): Uint8Array {
  const signed = {
    userId: fields.userId,
    approvingDeviceId: fields.approvingDeviceId,
    deviceId: fields.deviceId,
    keyVersion: fields.keyVersion,
    x25519Public: fields.x25519Public,
    ed25519Public: fields.ed25519Public
  };
  return concatBytes(utf8Encode(DOMAIN_DEVICE_APPROVAL), Uint8Array.of(0), canonicalBytes(signed));
}

export function verifyDeviceApprovalSignature(
  approvingEd25519Public: string,
  signature: string,
  fields: DeviceApprovalFields
): boolean {
  return verifyEd25519(approvingEd25519Public, signature, deviceApprovalSigningBytes(fields));
}
