/**
 * Lightweight bounded in-memory TTL cache with optional LRU-style eviction.
 * Designed for short-lived hot-endpoint responses and descriptor lookups.
 */
function createTtlCache(options = {}) {
  const ttlMs = (typeof options.ttlMs === 'number' && options.ttlMs > 0) ? options.ttlMs : 10000;
  const maxEntries = (typeof options.maxEntries === 'number' && options.maxEntries > 0) ? Math.floor(options.maxEntries) : 1000;
  const nowFn = (typeof options.now === 'function') ? options.now : Date.now;
  const store = new Map();

  function get(key) {
    const entry = store.get(key);
    if (!entry)
      return undefined;
    if (nowFn() >= entry.expiresAt) {
      store.delete(key);
      return undefined;
    }
    return entry.value;
  }

  function set(key, value, customTtlMs) {
    const ttl = (typeof customTtlMs === 'number' && customTtlMs > 0) ? customTtlMs : ttlMs;
    if (store.has(key))
      store.delete(key);
    else if (store.size >= maxEntries) {
      const oldestKey = store.keys().next().value;
      if (oldestKey !== undefined)
        store.delete(oldestKey);
    }
    store.set(key, { value, expiresAt: nowFn() + ttl });
    return value;
  }

  function has(key) {
    return get(key) !== undefined;
  }

  function del(key) {
    return store.delete(key);
  }

  function clear() {
    store.clear();
  }

  function size() {
    return store.size;
  }

  return { get, set, has, delete: del, clear, size };
}

module.exports = {
  createTtlCache
};
