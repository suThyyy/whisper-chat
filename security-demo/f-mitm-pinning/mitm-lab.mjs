/*
 * Pure-Node lab X.509 v3 certificate generator & TLS MITM proxy (HTTPS REST + WSS + HTTP CONNECT).
 * Strictly for local lab pinning demonstrations (never installs any CA into OS/device trust stores).
 */
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

// --- Minimal ASN.1 DER encoder for RFC 5280 X.509 v3 certificates ---

function derLen(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTlv(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
  return Buffer.concat([Buffer.from([tag]), derLen(buf.length), buf]);
}

const derSeq = (...items) => derTlv(0x30, Buffer.concat(items));
const derSet = (...items) => derTlv(0x31, Buffer.concat(items));
const derUtf8 = (s) => derTlv(0x0c, Buffer.from(s, 'utf8'));
const derBool = (v) => derTlv(0x01, Buffer.from([v ? 0xff : 0x00]));
const derOctet = (b) => derTlv(0x04, b);
const derBitString = (b) => derTlv(0x03, Buffer.concat([Buffer.from([0x00]), b]));

function derInt(val) {
  let buf = typeof val === 'number'
    ? Buffer.from(val === 0 ? [0] : val.toString(16).padStart(val.toString(16).length + (val.toString(16).length % 2), '0'), 'hex')
    : Buffer.from(val);
  while (buf.length > 1 && buf[0] === 0 && (buf[1] & 0x80) === 0) buf = buf.subarray(1);
  if (buf[0] & 0x80) buf = Buffer.concat([Buffer.from([0x00]), buf]);
  return derTlv(0x02, buf);
}

function derOid(dotted) {
  const parts = dotted.split('.').map(Number);
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i += 1) {
    let n = parts[i];
    const tmp = [n & 0x7f];
    n >>= 7;
    while (n > 0) {
      tmp.unshift(0x80 | (n & 0x7f));
      n >>= 7;
    }
    out.push(...tmp);
  }
  return derTlv(0x06, Buffer.from(out));
}

