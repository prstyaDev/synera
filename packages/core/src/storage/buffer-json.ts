import type { JsonCodec } from '../types.js';

interface SerializedBuffer {
  type?: string;
  buffer?: boolean;
  data?: unknown;
  value?: unknown;
}

function isObjectRecord(value: unknown): value is SerializedBuffer {
  return typeof value === 'object' && value !== null;
}

/**
 * Wire-compatible codec with Baileys' `BufferJSON.replacer` / `BufferJSON.reviver`.
 * Preserves Buffer and Uint8Array payloads (e.g. Signal encryption keys) in base64.
 */
export const bufferJsonCodec: JsonCodec = {
  replacer(_key: string, value: unknown): unknown {
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
      return {
        type: 'Buffer',
        data: Buffer.from(value).toString('base64'),
      };
    }

    if (isObjectRecord(value) && value.type === 'Buffer') {
      if (typeof value.data === 'string') {
        return { type: 'Buffer', data: value.data };
      }
      if (Array.isArray(value.data)) {
        return {
          type: 'Buffer',
          data: Buffer.from(value.data as number[]).toString('base64'),
        };
      }
    }

    return value;
  },

  reviver(key: string, value: unknown): unknown {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return undefined;
    }
    if (isObjectRecord(value) && (value.buffer === true || value.type === 'Buffer')) {
      const raw = value.data ?? value.value;
      if (typeof raw === 'string') {
        return Buffer.from(raw, 'base64');
      }
      if (Array.isArray(raw)) {
        return Buffer.from(raw as number[]);
      }
      return Buffer.alloc(0);
    }

    return value;
  },
};

export function serializeBufferJson(value: unknown, codec: JsonCodec = bufferJsonCodec): string {
  return JSON.stringify(value, codec.replacer);
}

export function deserializeBufferJson<T = unknown>(
  raw: string,
  codec: JsonCodec = bufferJsonCodec,
): T {
  return JSON.parse(raw, codec.reviver) as T;
}
