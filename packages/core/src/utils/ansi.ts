/* eslint-disable no-control-regex */
// Matches OSC (BEL or ST terminated), CSI sequences, DCS/SOS/PM/APC, and 2-byte ESC codes
const OSC_PATTERN = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const DCS_PATTERN = /\u001b[PX^_][^\u001b]*\u001b\\/g;
const CSI_PATTERN = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const ESC_SINGLE_PATTERN = /\u001b[@-Z\\-_]/g;
const CONTROL_CHARS_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
/* eslint-enable no-control-regex */

/**
 * Strips terminal ANSI escape codes and simulates carriage-return (\r)
 * line overwrites so spinners/progress bars don't pollute prompt matching.
 */
export function stripAnsi(input: string): string {
  const withoutAnsi = input
    .replace(OSC_PATTERN, '')
    .replace(DCS_PATTERN, '')
    .replace(CSI_PATTERN, '')
    .replace(ESC_SINGLE_PATTERN, '');

  const normalizedNewlines = withoutAnsi.replace(/\r\n/g, '\n');

  const resolvedLines = normalizedNewlines.split('\n').map((line) => {
    if (!line.includes('\r')) {
      return line;
    }
    const segments = line.split('\r');
    let last = '';
    for (const seg of segments) {
      if (seg.length > 0) {
        last = seg;
      }
    }
    return last;
  });

  return resolvedLines.join('\n').replace(CONTROL_CHARS_PATTERN, '');
}

const CONFIRM_TOKEN_PATTERNS: RegExp[] = [
  /\[(?:y\/n|yes\/no)\]\s*:?\s*$/i,
  /\((?:y\/n|yes\/no)\)\s*:?\s*$/i,
  /\b(?:press|hit)\s+(?:enter|return|any key)\b/i,
  /\b(?:continue|proceed|confirm|overwrite|replace|delete|remove|install|apply|approve|allow|trust)\b[^?]*\?\s*$/i,
];

const URL_QUERY_END = /https?:\/\/[^\s?]+\?[^\s]*$/;

/**
 * Detects whether the last non-empty terminal line looks like an interactive
 * CLI prompt waiting for human input.
 */
export function detectInteractivePrompt(cleanText: string): string | null {
  const lines = cleanText.split('\n');
  let tail = '';
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const candidate = lines[i]?.trim() ?? '';
    if (candidate.length > 0) {
      tail = candidate;
      break;
    }
  }

  if (tail.length === 0 || URL_QUERY_END.test(tail)) {
    return null;
  }

  for (const pattern of CONFIRM_TOKEN_PATTERNS) {
    if (pattern.test(tail)) {
      return truncatePrompt(tail);
    }
  }

  // Inquirer / Clack / generic question line ending with '?'
  if (/^[?❯>›]\s+\S/.test(tail) && tail.endsWith('?')) {
    return truncatePrompt(tail);
  }

  if (tail.endsWith('?') && tail.length <= 160 && !/[{};]$/.test(tail.slice(0, -1))) {
    const withoutQ = tail.slice(0, -1).trim();
    // Avoid matching bare "?" or TypeScript optional-type syntax like "foo?:" or single tokens
    if (withoutQ.length >= 4 && !/[:=<>]$/.test(withoutQ) && /\s/.test(withoutQ)) {
      return truncatePrompt(tail);
    }
  }

  return null;
}

/**
 * Picks the appropriate affirmative stdin payload for a detected CLI prompt.
 */
export function resolvePromptConfirmInput(promptLine: string): string {
  if (/\byes\s*\/\s*no\b/i.test(promptLine)) {
    return 'yes\n';
  }
  if (/\b(?:press|hit)\s+(?:enter|return|any key)\b/i.test(promptLine)) {
    return '\n';
  }
  return 'y\n';
}

function truncatePrompt(line: string, maxLength = 240): string {
  if (line.length <= maxLength) {
    return line;
  }
  return `${line.slice(0, maxLength - 1)}…`;
}
