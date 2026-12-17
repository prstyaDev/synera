const WA_USER_SUFFIX = '@s.whatsapp.net';
const WA_LID_SUFFIX = '@lid';

export function isLid(jid: string): boolean {
  return jid.trim().toLowerCase().endsWith(WA_LID_SUFFIX);
}

export function normalizeLid(input: string): string {
  const trimmed = input.trim().toLowerCase();
  if (!trimmed) {
    throw new Error('LID tidak boleh kosong.');
  }
  const withoutSuffix = trimmed.endsWith(WA_LID_SUFFIX)
    ? trimmed.slice(0, -WA_LID_SUFFIX.length)
    : trimmed;
  const base = withoutSuffix.split(':')[0]?.replace(/\s+/g, '') ?? '';
  if (!/^[a-z0-9._-]+$/.test(base)) {
    throw new Error('Format LID tidak valid.');
  }
  return `${base}${WA_LID_SUFFIX}`;
}

export function normalizePhoneToJid(input: string, defaultCountryCode = '62'): string {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error('Nomor WhatsApp tidak boleh kosong.');
  }

  const lower = trimmed.toLowerCase();
  let rawNumber = trimmed;

  if (lower.includes('@')) {
    if (lower.endsWith(WA_LID_SUFFIX)) {
      throw new Error('Masukkan nomor WhatsApp atau JID @s.whatsapp.net, bukan @lid.');
    }
    if (!lower.endsWith(WA_USER_SUFFIX)) {
      throw new Error('Domain JID tidak didukung; hanya @s.whatsapp.net yang diperbolehkan.');
    }
    const localPart = trimmed.slice(0, -WA_USER_SUFFIX.length);
    const deviceMatch = /^(\d{8,16})(?::\d{1,4})?$/.exec(localPart);
    if (!deviceMatch?.[1]) {
      throw new Error('Format JID @s.whatsapp.net tidak valid.');
    }
    rawNumber = deviceMatch[1];
  } else if (!/^[\d\s+\-().]+$/.test(rawNumber)) {
    throw new Error('Nomor WhatsApp mengandung karakter yang tidak valid.');
  }

  let digits = rawNumber.replace(/[^\d]/g, '');
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
  } else if (digits.startsWith('0')) {
    digits = `${defaultCountryCode}${digits.slice(1)}`;
  }

  if (digits.length < 8 || digits.length > 16) {
    throw new Error('Nomor WhatsApp harus berisi 8 sampai 16 digit.');
  }

  return `${digits}${WA_USER_SUFFIX}`;
}

export function normalizeSenderId(input: string, defaultCountryCode = '62'): string {
  const trimmed = input.trim();
  if (isLid(trimmed)) {
    return normalizeLid(trimmed);
  }
  return normalizePhoneToJid(trimmed, defaultCountryCode);
}

/**
 * Normalizes a WhatsApp phone number into pure digits (no +, spaces, or @suffix)
 * as required by Baileys `requestPairingCode`.
 */
export function normalizePairPhone(input: string, defaultCountryCode = '62'): string {
  const jid = normalizePhoneToJid(input, defaultCountryCode);
  return jid.slice(0, -WA_USER_SUFFIX.length);
}
