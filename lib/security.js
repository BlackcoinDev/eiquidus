const crypto = require('crypto');

const SPECIAL_ADDRESSES = new Set(['coinbase', 'hidden_address', 'unknown_address']);
const BASE58_REGEX = /^[1-9A-HJ-NP-Za-km-z]{25,35}$/;
const BECH32_REGEX = /^[a-z]{1,83}1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{6,87}$/i;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function safeJson(value) {
  const json = JSON.stringify(value);
  if (json === undefined)
    return 'null';
  return json
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function escapeHtml(value) {
  if (value == null)
    return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizePeerString(value, maxLen = 128) {
  if (value == null)
    return '';
  let str = String(value);
  // strip ASCII control characters
  str = str.replace(/[\x00-\x1F\x7F]/g, '');
  // strip leading/trailing slashes commonly wrapping Bitcoin subver strings
  str = str.replace(/^\/+|\/+$/g, '');
  // strip angle brackets / quotes to harden storage as defense-in-depth
  str = str.replace(/[<>]/g, '');
  return str.trim().slice(0, maxLen);
}

// Match Blackcoin More key_io.cpp DecodeDestination precedence:
// 1. Valid Base58Check takes precedence (exact case preserved).
// 2. Valid single-case Bech32/Bech32m (all-lower or all-upper; mixed-case rejected) canonicalized to lowercase.
// 3. Optional internal pseudo-addresses ('coinbase', 'hidden_address', 'unknown_address').
function normalizeAddressQuery(input, options) {
  if (typeof input !== 'string')
    return null;

  const trimmed = input.trim();
  if (trimmed.length === 0 || trimmed.length > 128)
    return null;

  const allowSpecial = !options || options.allowSpecial !== false;
  if (allowSpecial && SPECIAL_ADDRESSES.has(trimmed))
    return trimmed;

  if (BASE58_REGEX.test(trimmed))
    return trimmed;

  const isAllLower = (trimmed === trimmed.toLowerCase());
  const isAllUpper = (trimmed === trimmed.toUpperCase());
  if ((isAllLower || isAllUpper) && BECH32_REGEX.test(trimmed))
    return trimmed.toLowerCase();

  return null;
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string')
    return false;
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB) && a.length === b.length;
}

function isDangerousKey(key) {
  return DANGEROUS_KEYS.has(String(key));
}

function isValidHostname(host) {
  if (typeof host !== 'string' || host.length === 0 || host.length > 255)
    return false;
  // IPv6 literal with optional port: [::1] or [::1]:3001
  if (host.startsWith('['))
    return /^\[[0-9a-fA-F:]+\](:\d{1,5})?$/.test(host);
  // Hostname or IPv4 with optional port
  return /^[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(host);
}

module.exports = {
  safeJson,
  escapeHtml,
  sanitizePeerString,
  normalizeAddressQuery,
  timingSafeEqualStr,
  isDangerousKey,
  isValidHostname
};
