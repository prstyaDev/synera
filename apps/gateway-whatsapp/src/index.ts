import type { CoreEngine, SyneraDatabase } from '@synera/core';

export interface WhatsAppGatewayOptions {
  db: SyneraDatabase;
  engine: CoreEngine;
  onQr?: (qr: string) => void;
}

export interface WhatsAppGateway {
  start: () => Promise<void>;
  stop: () => Promise<void>;
}

export const GATEWAY_PENDING_MESSAGE =
  'Gateway WhatsApp (Baileys) baru akan dipasang di Minggu 2. Untuk sekarang coba pakai `synera sim` buat simulasi lokal ya!';

/**
 * Placeholder scaffold for Week 2 (Baileys adapter, SQLite wa_auth_state,
 * JID/LID normalization, and anti-loop sentMessageIds cache).
 */
export function createWhatsAppGateway(_options: WhatsAppGatewayOptions): WhatsAppGateway {
  return {
    async start() {
      throw new Error(GATEWAY_PENDING_MESSAGE);
    },
    async stop() {
      // No-op in Week 1 scaffold
    },
  };
}
