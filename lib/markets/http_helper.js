const request = require('postman-request');
const MARKET_TIMEOUT_MS = 10000;

function requestJson(uri, api_error_msg, cb) {
  request({ uri, json: true, timeout: MARKET_TIMEOUT_MS }, function(error, response, body) {
    if (error)
      return cb(error, null);
    if (response && response.statusCode && response.statusCode !== 200)
      return cb(`HTTP ${response.statusCode}: ${api_error_msg}`, null);
    if (body == null || body === '' || typeof body !== 'object')
      return cb(api_error_msg, null);
    return cb(null, body);
  });
}

function safeTimestampSec(value, isMillis = false) {
  if (value == null || value === '')
    return 0;
  let ms;
  if (typeof value === 'number') {
    ms = isMillis ? value : value * 1000;
  } else if (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim())) {
    const num = Number(value.trim());
    ms = isMillis ? num : num * 1000;
  } else {
    ms = new Date(value).getTime();
  }
  if (!Number.isFinite(ms) || ms <= 0)
    return 0;
  return Math.floor(ms / 1000);
}

module.exports = {
  MARKET_TIMEOUT_MS,
  requestJson,
  safeTimestampSec
};
