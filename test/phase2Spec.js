const EventEmitter = require('events');
const { PassThrough } = require('stream');
const http = require('http');
const fs = require('fs');
const path = require('path');
const jsonrpc = require('../lib/jsonrpc');
const node = require('../lib/node');
const nodeapi = require('../lib/nodeapi');
const ratelimit = require('../lib/ratelimit');
const settings = require('../lib/settings');
const explorer = require('../lib/explorer');
const db = require('../lib/database');
const app = require('../app');

function invokeApp(targetApp, opts = {}) {
  const { method = 'GET', url = '/', headers = {}, remoteAddress = '198.51.100.1' } = (typeof opts === 'string' ? { url: opts } : opts);
  return new Promise((resolve, reject) => {
    const socket = new PassThrough();
    socket.remoteAddress = remoteAddress;
    socket.cork = () => {};
    socket.uncork = () => {};

    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = url;
    req.headers = Object.assign({ host: 'example.com' }, headers);
    req._read = () => {};
    req.push(null);

    const res = new http.ServerResponse(req);
    const chunks = [];
    res.assignSocket(socket);

    res.write = function(chunk, encoding, cb) {
      if (chunk != null)
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : 'utf8'));
      if (typeof encoding === 'function')
        encoding();
      else if (typeof cb === 'function')
        cb();
      return true;
    };

    res.end = function(chunk, encoding, cb) {
      if (chunk != null && typeof chunk !== 'function')
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : 'utf8'));
      const text = Buffer.concat(chunks).toString('utf8');
      let body = text;
      try {
        body = JSON.parse(text);
      } catch (_) {}
      if (typeof chunk === 'function')
        chunk();
      else if (typeof encoding === 'function')
        encoding();
      else if (typeof cb === 'function')
        cb();
      resolve({ status: res.statusCode, headers: res.getHeaders(), body, text });
      return res;
    };

    try {
      targetApp(req, res, (err) => {
        if (err)
          reject(err);
        else
          resolve({ status: res.statusCode, headers: res.getHeaders(), body: null, text: '' });
      });
    } catch (err) {
      reject(err);
    }
  });
}

function createFakeHttp(handler) {
  return {
    request(options) {
      const req = new EventEmitter();
      req.options = options;
      req.destroyed = false;
      req.setTimeout = () => req;
      req.destroy = () => { req.destroyed = true; };
      req.end = (payload) => {
        req.payload = payload;
        process.nextTick(() => handler(req, options, payload));
      };
      return req;
    }
  };
}

