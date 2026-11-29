import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const defaultOut = resolve(scriptDir, '..', '..', 'infra', 'secrets', 'jwt-signing.key');

let outPath = defaultOut;
let force = false;

for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i];
  if (arg === '--force') {
    force = true;
  } else if (arg === '--out' && process.argv[i + 1]) {
    outPath = resolve(process.argv[i + 1]);
    i += 1;
  } else if (arg === '--help' || arg === '-h') {
    console.log('Usage: node server/scripts/gen-jwt-key.mjs [--out <path>] [--force]');
    process.exit(0);
  } else {
    console.error(`Unknown argument: ${arg}`);
    process.exit(1);
  }
}

if (!force && existsSync(outPath)) {
  console.error(`Refusing to overwrite existing key at ${outPath}. Re-run with --force to rotate.`);
  process.exit(1);
}

const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const spki = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
const kid = createHash('sha256').update(spki).digest('base64url').slice(0, 16);

mkdirSync(dirname(outPath), { recursive: true, mode: 0o700 });
writeFileSync(outPath, pem, { encoding: 'utf8', mode: 0o600 });

console.log(`Wrote ES256 JWT signing key: ${outPath}`);
console.log(`kid: ${kid}`);
