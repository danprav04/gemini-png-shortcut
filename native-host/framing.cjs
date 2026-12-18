'use strict';

const MAX_NATIVE_CHUNK_CHARS = 450_000;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function isPngFilename(filename) {
  if (typeof filename !== 'string' || !filename) return false;
  const trimmed = filename.trim();
  if (!trimmed || trimmed.startsWith('.')) return false;
  return trimmed.toLowerCase().endsWith('.png');
}

function hasPngMagic(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < PNG_MAGIC.length) {
    return false;
  }
  return buffer.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC);
}

/**
 * Encode a JSON object using Chrome's 4-byte little-endian length-prefixed framing.
 * @param {unknown} payload
 * @returns {Buffer}
 */
function encodeNativeMessage(payload) {
  const jsonBuf = Buffer.from(JSON.stringify(payload), 'utf8');
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(jsonBuf.length, 0);
  return Buffer.concat([header, jsonBuf]);
}

/**
 * Stateful stream decoder for Chrome Native Messaging stdin frames.
 * @param {(message: any) => void} onMessage
 */
function createNativeMessageDecoder(onMessage) {
  let buffer = Buffer.alloc(0);

  return function pushChunk(chunk) {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);

    while (buffer.length >= 4) {
      const msgLength = buffer.readUInt32LE(0);
      if (msgLength === 0) {
        buffer = buffer.subarray(4);
        continue;
      }
      if (buffer.length < 4 + msgLength) {
        break;
      }

      const jsonText = buffer.subarray(4, 4 + msgLength).toString('utf8');
      buffer = buffer.subarray(4 + msgLength);
      onMessage(JSON.parse(jsonText));
    }
  };
}

/**
 * Convert a PNG Buffer into one or more Native Messaging messages staying safely under Chrome's 1 MB host->extension limit.
 * @param {string} fileName
 * @param {Buffer} pngBuffer
 * @param {string} [transferId]
 * @returns {Array<object>}
 */
function buildPngTransferMessages(fileName, pngBuffer, transferId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`) {
  const base64 = pngBuffer.toString('base64');

  if (base64.length <= MAX_NATIVE_CHUNK_CHARS) {
    return [
      {
        type: 'PNG_APPEARED',
        fileName,
        dataUrl: `data:image/png;base64,${base64}`
      }
    ];
  }

  const totalChunks = Math.ceil(base64.length / MAX_NATIVE_CHUNK_CHARS);
  const messages = [
    {
      type: 'PNG_START',
      transferId,
      fileName,
      totalChunks
    }
  ];

  for (let index = 0; index < totalChunks; index++) {
    const start = index * MAX_NATIVE_CHUNK_CHARS;
    messages.push({
      type: 'PNG_CHUNK',
      transferId,
      index,
      data: base64.slice(start, start + MAX_NATIVE_CHUNK_CHARS)
    });
  }

  messages.push({
    type: 'PNG_END',
    transferId
  });

  return messages;
}

module.exports = {
  MAX_NATIVE_CHUNK_CHARS,
  buildPngTransferMessages,
  createNativeMessageDecoder,
  encodeNativeMessage,
  hasPngMagic,
  isPngFilename
};
