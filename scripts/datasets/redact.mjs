/**
 * Removes what identifies a person or a machine from one sample: credentials (the application's redactor), absolute
 * paths, user names, host names, e-mail addresses, URLs, IP addresses, device and session ids. The same value gets the
 * same placeholder within a sample. A sample that holds binary data, or that still matches a secret or path pattern
 * afterwards, is rejected rather than exported.
 */
import os from 'node:os';
import { appSource } from '../lib/appSource.mjs';
import { Rejection } from './reject.mjs';

const { redactCredentialLikeText, redactSecretsDeep } = appSource('main/runtime/secretRedaction');
const { hasKnowledgeSecret, containsAbsolutePath } = appSource('main/knowledge/knowledgeSensitiveText');

const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/gu;
// eslint-disable-next-line no-control-regex
const UNPRINTABLE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffd]/u;
const ENCODED_BLOB = /[A-Za-z0-9+/]{512,}/u;

/**
 * A directory name may hold a few spaces; a final name holds one only when it ends in an extension. The bounds keep the
 * prose after a path from being taken for part of it.
 */
const DIRECTORIES = String.raw`(?:[^\\/\s"'|*?]+(?: [^\\/\s"'|*?]+){0,3}[\\/]+)*`;
const LAST = String.raw`(?:(?:[^\\/\s"'|*?,;:]+ )??[^\\/\s"'|*?,;:]*\.[A-Za-z0-9]{1,8}(?![A-Za-z0-9])|[^\\/\s"'|*?,;)\]}]*)`;
const BEFORE_PATH = String.raw`(?<=^|[\s"'\x60([{,:=>|;]|\\[nrt])`;
/** A compiler or linker flag written against its path: `-LC:\lib`, `-I/opt/include`. */
const FLAG = String.raw`(?<=(?<![A-Za-z0-9])-[A-Za-z])`;
/** A share written with forward slashes; a `:` before the slashes makes it a URL. */
const FORWARD_SHARE = new RegExp(
  String.raw`(?<![A-Za-z0-9_:/\\.])\/\/[A-Za-z0-9._-]{2,}\/+(?=[A-Za-z0-9._$-])${DIRECTORIES}${LAST}`,
  'gu',
);
const FLAG_PATH = new RegExp(String.raw`${FLAG}(?:[A-Za-z]:[\\/]+|\/(?=[A-Za-z0-9._-]))${DIRECTORIES}${LAST}`, 'gu');

const PATTERNS = [
  ['url', /\b(?!session:)[a-z][a-z0-9+.-]*:\/\/[^\s"'<>\x60)\]}]+/giu],
  ['email', /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/gu],
  ['path', FLAG_PATH],
  ['path', FORWARD_SHARE],
  ['path', new RegExp(String.raw`(?<![A-Za-z0-9])[A-Za-z]:[\\/]+${DIRECTORIES}${LAST}`, 'gu')],
  ['path', new RegExp(String.raw`\\{2,}[A-Za-z0-9._$-]{2,}\\+${DIRECTORIES}${LAST}`, 'gu')],
  ['path', new RegExp(String.raw`(?:${BEFORE_PATH}~?|~)\/(?=[A-Za-z0-9._-])${DIRECTORIES}${LAST}`, 'gu')],
  ['path', new RegExp(String.raw`\/(?:home|Users|root)\/${DIRECTORIES}${LAST}`, 'gu')],
  ['ip', /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\d.])/gu],
  [
    'ip',
    /(?<![\w:])(?=[0-9a-f:]*\d)(?:(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){2,6}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?|(?:[0-9a-f]{1,4})::[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)(?![\w:])/giu,
  ],
  [
    'host',
    /\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|cn|dev|local|lan|internal|corp|home|intranet|ai|co|uk|de|jp|ru|fr|edu|gov)(?![\w.-])/giu,
  ],
];

