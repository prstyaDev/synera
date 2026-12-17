import {
  BufferJSON,
  initAuthCreds,
  proto,
  type AuthenticationCreds,
  type AuthenticationState,
  type SignalDataSet,
  type SignalDataTypeMap,
  type SignalKeyStore,
} from '@whiskeysockets/baileys';
import type { JsonCodec, SyneraDatabase } from '@synera/core';

export const CREDS_KEY = 'creds';
export const SIGNAL_KEY_PREFIX = 'key:';

/**
 * Wraps Baileys' native BufferJSON codec with a `__proto__` guard on deserialization
 * so all binary Signal credentials/keys remain 100% compatible with Baileys 7.
 */
export const baileysSafeCodec: JsonCodec = {
  replacer: BufferJSON.replacer,
  reviver(key: string, value: unknown): unknown {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return undefined;
    }
    return BufferJSON.reviver(key, value);
  },
};

function makeSignalRowKey(type: string, id: string): string {
  // Trailing colon after `type` prevents prefix collisions (e.g. sender-key vs sender-key-memory)
  return `${SIGNAL_KEY_PREFIX}${type}:${id}`;
}

function makeSignalTypePrefix(type: string): string {
  return `${SIGNAL_KEY_PREFIX}${type}:`;
}

function reviveSignalValue<T extends keyof SignalDataTypeMap>(
  type: T,
  value: unknown,
): SignalDataTypeMap[T] {
  if (type === 'app-state-sync-key' && value) {
    return proto.Message.AppStateSyncKeyData.fromObject(
      value as proto.Message.IAppStateSyncKeyData,
    ) as unknown as SignalDataTypeMap[T];
  }
  return value as SignalDataTypeMap[T];
}

export interface SyneraAuthStateHandle {
  state: AuthenticationState;
  saveCreds: () => Promise<void>;
  clearAll: () => Promise<void>;
}

/**
 * SQLite-backed Baileys auth state stored inside SYNERA's `wa_auth_state` table.
 * Replaces multi-file auth state to avoid inode exhaustion and torn writes on a 20 GB VPS.
 */
export function useSyneraAuthState(db: SyneraDatabase): SyneraAuthStateHandle {
  const loadedCreds = db.getAuthState<AuthenticationCreds>(CREDS_KEY, baileysSafeCodec);
  const creds: AuthenticationCreds = loadedCreds ?? initAuthCreds();

  const keys: SignalKeyStore = {
    async get<T extends keyof SignalDataTypeMap>(
      type: T,
      ids: string[],
    ): Promise<{ [id: string]: SignalDataTypeMap[T] }> {
      const result: { [id: string]: SignalDataTypeMap[T] } = {};
      for (const id of ids) {
        const raw = db.getAuthState<unknown>(makeSignalRowKey(type, id), baileysSafeCodec);
        if (raw !== null) {
          result[id] = reviveSignalValue(type, raw);
        }
      }
      return result;
    },

    async set(data: SignalDataSet): Promise<void> {
      const entries: Array<{ key: string; value: unknown | null | undefined }> = [];
      for (const category of Object.keys(data) as Array<keyof SignalDataTypeMap>) {
        const bucket = data[category];
        if (!bucket) {
          continue;
        }
        for (const [id, value] of Object.entries(bucket)) {
          entries.push({
            key: makeSignalRowKey(category, id),
            value: value ?? null,
          });
        }
      }
      if (entries.length > 0) {
        db.setAuthStateBatch(entries, baileysSafeCodec);
      }
    },

    async clear(): Promise<void> {
      db.deleteAuthStateByPrefix(SIGNAL_KEY_PREFIX);
    },

    async *listIds<T extends keyof SignalDataTypeMap>(type: T): AsyncIterable<string> {
      const prefix = makeSignalTypePrefix(type);
      const rowKeys = db.listAuthStateKeys(prefix);
      for (const rowKey of rowKeys) {
        yield rowKey.slice(prefix.length);
      }
    },

    async *list<T extends keyof SignalDataTypeMap>(
      type: T,
    ): AsyncIterable<readonly [id: string, value: SignalDataTypeMap[T]]> {
      const prefix = makeSignalTypePrefix(type);
      const rowKeys = db.listAuthStateKeys(prefix);
      for (const rowKey of rowKeys) {
        const raw = db.getAuthState<unknown>(rowKey, baileysSafeCodec);
        if (raw !== null) {
          yield [rowKey.slice(prefix.length), reviveSignalValue(type, raw)] as const;
        }
      }
    },
  };

  return {
    state: { creds, keys },
    async saveCreds(): Promise<void> {
      db.setAuthState(CREDS_KEY, creds, baileysSafeCodec);
    },
    async clearAll(): Promise<void> {
      db.clearAllAuthState();
    },
  };
}

export function isAuthRegistered(db: SyneraDatabase): boolean {
  try {
    const creds = db.getAuthState<{ registered?: boolean }>(CREDS_KEY, baileysSafeCodec);
    return Boolean(creds?.registered);
  } catch {
    return false;
  }
}
