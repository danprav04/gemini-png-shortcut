#!/usr/bin/env node
/**
 * Zero-dependency CRX3 packer matching Chromium's components/crx_file/crx_creator.cc.
 * Uses RSA_PKCS1_SHA256 (RSASSA-PKCS1-v1_5 with SHA-256) and SubjectPublicKeyInfo DER.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const CRX_MAGIC = Buffer.from('Cr24', 'ascii');
const CRX_VERSION = 3;
const SIGNATURE_CONTEXT = Buffer.from('CRX3 SignedData\0', 'latin1');
const EXTENSION_ID_RE = /^[a-p]{32}$/;
const CHROME_VERSION_RE = /^\d+(?:\.\d+){0,3}$/;

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument: ${token}`);
    }
    const key = token.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Missing value for --${key}`);
    }
    args[key] = value;
    i++;
  }
  return args;
}

function encodeVarint(value) {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid varint value: ${value}`);
  }
  const bytes = [];
  let n = value;
  while (n >= 0x80) {
    bytes.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 0x80);
  }
  bytes.push(n);
  return Buffer.from(bytes);
}

function encodeLengthDelimited(fieldNumber, payload) {
  const tag = encodeVarint(fieldNumber * 8 + 2);
  const len = encodeVarint(payload.length);
  return Buffer.concat([tag, len, payload]);
}

function readVarint(buf, offset) {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos++];
    result += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) {
      return { value: result, nextOffset: pos };
    }
    shift += 7;
    if (shift > 35) {
      throw new Error('Protobuf varint overflow');
    }
  }
  throw new Error('Truncated protobuf varint');
}

function decodeLengthDelimitedFields(buf) {
  const fields = new Map();
  let offset = 0;
  while (offset < buf.length) {
    const tagRes = readVarint(buf, offset);
    offset = tagRes.nextOffset;
    const wireType = tagRes.value & 0x07;
    const fieldNumber = Math.floor(tagRes.value / 8);
    if (wireType !== 2) {
      throw new Error(`Unexpected protobuf wire type ${wireType} for field ${fieldNumber}`);
    }
    const lenRes = readVarint(buf, offset);
    offset = lenRes.nextOffset;
    if (offset + lenRes.value > buf.length) {
      throw new Error(`Truncated protobuf field ${fieldNumber}`);
    }
    const slice = buf.subarray(offset, offset + lenRes.value);
    offset += lenRes.value;
    const existing = fields.get(fieldNumber) ?? [];
    existing.push(slice);
    fields.set(fieldNumber, existing);
  }
  return fields;
}

function crxIdBytesToExtensionId(crxIdBytes) {
  if (crxIdBytes.length !== 16) {
    throw new Error(`Expected 16-byte CRX ID, got ${crxIdBytes.length}`);
  }
  let id = '';
  for (const ch of crxIdBytes.toString('hex')) {
    id += String.fromCharCode(97 + Number.parseInt(ch, 16));
  }
  if (!EXTENSION_ID_RE.test(id)) {
    throw new Error(`Derived invalid extension ID: ${id}`);
  }
  return id;
}

function xmlEscape(value) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function verifyCrx3Buffer(crxBuf, expectedExtensionId, expectedZipBuf) {
  if (!crxBuf.subarray(0, 4).equals(CRX_MAGIC)) {
    throw new Error('CRX3 verify failed: bad magic');
  }
  if (crxBuf.readUInt32LE(4) !== CRX_VERSION) {
    throw new Error('CRX3 verify failed: bad format version');
  }
  const headerLen = crxBuf.readUInt32LE(8);
  const headerStart = 12;
  const headerEnd = headerStart + headerLen;
  if (headerEnd > crxBuf.length) {
    throw new Error('CRX3 verify failed: header length out of bounds');
  }
  const headerBuf = crxBuf.subarray(headerStart, headerEnd);
  const zipBuf = crxBuf.subarray(headerEnd);
  if (!zipBuf.equals(expectedZipBuf)) {
    throw new Error('CRX3 verify failed: embedded ZIP mismatch');
  }

  const headerFields = decodeLengthDelimitedFields(headerBuf);
  const proofs = headerFields.get(2);
  const signedDataList = headerFields.get(10000);
  if (!proofs || proofs.length !== 1 || !signedDataList || signedDataList.length !== 1) {
    throw new Error('CRX3 verify failed: missing proof or signed_header_data');
  }

  const signedHeaderData = signedDataList[0];
  const signedDataFields = decodeLengthDelimitedFields(signedHeaderData);
  const crxIdList = signedDataFields.get(1);
  if (!crxIdList || crxIdList.length !== 1) {
    throw new Error('CRX3 verify failed: missing crx_id');
  }
  const crxIdBytes = crxIdList[0];
  const derivedFromHeader = crxIdBytesToExtensionId(crxIdBytes);
  if (derivedFromHeader !== expectedExtensionId) {
    throw new Error(`CRX3 verify failed: header ID ${derivedFromHeader} != ${expectedExtensionId}`);
  }

  const proofFields = decodeLengthDelimitedFields(proofs[0]);
  const pubKeyDer = proofFields.get(1)?.[0];
  const signature = proofFields.get(2)?.[0];
  if (!pubKeyDer || !signature) {
    throw new Error('CRX3 verify failed: proof missing public_key or signature');
  }

  const pubHash = crypto.createHash('sha256').update(pubKeyDer).digest().subarray(0, 16);
  if (!pubHash.equals(crxIdBytes)) {
    throw new Error('CRX3 verify failed: public key hash does not match crx_id');
  }

  const signedHeaderSize = Buffer.alloc(4);
  signedHeaderSize.writeUInt32LE(signedHeaderData.length, 0);

  const pubKeyObj = crypto.createPublicKey({ key: pubKeyDer, format: 'der', type: 'spki' });
  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(SIGNATURE_CONTEXT);
  verifier.update(signedHeaderSize);
  verifier.update(signedHeaderData);
  verifier.update(zipBuf);
  const ok = verifier.verify(
    { key: pubKeyObj, padding: crypto.constants.RSA_PKCS1_PADDING },
    signature,
  );
  if (!ok) {
    throw new Error('CRX3 verify failed: RSA-SHA256 signature verification failed');
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const zipPath = args.zip;
  const keyPath = args.key;
  const outPath = args.out;
  if (!zipPath || !keyPath || !outPath) {
    throw new Error(
      'Usage: pack-crx3.mjs --zip <in.zip> --key <key.pem> --out <out.crx> [--xml-out <update.xml> --version <ver> --codebase <https-url>]',
    );
  }

  const pem = fs.readFileSync(keyPath, 'utf8');
  const privateKey = crypto.createPrivateKey(pem);
  if (privateKey.asymmetricKeyType !== 'rsa') {
    throw new Error(`CRX3 key must be RSA, got ${privateKey.asymmetricKeyType}`);
  }
  const modulusLength = privateKey.asymmetricKeyDetails?.modulusLength ?? 0;
  if (modulusLength < 2048) {
    throw new Error(`CRX3 RSA key must be >= 2048 bits, got ${modulusLength}`);
  }

  const spkiDer = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  const crxIdBytes = crypto.createHash('sha256').update(spkiDer).digest().subarray(0, 16);
  const extensionId = crxIdBytesToExtensionId(crxIdBytes);

  const zipBuf = fs.readFileSync(zipPath);
  const signedHeaderData = encodeLengthDelimited(1, crxIdBytes);
  const signedHeaderSize = Buffer.alloc(4);
  signedHeaderSize.writeUInt32LE(signedHeaderData.length, 0);

  const signer = crypto.createSign('RSA-SHA256');
  signer.update(SIGNATURE_CONTEXT);
  signer.update(signedHeaderSize);
  signer.update(signedHeaderData);
  signer.update(zipBuf);
  const signature = signer.sign({
    key: privateKey,
    padding: crypto.constants.RSA_PKCS1_PADDING,
  });

  const proof = Buffer.concat([
    encodeLengthDelimited(1, spkiDer),
    encodeLengthDelimited(2, signature),
  ]);
  const header = Buffer.concat([
    encodeLengthDelimited(2, proof),
    encodeLengthDelimited(10000, signedHeaderData),
  ]);

  const versionBuf = Buffer.alloc(4);
  versionBuf.writeUInt32LE(CRX_VERSION, 0);
  const headerLenBuf = Buffer.alloc(4);
  headerLenBuf.writeUInt32LE(header.length, 0);

  const crxBuf = Buffer.concat([CRX_MAGIC, versionBuf, headerLenBuf, header, zipBuf]);
  verifyCrx3Buffer(crxBuf, extensionId, zipBuf);

  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, crxBuf);

  if (args['xml-out']) {
    const version = args.version;
    const codebase = args.codebase;
    if (!version || !CHROME_VERSION_RE.test(version)) {
      throw new Error(`Invalid Chrome extension version: ${version}`);
    }
    if (!codebase || !codebase.startsWith('https://')) {
      throw new Error(`Codebase URL must use HTTPS: ${codebase}`);
    }
    const xml =
      `<?xml version='1.0' encoding='UTF-8'?>\n` +
      `<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>\n` +
      `  <app appid='${xmlEscape(extensionId)}'>\n` +
      `    <updatecheck codebase='${xmlEscape(codebase)}' version='${xmlEscape(version)}' />\n` +
      `  </app>\n` +
      `</gupdate>\n`;
    fs.mkdirSync(path.dirname(path.resolve(args['xml-out'])), { recursive: true });
    fs.writeFileSync(args['xml-out'], xml, 'utf8');
  }

  console.log(`EXTENSION_ID=${extensionId}`);
}

main();