const HOME_NAME = /(?:[\\/]+(?:Users|home)[\\/]+)([^\\/"'\r\n:*?<>|,;]+)/giu;
const DEVICE_NAMES = String.raw`device_?id|serial(?:_?number)?|replayDeviceId|android_?serial`;
const DEVICE_KEY = new RegExp(`^(?:${DEVICE_NAMES})$`, 'iu');
/** Where a device serial is written inside a string; the first group is the serial. */
const SERIALS_IN_TEXT = [
  // A JSON field, at any depth of encoding.
  new RegExp(String.raw`(?:${DEVICE_NAMES})\\*["']\s*:\s*\\*["']([^"'\\\r\n<>\[\]]{3,})`, 'giu'),
  // `ANDROID_SERIAL=…`, `serial: …`; a serial has a digit, a type name does not.
  new RegExp(String.raw`\b(?:${DEVICE_NAMES})\s*[:=]\s*(?=[A-Za-z._:-]*\d)([A-Za-z0-9._:-]{6,})`, 'giu'),
  // `adb -s <serial>` and the lines of `adb devices`, with real or encoded tabs and newlines.
  /\badb(?:\.exe)?\s+-s\s+["']?(?=[A-Za-z._:-]*\d)([A-Za-z0-9._:-]{4,})/gu,
  /(?<=^|\n|\\n)(?=[A-Za-z._:-]*\d)([A-Za-z0-9._:-]{4,})(?:(?:\t|\\t)(?:device|offline|unauthorized|recovery|sideload)\b| +device +(?=(?:usb|product|model|transport_id):))/gu,
];
const serialsIn = (text) => SERIALS_IN_TEXT.flatMap((pattern) => [...text.matchAll(pattern)].map((match) => match[1]));
/** Account names too ordinary to replace wherever the word occurs; the paths holding them are replaced anyway. */
const ORDINARY = new Set(['root', 'user', 'admin', 'public', 'default', 'shared', 'runner', 'home']);

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

/** An encoded newline or tab before the value ends in a letter and still separates it. */
const wholeWord = (value, flags) =>
  new RegExp(`(?:(?<![A-Za-z0-9])|(?<=\\\\[nrt]))${escapeRegExp(value)}(?![A-Za-z0-9])`, flags);

const stringsOf = (value, key, found = []) => {
  if (typeof value === 'string') found.push([key, value]);
  else if (value && typeof value === 'object')
    for (const [child, entry] of Object.entries(value)) {
      if (!Array.isArray(value)) found.push(['', child]);
      stringsOf(entry, child, found);
    }
  return found;
};

function assertTextual(value) {
  if (value && typeof value === 'object') {
    if (value.type === 'image' && value.data) throw new Rejection('binary-content', 'an image is part of the sample');
    Object.values(value).forEach(assertTextual);
    return;
  }
  if (typeof value !== 'string') return;
  const text = value.replace(ANSI, '');
  if (UNPRINTABLE.test(text) || ENCODED_BLOB.test(text))
    throw new Rejection('binary-content', 'a string holds binary or encoded data');
}

/** Values known to identify this person or machine, found before anything is replaced. */
function knownValues(strings, { sessionIds, names }) {
  const known = new Map();
  const add = (kind, value) => {
    const text = value?.trim();
    if (text && text.length >= 3 && !ORDINARY.has(text.toLowerCase())) known.set(text, kind);
  };
  sessionIds.forEach((id) => add('session', id));
  names.users.forEach((name) => add('user', name));
  names.hosts.forEach((name) => add('host', name));
  for (const [key, text] of strings) {
    if (DEVICE_KEY.test(key)) add('device', text);
    serialsIn(text).forEach((serial) => add('device', serial));
    // An account name may hold a space, or the text after a bare home directory may follow it: both are taken.
    for (const match of text.matchAll(HOME_NAME))
      [match[1], match[1].trim().split(' ')[0]].forEach((name) => add('user', name));
  }
  // Longest first, so a name never splits a longer value that contains it.
  return [...known].sort(([left], [right]) => right.length - left.length);
}

const localNames = () => ({ users: [os.userInfo().username], hosts: [os.hostname()] });

export function redactSample(sample, { sessionIds = [], names = localNames() } = {}) {
  assertTextual(sample);
  const known = knownValues(stringsOf(sample), { sessionIds, names });
  const assigned = new Map();
  const counts = {};
  const placeholder = (kind, value) => {
    const key = `${kind}:${value}`;
    if (!assigned.has(key)) {
      counts[kind] = (counts[kind] ?? 0) + 1;
      assigned.set(key, `<${kind}-${counts[kind]}>`);
    }
    return assigned.get(key);
  };
  const text = (input) => {
    let output = redactCredentialLikeText(input.replace(ANSI, ''));
    // URLs and paths are replaced whole, so a name inside one does not leave its remainder behind.
    for (const [kind, pattern] of PATTERNS)
      output = output.replace(pattern, (match) => placeholder(kind, match.replace(/[\\/]+/gu, '/')));
    for (const [value, kind] of known)
      output = output.replace(wholeWord(value, 'giu'), () => placeholder(kind, value.toLowerCase()));
    return output;
  };
  const walk = (value) => {
    if (typeof value === 'string') return text(value);
    if (Array.isArray(value)) return value.map(walk);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [text(key), walk(entry)]));
  };
  const redacted = walk(redactSecretsDeep(sample).value);
  assertProven(redacted, known);
  return redacted;
}

function assertProven(value, known) {
  for (const [, text] of stringsOf(value)) {
    const rest = text.replace(/<[a-z]+-\d+>|\[REDACTED[^\]]*\]/gu, '');
    // The credential redactor runs on the text as exported: with the markers removed its patterns would match prose.
    const leftover =
      redactCredentialLikeText(text) !== text ||
      serialsIn(rest).length > 0 ||
      [FLAG_PATH, FORWARD_SHARE].some((pattern) => rest.search(pattern) >= 0) ||
      hasKnowledgeSecret(rest) ||
      containsAbsolutePath(rest) ||
      /[\\/](?:home|Users)[\\/]/u.test(rest) ||
      known.some(([name]) => wholeWord(name, 'iu').test(rest));
    if (leftover) throw new Rejection('redaction-unproven', `still matches a secret or path: ${rest.slice(0, 80)}`);
  }
}