describe('Phase 2 HTTP, RPC, rate limiter, and crash fixes', function() {
  describe('lib/jsonrpc.js and lib/node.js hardening', function() {
    it('sets Content-Type and UTF-8 byte Content-Length and decodes split multibyte UTF-8 chunks cleanly', function(done) {
      const fakeHttp = createFakeHttp((req, opts, payload) => {
        expect(opts.headers['Content-Type']).toEqual('application/json');
        expect(opts.headers['Content-Length']).toEqual(Buffer.byteLength(payload, 'utf8'));
        expect(opts.agent).toEqual(jsonrpc.defaultHttpAgent);

        const res = new EventEmitter();
        res.statusCode = 200;
        res.headers = { 'content-type': 'application/json' };
        res.complete = true;
        req.emit('response', res);

        const jsonBuf = Buffer.from(JSON.stringify({ result: 'héllo 🚀', error: null }), 'utf8');
        const splitIdx = jsonBuf.indexOf(0xF0) + 2; // split mid-emoji
        res.emit('data', jsonBuf.slice(0, splitIdx));
        res.emit('data', jsonBuf.slice(splitIdx));
        res.emit('end');
      });

      const client = new jsonrpc.Client({ host: '127.0.0.1', port: 15715 });
      client.http = fakeHttp;
      client.call('getinfo', ['✓'], (result) => {
        expect(result).toEqual('héllo 🚀');
        done();
      }, (err) => done.fail(err));
    });

    it('settles callback once on mid-body aborted/premature close responses', function(done) {
      const fakeHttp = createFakeHttp((req) => {
        const res = new EventEmitter();
        res.statusCode = 200;
        res.headers = {};
        res.complete = false;
        req.emit('response', res);
        res.emit('data', Buffer.from('{"result":'));
        res.emit('aborted');
        res.emit('close');
      });

      const client = new jsonrpc.Client({ host: '127.0.0.1', port: 15715 });
      client.http = fakeHttp;
      let calls = 0;
      client.call('getinfo', [], () => done.fail('should not succeed'), (err) => {
        calls++;
        expect(calls).toEqual(1);
        expect(err.code).toEqual('ECONNRESET');
        setTimeout(() => {
          expect(calls).toEqual(1);
          done();
        }, 10);
      });
    });

    it('handles malformed JSON, null decodedResponse, and null error fields without crashing', function(done) {
      let step = 0;
      const payloads = [
        'not-json',
        'null',
        '{"error":null}',
        '{"error":{"code":-5}}'
      ];
      const fakeHttp = createFakeHttp((req) => {
        const res = new EventEmitter();
        res.statusCode = 200;
        res.headers = {};
        res.complete = true;
        req.emit('response', res);
        res.emit('data', Buffer.from(payloads[step++]));
        res.emit('end');
      });

      const client = new jsonrpc.Client({ host: '127.0.0.1', port: 15715 });
      client.http = fakeHttp;

      function runOne() {
        return new Promise((resolve) => {
          client.call('getinfo', [], () => resolve('ok'), (err) => resolve(err));
        });
      }

      Promise.all([runOne(), runOne(), runOne(), runOne()]).then((results) => {
        expect(results[0] instanceof Error).toBeTrue();
        expect(results[1] instanceof Error).toBeTrue();
        expect(results[2] instanceof Error).toBeTrue();
        expect(results[3] instanceof Error).toBeTrue();
        expect(results[3].code).toEqual(-5);
        done();
      });
    });

    it('preserves all items for multi-call batch RPC through lib/node.js', function(done) {
      const fakeHttp = createFakeHttp((req) => {
        const res = new EventEmitter();
        res.statusCode = 200;
        res.headers = {};
        res.complete = true;
        req.emit('response', res);
        res.emit('data', Buffer.from(JSON.stringify([
          { id: '1-0', result: 'hash-a', error: null },
          { id: '1-1', result: 'hash-b', error: null }
        ])));
        res.emit('end');
      });

      const wrapper = new node.Client({ host: '127.0.0.1', port: 15715 });
      wrapper.rpc.http = fakeHttp;
      wrapper.cmd([
        { method: 'getblockhash', params: [1] },
        { method: 'getblockhash', params: [2] }
      ], (err, response) => {
        expect(err).toBeNull();
        expect(Array.isArray(response)).toBeTrue();
        expect(response.length).toEqual(2);
        expect(response[0].result).toEqual('hash-a');
        expect(response[1].result).toEqual('hash-b');
        done();
      });
    });
  });

  describe('lib/nodeapi.js legacy validation and error handling', function() {
    let origClient;
    let origEnabled;
    let origRawTx;
    let origBlockHash;
    let origVerifyMsg;
    let origSendMany;

    beforeEach(function() {
      origClient = null;
      origEnabled = settings.api_page.enabled;
      origRawTx = settings.api_page.public_apis.rpc.getrawtransaction.enabled;
      origBlockHash = settings.api_page.public_apis.rpc.getblockhash.enabled;
      origVerifyMsg = settings.api_page.public_apis.rpc.verifymessage ? settings.api_page.public_apis.rpc.verifymessage.enabled : undefined;
      origSendMany = settings.api_page.public_apis.rpc.sendmany ? settings.api_page.public_apis.rpc.sendmany.enabled : undefined;

      settings.api_page.enabled = true;
      settings.api_page.public_apis.rpc.getrawtransaction.enabled = true;
      settings.api_page.public_apis.rpc.getblockhash.enabled = true;
      settings.api_page.public_apis.rpc.verifymessage = { enabled: true };
      settings.api_page.public_apis.rpc.sendmany = { enabled: true };
      nodeapi.setAccess('all');
    });

    afterEach(function() {
      settings.api_page.enabled = origEnabled;
      settings.api_page.public_apis.rpc.getrawtransaction.enabled = origRawTx;
      settings.api_page.public_apis.rpc.getblockhash.enabled = origBlockHash;
      if (origVerifyMsg === undefined)
        delete settings.api_page.public_apis.rpc.verifymessage;
      else
        settings.api_page.public_apis.rpc.verifymessage = { enabled: origVerifyMsg };
      if (origSendMany === undefined)
        delete settings.api_page.public_apis.rpc.sendmany;
      else
        settings.api_page.public_apis.rpc.sendmany = { enabled: origSendMany };
    });

    it('rejects sendmany when passphrase is missing with HTTP 403 and no headers-sent crash', async function() {
      let called = false;
      nodeapi.setWalletDetails({ rpc: {}, cmd: () => { called = true; } });
      const res = await invokeApp(nodeapi.app, { url: '/sendmany?B62qre3erTHsQckNu8F7B5p2A1G9vK8z11=1' });
      expect(res.status).toEqual(403);
      expect(called).toBeFalse();
    });

    it('handles null RPC response and returns 502 on general RPC errors', async function() {
      nodeapi.setWalletDetails({
        rpc: {},
        cmd: (cmd, cb) => cb(null, null)
      });
      let res = await invokeApp(nodeapi.app, '/getblockhash?height=1');
      expect(res.status).toEqual(200);
      expect(res.text).toEqual('');

      nodeapi.setWalletDetails({
        rpc: {},
        cmd: (cmd, cb) => cb(new Error('node down'))
      });
      res = await invokeApp(nodeapi.app, '/getblockhash?height=1');
      expect(res.status).toEqual(502);
    });

    it('validates getblockhash, getrawtransaction, and verifymessage with % safely', async function() {
      let lastCmd = null;
      nodeapi.setWalletDetails({
        rpc: {},
        cmd: (cmd, cb) => { lastCmd = cmd; cb(null, true); }
      });

      expect((await invokeApp(nodeapi.app, '/getblockhash?height=-5')).status).toEqual(400);
      expect((await invokeApp(nodeapi.app, '/getblockhash?height=abc')).status).toEqual(400);
      expect((await invokeApp(nodeapi.app, '/getrawtransaction?txid=short')).status).toEqual(400);

      const txid = '8c56c1eb934a6e41b61590a3d16146eddc5455a4fe46418726f67d355429f05e';
      for (const [q, expected] of [['0', 0], ['1', 1], ['2', 2], ['true', 1], ['false', 0]]) {
        const r = await invokeApp(nodeapi.app, `/getrawtransaction?txid=${txid}&decrypt=${q}`);
        expect(r.status).toEqual(200);
        expect(lastCmd[0].params).toEqual([txid, expected]);
      }
      expect((await invokeApp(nodeapi.app, `/getrawtransaction?txid=${txid}&decrypt=3`)).status).toEqual(400);
      expect((await invokeApp(nodeapi.app, `/getrawtransaction?txid=${txid}&decrypt=maybe`)).status).toEqual(400);

      // %25 decodes once in Express to literal '%', which used to throw URIError on duplicate decodeURIComponent
      const res = await invokeApp(nodeapi.app, '/verifymessage?address=B62qre3erTHsQckNu8F7B5p2A1G9vK8z11&signature=abc%25def%20ghi&message=hi');
      expect(res.status).toEqual(200);
      expect(lastCmd[0].params[1]).toEqual('abc%def+ghi');
    });
  });

  describe('lib/ratelimit.js and sliding-window middleware', function() {
    it('does not crash on empty-queue timer calls or NaN first-call delay', function(done) {
      const limiter = new ratelimit.RateLimit(1, 50, true, 10);
      let count = 0;
      expect(limiter.schedule(() => { count++; })).toBeTrue();
      expect(limiter.schedule(() => { count++; })).toBeTrue();
      expect(limiter.schedule()).toBeTrue(); // no-op without fn must not throw
      expect(count).toEqual(1);
      setTimeout(() => {
        expect(count).toEqual(2);
        done();
      }, 90);
    });

    it('enforces bounded queue size', function() {
      const limiter = new ratelimit.RateLimit(1, 5000, true, 2);
      expect(limiter.schedule(() => {})).toBeTrue(); // runs immediately
      expect(limiter.schedule(() => {})).toBeTrue(); // queued #1
      expect(limiter.schedule(() => {})).toBeTrue(); // queued #2
      expect(limiter.schedule(() => {})).toBeFalse(); // rejected (queue full)
    });

    it('returns HTTP 429 with Retry-After when sliding-window limit is exceeded', function() {
      let now = 10000;
      const mw = ratelimit.createSlidingWindowMiddleware({
        windowMs: 60000,
        maxRequests: 2,
        nowFn: () => now
      });

      function call(ip) {
        let status = 200;
        let nextCalled = false;
        const headers = {};
        const req = { ip, socket: { remoteAddress: ip } };
        const res = {
          setHeader: (k, v) => { headers[k] = v; },
          status: (code) => { status = code; return res; },
          json: (body) => { res.body = body; }
        };
        mw(req, res, () => { nextCalled = true; });
        return { status, headers, nextCalled };
      }

      expect(call('1.1.1.1').nextCalled).toBeTrue();
      expect(call('1.1.1.1').nextCalled).toBeTrue();
      const blocked = call('1.1.1.1');
      expect(blocked.nextCalled).toBeFalse();
      expect(blocked.status).toEqual(429);
      expect(Number(blocked.headers['Retry-After'])).toBeGreaterThan(0);
      expect(call('2.2.2.2').nextCalled).toBeTrue();

      now += 61000;
      expect(call('1.1.1.1').nextCalled).toBeTrue();
    });
  });

  describe('app.js crash-path and TLS reload guards', function() {
    it('reports real Decimal128 Stats supply/prices on /ext/getsummary/internal', async function() {
      const mongoose = require('mongoose');
      const Stats = require('../models/stats');
      const origHashrate = explorer.get_hashrate;
      const origStats = db.get_stats;
      const origMn = explorer.get_masternodecount;
      const origDiff = explorer.get_difficulty;
      const origConn = explorer.get_connectioncount;
      const origBlock = explorer.get_blockcount;
      try {
        const statsDoc = new Stats({
          coin: settings.coin.name,
          supply: mongoose.Types.Decimal128.fromString('1000.5'),
          last_price: mongoose.Types.Decimal128.fromString('0.00002'),
          last_usd_price: mongoose.Types.Decimal128.fromString('0.05')
        });
        expect(typeof statsDoc.supply).toEqual('object');

        explorer.get_hashrate = (cb) => cb('12.5');
        db.get_stats = (coin, cb) => cb(statsDoc);
        explorer.get_masternodecount = (cb) => cb(null);
        explorer.get_difficulty = (cb) => cb(3.25);
        explorer.get_connectioncount = (cb) => cb(12);
        explorer.get_blockcount = (cb) => cb(500);
        if (typeof app._clearResponseCaches === 'function')
          app._clearResponseCaches();

        const res = await invokeApp(app, { url: '/ext/getsummary/internal' });
        expect(res.status).toEqual(200);
        expect(res.body.supply).toEqual('1,001');
        expect(res.body.lastUSDPrice).toEqual('0.05');
        expect(res.body.usdMarketcap).toEqual('50.025');
        expect(res.body.marketcap).toEqual('0.02001');
        expect(res.body.connections).toEqual(12);
        expect(res.body.blockcount).toEqual(500);
      } finally {
        explorer.get_hashrate = origHashrate;
        db.get_stats = origStats;
        explorer.get_masternodecount = origMn;
        explorer.get_difficulty = origDiff;
        explorer.get_connectioncount = origConn;
        explorer.get_blockcount = origBlock;
      }
    });

    it('renders mempool transactions with 0 confirmations and no /block/- link', function() {
      const pug = require('pug');
      const html = pug.renderFile(path.join(__dirname, '..', 'views', 'tx.pug'), Object.assign({}, app.locals, {
        settings: Object.assign({}, settings, { panel1: '', panel2: '', panel3: '', panel4: '', panel5: '' }),
        active: 'tx',
        tx: { txid: 'a'.repeat(64), vin: [], vout: [], total: '0', timestamp: 1700000000, blockhash: '-', blockindex: -1, unconfirmed: true },
        orphan: null,
        confirmations: settings.shared_pages.confirmations,
        blockcount: -1,
        extracted_by_addresses: [],
        showSync: false,
        page_title_prefix: 'test'
      }));
      expect(html).not.toContain('href="/block/-"');
      expect(html).toContain('Unconfirmed (mempool)');
      expect(html).toMatch(/table-danger">0</);
    });

    it('runs all queued RateLimit jobs in a child process without unref dropping them', function() {
      const { execFileSync } = require('child_process');
      const script = "const { RateLimit } = require('./lib/ratelimit'); const rl = new RateLimit(1, 20, false); let n = 0; for (let i = 0; i < 3; i++) rl.schedule(() => { n++; if (n === 3) console.log('done3'); });";
      const out = execFileSync(process.execPath, ['-e', script], { cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 5000 });
      expect(out.trim()).toEqual('done3');
    });

    it('handles dash hashrate and missing stats safely on /ext/getsummary/internal', async function() {
      const origHashrate = explorer.get_hashrate;
      const origStats = db.get_stats;
      const origMn = explorer.get_masternodecount;
      const origDiff = explorer.get_difficulty;
      const origConn = explorer.get_connectioncount;
      const origBlock = explorer.get_blockcount;
      try {
        explorer.get_hashrate = (cb) => cb('-');
        db.get_stats = (coin, cb) => cb(null);
        explorer.get_masternodecount = (cb) => cb(null);
        explorer.get_difficulty = (cb) => cb({ 'proof-of-stake': 12.345 });
        explorer.get_connectioncount = (cb) => cb(5);
        explorer.get_blockcount = (cb) => cb(123);
        if (typeof app._clearResponseCaches === 'function')
          app._clearResponseCaches();

        const res = await invokeApp(app, { url: '/ext/getsummary/internal' });
        expect(res.status).toEqual(200);
        expect(res.body.hashrate).toEqual('0.00');
        expect(res.body.supply).toEqual('0');
        expect(res.body.marketcap).toEqual('0.00');
        expect(res.body.connections).toEqual(5);
        expect(res.body.blockcount).toEqual(123);
      } finally {
        explorer.get_hashrate = origHashrate;
        db.get_stats = origStats;
        explorer.get_masternodecount = origMn;
        explorer.get_difficulty = origDiff;
        explorer.get_connectioncount = origConn;
        explorer.get_blockcount = origBlock;
      }
    });

    it('rejects malformed masternode reward since/hash and invalid QR lengths', async function() {
      const origApi = settings.api_page.enabled;
      const origRewards = settings.api_page.public_apis.ext.getmasternoderewards.enabled;
      try {
        settings.api_page.enabled = true;
        settings.api_page.public_apis.ext.getmasternoderewards.enabled = true;
        const res = await invokeApp(app, { url: '/ext/getmasternoderewards/not-an-addr/abc' });
        expect(res.status).toEqual(400);
      } finally {
        settings.api_page.enabled = origApi;
        settings.api_page.public_apis.ext.getmasternoderewards.enabled = origRewards;
      }

      const qrRes = await invokeApp(app, { url: '/qr/' + 'a'.repeat(300) });
      expect(qrRes.status).toEqual(400);
    });

    it('keeps previous TLS secure context when reload fails', function() {
      let applied = 0;
      const fakeServer = {
        setSecureContext() {
          applied++;
          throw new Error('corrupt cert');
        }
      };
      expect(app._reloadTlsContext(fakeServer, () => null)).toBeFalse();
      expect(applied).toEqual(0);
      expect(app._reloadTlsContext(fakeServer, () => ({ key: 'k', cert: 'c' }))).toBeFalse();
      expect(applied).toEqual(1);
    });

    it('bounds masternode reward aggregations and uses cluster.isPrimary + SIGTERM', function() {
      const root = path.join(__dirname, '..');
      const clusterSrc = fs.readFileSync(path.join(root, 'bin/cluster'), 'utf8');
      expect(clusterSrc).toContain('cluster.isPrimary');
      expect(clusterSrc).toContain("process.on('SIGTERM'");
      expect(clusterSrc).toContain('isShuttingDown');
      expect(clusterSrc).toContain('isRestarting');

      const instanceSrc = fs.readFileSync(path.join(root, 'bin/instance'), 'utf8');
      expect(instanceSrc).toContain("process.on('SIGTERM'");
      expect(instanceSrc).toContain('closeIdleConnections');
      expect(instanceSrc).toContain('closeAllConnections');
      expect(instanceSrc).toContain('_startTlsServer');
      expect(instanceSrc).toContain('_closeTlsResources');
    });
  });
});