function derUtcTime(date) {
  const pad = (n) => String(n).padStart(2, '0');
  const yy = String(date.getUTCFullYear()).slice(-2);
  const s = `${yy}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTlv(0x17, Buffer.from(s, 'ascii'));
}

function derToPem(der, label) {
  const b64 = der.toString('base64').match(/.{1,64}/g).join('\n');
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
}

const ALG_SHA256_RSA = derSeq(derOid('1.2.840.113549.1.1.11'), Buffer.from([0x05, 0x00]));

function buildCert({ commonName, issuerCn, subjectPublicKey, caPrivateKey, isCa = false, dnsNames = [], ips = [] }) {
  const serial = crypto.randomBytes(12);
  serial[0] &= 0x7f;
  if (serial[0] === 0) serial[0] = 1;

  const now = new Date(Date.now() - 60_000);
  const exp = new Date(Date.now() + 7 * 24 * 3600_000);
  const spkiDer = subjectPublicKey.export({ type: 'spki', format: 'der' });

  const exts = [];
  if (isCa) {
    exts.push(derSeq(derOid('2.5.29.19'), derBool(true), derOctet(derSeq(derBool(true)))));
    exts.push(derSeq(derOid('2.5.29.15'), derBool(true), derOctet(derTlv(0x03, Buffer.from([0x01, 0x06])))));
  } else {
    exts.push(derSeq(derOid('2.5.29.19'), derBool(true), derOctet(derSeq())));
    exts.push(derSeq(derOid('2.5.29.37'), derOctet(derSeq(derOid('1.3.6.1.5.5.7.3.1')))));
    const sanItems = [
      ...dnsNames.map((d) => derTlv(0x82, Buffer.from(d, 'ascii'))),
      ...ips.map((ip) => derTlv(0x87, Buffer.from(ip.split('.').map(Number)))),
    ];
    if (sanItems.length > 0) {
      exts.push(derSeq(derOid('2.5.29.17'), derOctet(derSeq(...sanItems))));
    }
  }

  const tbs = derSeq(
    derTlv(0xa0, derInt(2)),
    derInt(serial),
    ALG_SHA256_RSA,
    derSeq(derSet(derSeq(derOid('2.5.4.3'), derUtf8(issuerCn)))),
    derSeq(derUtcTime(now), derUtcTime(exp)),
    derSeq(derSet(derSeq(derOid('2.5.4.3'), derUtf8(commonName)))),
    spkiDer,
    derTlv(0xa3, derSeq(...exts))
  );

  const signature = crypto.sign('sha256', tbs, caPrivateKey);
  const certDer = derSeq(tbs, ALG_SHA256_RSA, derBitString(signature));
  const spkiPin = crypto.createHash('sha256').update(spkiDer).digest('base64');

  return {
    certPem: derToPem(certDer, 'CERTIFICATE'),
    certDer,
    spkiPin,
  };
}

export function generateLabCertAuthority(caName = 'WhisperChat Lab CA') {
  const caKeys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const ca = buildCert({
    commonName: caName,
    issuerCn: caName,
    subjectPublicKey: caKeys.publicKey,
    caPrivateKey: caKeys.privateKey,
    isCa: true,
  });

  function issueServerCert(commonName = 'localhost', { dnsNames = ['localhost', 'whisperchat.local', 'whisperchat.lan'], ips = ['127.0.0.1', '10.0.2.2'] } = {}) {
    const leafKeys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const cert = buildCert({
      commonName,
      issuerCn: caName,
      subjectPublicKey: leafKeys.publicKey,
      caPrivateKey: caKeys.privateKey,
      isCa: false,
      dnsNames,
      ips,
    });
    return {
      keyPem: leafKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }),
      certPem: cert.certPem,
      spkiPin: cert.spkiPin,
    };
  }

  return { caCertPem: ca.certPem, caSpkiPin: ca.spkiPin, issueServerCert };
}

export function spkiPinFromX509Buffer(derCert) {
  const x509 = new crypto.X509Certificate(derCert);
  const spki = x509.publicKey.export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(spki).digest('base64');
}

export function createPinnedCheckServerIdentity(expectedPins, { expectedHost } = {}) {
  const pinSet = new Set(expectedPins);
  return (hostname, cert) => {
    if (expectedHost) {
      const err = tls.checkServerIdentity(expectedHost, cert);
      if (err) return err;
    } else {
      const err = tls.checkServerIdentity(hostname, cert);
      if (err) return err;
    }
    const peerPin = spkiPinFromX509Buffer(cert.raw);
    if (!pinSet.has(peerPin)) {
      const pinErr = new Error(`Pin verification failed: peer SPKI sha256/${peerPin} is not in pin-set`);
      pinErr.code = 'ERR_TLS_PIN_MISMATCH';
      return pinErr;
    }
    return undefined;
  };
}

/**
 * Pure-Node TLS MITM Proxy:
 *  - Accepts direct HTTPS/WSS connections (terminating TLS with rogue cert and forwarding upstream)
 *  - Also accepts HTTP CONNECT host:port tunnels and wraps them in rogue TLS
 *  - Records intercepted plaintext REST requests and WSS upgrade/frame events (redacting secrets)
 */
export function createNodeMitmProxy({ rogueCa, upstreamOrigin, upstreamCaPem }) {
  const intercepted = {
    restRequests: [],
    wssConnections: [],
    wssFrames: [],
    tlsErrors: [],
  };

  const upstreamUrl = new URL(upstreamOrigin);
  const leaf = rogueCa.issueServerCert(upstreamUrl.hostname, {
    dnsNames: [upstreamUrl.hostname, 'localhost', 'whisperchat.local', 'whisperchat.lan'],
    ips: ['127.0.0.1', '10.0.2.2'],
  });

  const handleHttp = (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyBuf = Buffer.concat(chunks);
      intercepted.restRequests.push({
        method: req.method,
        url: req.url,
        hasCanaryHeader: Boolean(req.headers['x-demo-canary']),
        canaryHeader: req.headers['x-demo-canary'] || null,
        bodyBytes: bodyBuf.length,
      });

      const fwdHeaders = { ...req.headers, host: upstreamUrl.host };
      const upReq = https.request(
        {
          hostname: upstreamUrl.hostname,
          port: Number(upstreamUrl.port || 443),
          path: req.url,
          method: req.method,
          headers: fwdHeaders,
          ca: upstreamCaPem,
        },
        (upRes) => {
          res.writeHead(upRes.statusCode || 502, upRes.headers);
          upRes.pipe(res);
        }
      );
      upReq.on('error', (err) => {
        if (!res.headersSent) res.writeHead(502);
        res.end(JSON.stringify({ code: 'MITM_UPSTREAM_ERROR', message: err.message }));
      });
      if (bodyBuf.length > 0) upReq.write(bodyBuf);
      upReq.end();
    });
  };

  const handleUpgrade = (req, clientSocket, head) => {
    intercepted.wssConnections.push({
      url: req.url,
      upgrade: req.headers.upgrade || null,
      hasAuth: Boolean(req.headers.authorization),
    });

    const upSocket = tls.connect(
      {
        host: upstreamUrl.hostname,
        port: Number(upstreamUrl.port || 443),
        servername: upstreamUrl.hostname,
        ca: upstreamCaPem,
      },
      () => {
        const headerLines = [`${req.method} ${req.url} HTTP/1.1`];
        for (const [k, v] of Object.entries(req.headers)) {
          if (k.toLowerCase() === 'host') {
            headerLines.push(`Host: ${upstreamUrl.host}`);
          } else if (Array.isArray(v)) {
            v.forEach((item) => headerLines.push(`${k}: ${item}`));
          } else if (v !== undefined) {
            headerLines.push(`${k}: ${v}`);
          }
        }
        upSocket.write(`${headerLines.join('\r\n')}\r\n\r\n`);
        if (head && head.length > 0) upSocket.write(head);

        clientSocket.on('data', (buf) => {
          intercepted.wssFrames.push({ direction: 'c2s', bytes: buf.length });
          if (upSocket.writable) upSocket.write(buf);
        });
        upSocket.on('data', (buf) => {
          intercepted.wssFrames.push({ direction: 's2c', bytes: buf.length });
          if (clientSocket.writable) clientSocket.write(buf);
        });
        clientSocket.on('close', () => upSocket.destroy());
        upSocket.on('close', () => clientSocket.destroy());
      }
    );

    upSocket.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upSocket.destroy());
  };

  const mitmTlsServer = https.createServer({ key: leaf.keyPem, cert: leaf.certPem }, handleHttp);
  mitmTlsServer.on('upgrade', handleUpgrade);
  mitmTlsServer.on('tlsClientError', (err) => {
    intercepted.tlsErrors.push(err.message);
  });

  // Also expose an HTTP CONNECT listener that bridges into the same MITM TLS server logic
  const connectServer = http.createServer((_req, res) => {
    res.writeHead(405);
    res.end('Use HTTPS or HTTP CONNECT tunnel');
  });
  connectServer.on('connect', (req, clientSocket, head) => {
    const mitmAddr = mitmTlsServer.address();
    if (!mitmAddr || typeof mitmAddr === 'string') {
      clientSocket.destroy();
      return;
    }
    const targetSock = net.connect(mitmAddr.port, '127.0.0.1', () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) targetSock.write(head);
      clientSocket.pipe(targetSock);
      targetSock.pipe(clientSocket);
    });
    targetSock.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => targetSock.destroy());
  });

  return {
    intercepted,
    rogueSpkiPin: leaf.spkiPin,
    async listen() {
      await new Promise((resolve) => mitmTlsServer.listen(0, '127.0.0.1', resolve));
      await new Promise((resolve) => connectServer.listen(0, '127.0.0.1', resolve));
      const tlsPort = mitmTlsServer.address().port;
      const connectPort = connectServer.address().port;
      return { tlsPort, connectPort };
    },
    async close() {
      await new Promise((resolve) => connectServer.close(() => resolve()));
      await new Promise((resolve) => mitmTlsServer.close(() => resolve()));
    },
  };
}
