// Rate limiting class (fixed-interval/token-style scheduler) with safe timers and bounded queue
var RateLimit = (function() {
  var RateLimit = function(maxOps, interval, allowBursts, maxQueueSize) {
    this._maxOps = (typeof maxOps === 'number' && maxOps > 0) ? maxOps : 1;
    this._interval = (typeof interval === 'number' && interval > 0) ? interval : 1000;
    this._allowBursts = Boolean(allowBursts);
    this._maxQueueSize = (typeof maxQueueSize === 'number' && maxQueueSize > 0) ? maxQueueSize : 1000;

    this._numOps = 0;
    this._start = Date.now();
    this._queue = [];
    this._timer = null;
  };

  RateLimit.prototype._scheduleDrain = function(delayMs) {
    if (this._timer != null || this._queue.length === 0)
      return;
    var that = this;
    var safeDelay = Math.max(1, Math.ceil(Number.isFinite(delayMs) ? delayMs : this._interval));
    this._timer = setTimeout(function() {
      that._timer = null;
      that.schedule();
    }, safeDelay);
  };

  RateLimit.prototype.schedule = function(fn) {
    var now = Date.now(),
        elapsed = now - this._start;

    if (elapsed >= this._interval) {
      this._numOps = 0;
      this._start = now;
      elapsed = 0;
    }

    var canRun = this._allowBursts
      ? (this._numOps < this._maxOps)
      : (this._numOps === 0 || (elapsed / this._numOps) >= (this._interval / this._maxOps));

    if (canRun) {
      var task = null;
      if (this._queue.length === 0) {
        task = (typeof fn === 'function') ? fn : null;
      } else {
        if (typeof fn === 'function') {
          if (this._queue.length >= this._maxQueueSize)
            return false;
          this._queue.push(fn);
        }
        task = this._queue.shift() || null;
      }

      if (task) {
        this._numOps++;
        task();
      }

      if (this._queue.length > 0) {
        var nextDelay = this._allowBursts
          ? Math.max(1, this._interval - (Date.now() - this._start))
          : Math.max(1, this._interval / this._maxOps);
        this._scheduleDrain(nextDelay);
      }
      return true;
    }

    if (typeof fn === 'function') {
      if (this._queue.length >= this._maxQueueSize)
        return false;
      this._queue.push(fn);
    }

    if (this._queue.length > 0) {
      var waitMs;
      if (this._allowBursts) {
        waitMs = Math.max(1, this._interval - elapsed);
      } else {
        var slotInterval = this._interval / this._maxOps;
        waitMs = Math.max(1, Math.ceil(this._numOps * slotInterval - elapsed));
      }
      this._scheduleDrain(waitMs);
    }

    return true;
  };

  return RateLimit;
})();

// Per-worker in-memory sliding-window Express middleware
function createSlidingWindowMiddleware(options) {
  const opts = options || {};
  const windowMs = (typeof opts.windowMs === 'number' && opts.windowMs > 0) ? opts.windowMs : 60000;
  const maxRequests = (typeof opts.maxRequests === 'number' && opts.maxRequests > 0) ? opts.maxRequests : 120;
  const maxKeys = (typeof opts.maxKeys === 'number' && opts.maxKeys > 0) ? opts.maxKeys : 10000;
  const nowFn = (typeof opts.nowFn === 'function') ? opts.nowFn : Date.now;
  const keyFn = (typeof opts.keyFn === 'function')
    ? opts.keyFn
    : (req) => req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';

  const hits = new Map();
  let lastPrune = nowFn();

  function prune(now) {
    const cutoff = now - windowMs;
    for (const [key, timestamps] of hits) {
      while (timestamps.length > 0 && timestamps[0] <= cutoff)
        timestamps.shift();
      if (timestamps.length === 0)
        hits.delete(key);
    }
    lastPrune = now;
  }

  return function slidingWindowRateLimiter(req, res, next) {
    const now = nowFn();
    if (now - lastPrune >= windowMs || hits.size > maxKeys)
      prune(now);

    const key = String(keyFn(req));
    const cutoff = now - windowMs;
    let timestamps = hits.get(key);

    if (!timestamps) {
      if (hits.size >= maxKeys) {
        // Bound memory even under spoofed/unique IP floods
        const oldestKey = hits.keys().next().value;
        if (oldestKey !== undefined)
          hits.delete(oldestKey);
      }
      timestamps = [];
      hits.set(key, timestamps);
    }

    while (timestamps.length > 0 && timestamps[0] <= cutoff)
      timestamps.shift();

    if (timestamps.length >= maxRequests) {
      const retryAfterSec = Math.max(1, Math.ceil((timestamps[0] + windowMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({ error: 'Too many requests' });
      return;
    }

    timestamps.push(now);
    next();
  };
}

module.exports = {
  RateLimit: RateLimit,
  createSlidingWindowMiddleware: createSlidingWindowMiddleware
};