const { PassThrough } = require('stream');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const pug = require('pug');
const security = require('../lib/security');
const settings = require('../lib/settings');
const nodeapi = require('../lib/nodeapi');
const explorer = require('../lib/explorer');

function invokeMiddleware(app, { method = 'GET', url = '/', headers = {}, body = null, remoteAddress = '203.0.113.10' } = {}) {
  return new Promise((resolve, reject) => {
    const socket = new PassThrough();
    socket.remoteAddress = remoteAddress;
    socket.cork = () => {};
    socket.uncork = () => {};

    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = url;
    req.headers = Object.assign({}, headers);
    req._read = () => {};

    const payload = (body != null) ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    if (payload != null && !req.headers['content-length'])
      req.headers['content-length'] = String(Buffer.byteLength(payload, 'utf8'));
    if (payload != null)
      req.push(Buffer.from(payload, 'utf8'));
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
      let parsed = text;
      try {
        parsed = JSON.parse(text);
      } catch (_) {}

      if (typeof chunk === 'function')
        chunk();
      else if (typeof encoding === 'function')
        encoding();
      else if (typeof cb === 'function')
        cb();

      resolve({ status: res.statusCode, headers: res.getHeaders(), body: parsed, text: text });
      return res;
    };

    try {
      app(req, res, (err) => {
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

describe('Phase 1 security hardening', function() {
  describe('nodeapi /api/* access control', function() {
    let origApiPageEnabled;
    let origGetinfoEnabled;

    beforeEach(function() {
      origApiPageEnabled = settings.api_page.enabled;
      origGetinfoEnabled = settings.api_page.public_apis.rpc.getinfo ? settings.api_page.public_apis.rpc.getinfo.enabled : undefined;
    });

    afterEach(function() {
      settings.api_page.enabled = origApiPageEnabled;
      if (origGetinfoEnabled !== undefined)
        settings.api_page.public_apis.rpc.getinfo.enabled = origGetinfoEnabled;
    });

    it('blocks Host: 127.0.0.1 bypass for disabled/unexposed RPC methods', async function() {
      let rpcCalled = false;
      nodeapi.setWalletDetails({
        rpc: true,
        cmd: (_cmd, cb) => { rpcCalled = true; cb(null, { balance: 999 }); }
      });

      const res = await invokeMiddleware(nodeapi.app, {
        url: '/getinfo',
        headers: { host: '127.0.0.1:3001' }
      });

      expect(res.status).toEqual(403);
      expect(rpcCalled).toBeFalse();
    });

    it('blocks Host: 127.0.0.1 bypass when api_page.enabled is false', async function() {
      settings.api_page.enabled = false;
      let rpcCalled = false;
      nodeapi.setWalletDetails({
        rpc: true,
        cmd: (_cmd, cb) => { rpcCalled = true; cb(null, 123); }
      });

      const res = await invokeMiddleware(nodeapi.app, {
        url: '/getblockcount',
        headers: { host: '127.0.0.1' }
      });

      expect(res.status).toEqual(403);
      expect(rpcCalled).toBeFalse();
    });

    it('does not crash when Host header is missing and blocks prototype property names', async function() {
      const resMissingHost = await invokeMiddleware(nodeapi.app, {
        url: '/gettxoutsetinfo',
        headers: {}
      });
      expect(resMissingHost.status).toEqual(403);

      const resProto = await invokeMiddleware(nodeapi.app, {
        url: '/constructor',
        headers: { host: 'example.com' }
      });
      expect(resProto.status).toEqual(403);
    });
  });

  describe('address normalization (Base58/Bech32 rules & regex injection prevention)', function() {
    it('preserves exact Base58Check case', function() {
      const addr = 'B62qre3erTHsQckNu8F7B5p2A1G9vK8z11';
      expect(security.normalizeAddressQuery(addr)).toEqual(addr);
    });

    it('canonicalizes single-case Bech32/Bech32m to lowercase and rejects mixed-case', function() {
      const lower = 'blk1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh';
      const upper = lower.toUpperCase();
      const mixed = 'Blk1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh';

      expect(security.normalizeAddressQuery(lower)).toEqual(lower);
      expect(security.normalizeAddressQuery(upper)).toEqual(lower);
      expect(security.normalizeAddressQuery(mixed)).toBeNull();
    });

    it('rejects MongoDB regex injection and ReDoS payloads', function() {
      expect(security.normalizeAddressQuery('.*')).toBeNull();
      expect(security.normalizeAddressQuery('(a+)+$')).toBeNull();
      expect(security.normalizeAddressQuery('^$')).toBeNull();
      expect(security.normalizeAddressQuery('B62qre3erTHsQckNu8F7B5p2A1G9v.*')).toBeNull();
      expect(security.normalizeAddressQuery('')).toBeNull();
      expect(security.normalizeAddressQuery(null)).toBeNull();
    });

    it('gates internal pseudo-addresses via allowSpecial option', function() {
      expect(security.normalizeAddressQuery('coinbase')).toEqual('coinbase');
      expect(security.normalizeAddressQuery('hidden_address')).toEqual('hidden_address');
      expect(security.normalizeAddressQuery('coinbase', { allowSpecial: false })).toBeNull();
    });
  });

  describe('XSS prevention and Pug view rendering', function() {
    it('escapes script breakout sequences in safeJson', function() {
      const malicious = '</script><script>alert(1)</script>&\u2028\u2029';
      const serialized = security.safeJson({ hash: malicious });
      expect(serialized).not.toContain('</script>');
      expect(serialized).not.toContain('<script>');
      expect(JSON.parse(serialized).hash).toEqual(malicious);
    });

    it('sanitizes P2P peer subver strings', function() {
      expect(security.sanitizePeerString('/BlackMore:28.0/<script>alert(1)</script>\r\n')).toEqual('BlackMore:28.0/scriptalert(1)/script');
      expect(security.sanitizePeerString(null)).toEqual('');
    });

    it('renders claim_address.pug without unescaped script injection for malicious hash/claim_name', function() {
      const renderFn = pug.compileFile(path.join(__dirname, '../views/claim_address.pug'));
      const html = renderFn({
        settings: settings,
        safeJson: security.safeJson,
        active: 'claim-address',
        hash: "';alert(1)//</script><script>alert(2)</script>",
        claim_name: "</script><img src=x onerror=alert(3)>",
        showSync: false,
        customHash: '',
        styleHash: '',
        themeHash: '',
        page_title_prefix: 'Claim'
      });

      expect(html).not.toContain('<script>alert(2)</script>');
      expect(html).not.toContain('<img src=x onerror=alert(3)>');
      expect(html).toContain('id="claimPageConfig"');
    });

    it('compiles network.pug, index.pug, and masternodes.pug cleanly', function() {
      expect(() => pug.compileFile(path.join(__dirname, '../views/network.pug'))).not.toThrow();
      expect(() => pug.compileFile(path.join(__dirname, '../views/index.pug'))).not.toThrow();
      expect(() => pug.compileFile(path.join(__dirname, '../views/masternodes.pug'))).not.toThrow();
    });
  });

  describe('settings eval() removal and prototype pollution immunity', function() {
    it('contains no eval() calls in lib/settings.js or app.js', function() {
      const settingsSrc = fs.readFileSync(path.join(__dirname, '../lib/settings.js'), 'utf8');
      const appSrc = fs.readFileSync(path.join(__dirname, '../app.js'), 'utf8');
      expect(/\beval\s*\(/.test(settingsSrc)).toBeFalse();
      expect(/\beval\s*\(/.test(appSrc)).toBeFalse();
    });

    it('blocks __proto__ and constructor.prototype pollution in merge_settings', function() {
      const target = { coin: { name: 'Blackcoin' } };
      const malicious = JSON.parse('{"__proto__":{"polluted":"yes"},"constructor":{"prototype":{"polluted2":"yes"}},"coin":{"name":"Blackcoin2"}}');

      settings._merge_settings(malicious, [], malicious['__proto__'], '__proto__', target);
      settings._merge_settings(malicious, [], malicious['constructor'], 'constructor', target);
      settings._merge_settings(malicious, [], malicious.coin, 'coin', target);

      expect(({}).polluted).toBeUndefined();
      expect(({}).polluted2).toBeUndefined();
      expect(target.coin.name).toEqual('Blackcoin2');
    });

    it('loads a real settings file (copy of settings.json.template) without crashing', function() {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eiquidus-settings-test-'));
      const tmpSettings = path.join(tmpDir, 'settings.json');
      const templateContent = fs.readFileSync(path.join(__dirname, '../settings.json.template'), 'utf8');
      fs.writeFileSync(tmpSettings, templateContent);

      try {
        expect(() => settings.loadSettings(tmpSettings)).not.toThrow();
        expect(settings.api_page.public_apis.rpc.getblock.max_verbose).toEqual(1);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('atomic lock files and stale-lock edge cases', function() {
    let tmpDir;

    beforeEach(function() {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eiquidus-lock-test-'));
    });

    afterEach(function() {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('creates lock atomically with single PID and blocks concurrent acquisition while alive', function() {
      const created = explorer.create_lock('index', { lockDir: tmpDir, pid: 12345, killFn: () => true });
      expect(created).toBeTrue();

      const content = fs.readFileSync(path.join(tmpDir, 'index.pid'), 'utf8');
      expect(content).toEqual('12345\n');

      const second = explorer.create_lock('index', { lockDir: tmpDir, pid: 67890, killFn: () => true });
      expect(second).toBeFalse();
      expect(fs.readFileSync(path.join(tmpDir, 'index.pid'), 'utf8')).toEqual('12345\n');

      expect(explorer.remove_lock('index', { lockDir: tmpDir })).toBeTrue();
      expect(fs.existsSync(path.join(tmpDir, 'index.pid'))).toBeFalse();
    });

    it('treats EPERM from process.kill as alive (not stale)', function() {
      fs.writeFileSync(path.join(tmpDir, 'index.pid'), '4242\n');
      const epermKill = () => {
        const err = new Error('operation not permitted');
        err.code = 'EPERM';
        throw err;
      };

      expect(explorer.is_locked(['index'], true, { lockDir: tmpDir, killFn: epermKill })).toBeTrue();
      expect(fs.existsSync(path.join(tmpDir, 'index.pid'))).toBeTrue();
    });

    it('reclaims dead ESRCH lock and allows atomic takeover without PID concatenation', function() {
      fs.writeFileSync(path.join(tmpDir, 'index.pid'), '99999\n');
      const esrchKill = () => {
        const err = new Error('no such process');
        err.code = 'ESRCH';
        throw err;
      };

      expect(explorer.create_lock('index', { lockDir: tmpDir, pid: 55555, killFn: esrchKill })).toBeTrue();
      expect(fs.readFileSync(path.join(tmpDir, 'index.pid'), 'utf8')).toEqual('55555\n');
    });

    it('respects grace window on fresh empty lock file and reclaims old corrupted lock file', function() {
      const pidFile = path.join(tmpDir, 'index.pid');
      fs.writeFileSync(pidFile, '');
      const stat = fs.statSync(pidFile);

      // Fresh empty file (< 2s) treated as creating/locked
      expect(explorer.is_locked(['index'], true, { lockDir: tmpDir, nowFn: () => stat.mtimeMs + 100 })).toBeTrue();

      // Old empty/corrupted file (> 2s) treated as stale and reclaimed
      fs.writeFileSync(pidFile, 'not-a-pid');
      const stat2 = fs.statSync(pidFile);
      expect(explorer.is_locked(['index'], true, { lockDir: tmpDir, nowFn: () => stat2.mtimeMs + 5000 })).toBeFalse();
      expect(fs.existsSync(pidFile)).toBeFalse();
    });

    it('fails closed in is_locked and create_lock when another process holds the reclaim guard', function() {
      const pidFile = path.join(tmpDir, 'index.pid');
      const guardFile = path.join(tmpDir, '.reclaim.index.pid');
      fs.writeFileSync(pidFile, '99999\n');
      fs.writeFileSync(guardFile, '11111\n');
      const esrchKill = () => {
        const err = new Error('no such process');
        err.code = 'ESRCH';
        throw err;
      };
      const now = Date.now();

      // Reclaim guard is held by another contender -> must fail closed (locked=true, create=false)
      expect(explorer.is_locked(['index'], true, { lockDir: tmpDir, killFn: esrchKill, nowFn: () => now })).toBeTrue();
      expect(explorer.create_lock('index', { lockDir: tmpDir, pid: 77777, killFn: esrchKill, nowFn: () => now })).toBeFalse();
      expect(fs.readFileSync(pidFile, 'utf8')).toEqual('99999\n');
    });
  });

  describe('app.js hardened endpoints (claim, plugin-request, restartexplorer, ext)', function() {
    const app = require('../app');
    let origClaimEnabled;
    let origPluginSecret;
    let origRestartToken;
    let origOrphansEnabled;

    beforeEach(function() {
      origClaimEnabled = settings.claim_address_page.enabled;
      origPluginSecret = settings.plugins.plugin_secret_code;
      origRestartToken = settings.webserver.restart_token;
      origOrphansEnabled = settings.orphans_page.enabled;
    });

    afterEach(function() {
      settings.claim_address_page.enabled = origClaimEnabled;
      settings.plugins.plugin_secret_code = origPluginSecret;
      settings.webserver.restart_token = origRestartToken;
      settings.orphans_page.enabled = origOrphansEnabled;
    });

    it('rejects POST /claim when claim_address_page.enabled is false', async function() {
      settings.claim_address_page.enabled = false;
      const res = await invokeMiddleware(app, {
        method: 'POST',
        url: '/claim',
        headers: { 'content-type': 'application/json' },
        body: { address: 'B62qre3erTHsQckNu8F7B5p2A1G9vK8z11', signature: 'sig', message: 'Alice' }
      });
      expect(res.status).toEqual(403);
      expect(res.body.error).toBeTrue();
    });

    it('rejects POST /claim with invalid address or oversized message (HTTP 400)', async function() {
      settings.claim_address_page.enabled = true;
      let res = await invokeMiddleware(app, {
        method: 'POST',
        url: '/claim',
        headers: { 'content-type': 'application/json' },
        body: { address: '.*', signature: 'sig', message: 'Alice' }
      });
      expect(res.status).toEqual(400);

      res = await invokeMiddleware(app, {
        method: 'POST',
        url: '/claim',
        headers: { 'content-type': 'application/json' },
        body: { address: 'B62qre3erTHsQckNu8F7B5p2A1G9vK8z11', signature: 'sig', message: 'x'.repeat(51) }
      });
      expect(res.status).toEqual(400);
    });

    it('fails closed on POST /plugin-request when secret is empty or incorrect without creating a lock', async function() {
      settings.plugins.plugin_secret_code = '';
      let res = await invokeMiddleware(app, {
        method: 'POST',
        url: '/plugin-request',
        headers: { 'content-type': 'application/json' },
        body: { data: JSON.stringify({ plugin_data: { secret_code: '' } }) }
      });
      expect(res.status).toEqual(403);

      settings.plugins.plugin_secret_code = 'super-secret-value';
      res = await invokeMiddleware(app, {
        method: 'POST',
        url: '/plugin-request',
        headers: { 'content-type': 'application/json' },
        body: { data: JSON.stringify({ plugin_data: { secret_code: 'wrong' } }) }
      });
      expect(res.status).toEqual(403);
      expect(explorer.is_locked(['plugin'], true)).toBeFalse();
    });

    it('blocks /system/restartexplorer without valid token even from 127.0.0.1', async function() {
      settings.webserver.restart_token = '';
      let res = await invokeMiddleware(app, {
        url: '/system/restartexplorer',
        remoteAddress: '127.0.0.1'
      });
      expect(res.status).toEqual(404);

      settings.webserver.restart_token = 'secret-restart-token';
      res = await invokeMiddleware(app, {
        url: '/system/restartexplorer',
        remoteAddress: '127.0.0.1',
        headers: { 'x-restart-token': 'wrong-token' }
      });
      expect(res.status).toEqual(404);

      // Valid token from non-loopback is also blocked
      res = await invokeMiddleware(app, {
        url: '/system/restartexplorer',
        remoteAddress: '203.0.113.99',
        headers: { 'x-restart-token': 'secret-restart-token' }
      });
      expect(res.status).toEqual(404);
    });

    it('blocks /ext/getorphanlist when orphans_page is disabled even with spoofed AJAX headers', async function() {
      settings.orphans_page.enabled = false;
      const res = await invokeMiddleware(app, {
        url: '/ext/getorphanlist/0/10',
        headers: {
          'x-requested-with': 'XMLHttpRequest',
          'referer': 'https://example.com/orphans',
          'accept': 'text/javascript, application/json'
        }
      });
      expect(res.status).toEqual(403);
    });

    it('enforces feature-page and API gating on /ext/* routes without HTML-embedded bearer tokens', async function() {
      const origApiEnabled = settings.api_page.enabled;
      const origLastTxs = settings.api_page.public_apis.ext.getlasttxs.enabled;
      const origAddrTxs = settings.api_page.public_apis.ext.getaddresstxs.enabled;
      const origSummary = settings.api_page.public_apis.ext.getsummary.enabled;
      const origPeers = settings.api_page.public_apis.ext.getnetworkpeers.enabled;
      const origNetworkPage = settings.network_page.enabled;
      const origMovementPage = settings.movement_page.enabled;
      const origMasternodesPage = settings.masternodes_page.enabled;
      const origMasternodesApi = settings.api_page.public_apis.ext.getmasternodelist.enabled;

      try {
        settings.api_page.enabled = false;
        settings.api_page.public_apis.ext.getlasttxs.enabled = false;
        settings.api_page.public_apis.ext.getaddresstxs.enabled = false;
        settings.api_page.public_apis.ext.getsummary.enabled = false;
        settings.api_page.public_apis.ext.getnetworkpeers.enabled = false;
        settings.api_page.public_apis.ext.getmasternodelist.enabled = false;
        settings.network_page.enabled = false;
        settings.movement_page.enabled = false;
        settings.masternodes_page.enabled = false;

        const spoofHeaders = {
          'x-requested-with': 'XMLHttpRequest',
          'referer': 'https://example.com/',
          'accept': 'text/javascript, application/json',
          'x-ui-token': 'forged.token.value'
        };

        // Public API endpoints return 403 when disabled
        expect((await invokeMiddleware(app, { url: '/ext/getlasttxs/0/0/10', headers: spoofHeaders })).status).toEqual(403);
        expect((await invokeMiddleware(app, { url: '/ext/getaddresstxs/B62qre3erTHsQckNu8F7B5p2A1G9vK8z11/0/10', headers: spoofHeaders })).status).toEqual(403);
        expect((await invokeMiddleware(app, { url: '/ext/getsummary', headers: spoofHeaders })).status).toEqual(403);
        expect((await invokeMiddleware(app, { url: '/ext/getnetworkpeers', headers: spoofHeaders })).status).toEqual(403);
        expect((await invokeMiddleware(app, { url: '/ext/getmasternodelist', headers: spoofHeaders })).status).toEqual(403);

        // Disabled page UI endpoints also return 403
        expect((await invokeMiddleware(app, { url: '/ext/getlasttxs/999999/0/10/internal', headers: spoofHeaders })).status).toEqual(403);
        expect((await invokeMiddleware(app, { url: '/ext/getnetworkpeers/internal', headers: spoofHeaders })).status).toEqual(403);
        expect((await invokeMiddleware(app, { url: '/ext/getlastupdated/movement', headers: spoofHeaders })).status).toEqual(403);

        // No fake UI bearer token helpers remain exported
        expect(security.createUiToken).toBeUndefined();
        expect(security.verifyUiToken).toBeUndefined();
      } finally {
        settings.api_page.enabled = origApiEnabled;
        settings.api_page.public_apis.ext.getlasttxs.enabled = origLastTxs;
        settings.api_page.public_apis.ext.getaddresstxs.enabled = origAddrTxs;
        settings.api_page.public_apis.ext.getsummary.enabled = origSummary;
        settings.api_page.public_apis.ext.getnetworkpeers.enabled = origPeers;
        settings.api_page.public_apis.ext.getmasternodelist.enabled = origMasternodesApi;
        settings.network_page.enabled = origNetworkPage;
        settings.movement_page.enabled = origMovementPage;
        settings.masternodes_page.enabled = origMasternodesPage;
      }
    });

    it('creates and removes restricted-permission MongoDB tools password config files', function() {
      const cfg = explorer.create_mongo_tools_config('p@ss:"w0rd"#\\test');
      expect(cfg).not.toBeNull();
      expect(fs.existsSync(cfg.configFile)).toBeTrue();

      const content = fs.readFileSync(cfg.configFile, 'utf8');
      expect(content).toEqual('password: "p@ss:\\"w0rd\\"#\\\\test"\n');

      if (process.platform !== 'win32') {
        expect(fs.statSync(cfg.tempDir).mode & 0o777).toEqual(0o700);
        expect(fs.statSync(cfg.configFile).mode & 0o777).toEqual(0o600);
      }

      explorer.remove_mongo_tools_config(cfg);
      expect(fs.existsSync(cfg.configFile)).toBeFalse();
      expect(fs.existsSync(cfg.tempDir)).toBeFalse();

      expect(explorer.create_mongo_tools_config('')).toBeNull();
      expect(explorer.create_mongo_tools_config(null)).toBeNull();
    });

    it('checks create_lock() return value in sync/backup/restore/delete scripts and avoids --password in argv', function() {
      const root = path.join(__dirname, '..');
      for (const rel of ['scripts/sync.js', 'scripts/create_backup.js', 'scripts/restore_backup.js', 'scripts/delete_database.js']) {
        const src = fs.readFileSync(path.join(root, rel), 'utf8');
        expect(src).toMatch(/if\s*\(\s*!lib\.create_lock\(/);
        expect(src).not.toContain('--password=');
      }

      const prestartSrc = fs.readFileSync(path.join(root, 'scripts/prestart.js'), 'utf8');
      expect(prestartSrc).toContain('resolveNodeCliCommand');
      expect(prestartSrc).toMatch(/function runNodeCliSync[\s\S]*resolveNodeCliCommand[\s\S]*return execFileSync\(/);
    });

    it('does not embed ui-token meta tags or X-UI-Token headers in layout.pug and handles /ext/getsummary/internal with query strings', async function() {
      const root = path.join(__dirname, '..');
      const layoutSrc = fs.readFileSync(path.join(root, 'views/layout.pug'), 'utf8');
      expect(layoutSrc).not.toContain('ui-token');
      expect(layoutSrc).not.toContain('X-UI-Token');
      expect(layoutSrc).toContain('/ext/getsummary/internal');
      expect(layoutSrc).toContain('renderSplitDecimal');

      const origGetSummary = settings.api_page.public_apis.ext.getsummary.enabled;
      const origApiEnabled = settings.api_page.enabled;
      const origConn = explorer.get_connectioncount;
      const origBlocks = explorer.get_blockcount;
      try {
        settings.api_page.enabled = false;
        settings.api_page.public_apis.ext.getsummary.enabled = false;
        explorer.get_connectioncount = (cb) => cb(5);
        explorer.get_blockcount = (cb) => cb(12345);

        const res = await invokeMiddleware(app, {
          url: '/ext/getsummary/internal?_=1700000000',
          headers: { 'footer-only': 'true' }
        });
        expect(res.status).toEqual(200);
        expect(res.body.connections).toEqual(5);
        expect(res.body.blockcount).toEqual(12345);
      } finally {
        settings.api_page.enabled = origApiEnabled;
        settings.api_page.public_apis.ext.getsummary.enabled = origGetSummary;
        explorer.get_connectioncount = origConn;
        explorer.get_blockcount = origBlocks;
      }
    });

    it('fails closed on TLS redirect when allowed_hosts is empty and redirects only canonical allowed hosts', function() {
      const origAllowed = settings.webserver.tls.allowed_hosts;
      const origTlsPort = settings.webserver.tls.port;

      function runRedirect(hostHeader, urlPath) {
        let status = 200;
        let location = null;
        let body = '';
        const req = { secure: false, headers: hostHeader != null ? { host: hostHeader } : {}, url: urlPath };
        const res = {
          status: (code) => { status = code; return res; },
          end: (txt) => { body = txt; },
          redirect: (code, loc) => { status = code; location = loc; }
        };
        app._handleTlsRedirect(req, res, () => {});
        return { status, location, body };
      }

      try {
        settings.webserver.tls.allowed_hosts = [];
        settings.webserver.tls.port = 443;
        let out = runRedirect('evil.example', '/block/1');
        expect(out.status).toEqual(400);
        expect(out.location).toBeNull();

        settings.webserver.tls.allowed_hosts = ['explorer.example.com'];
        out = runRedirect('evil.example', '/block/1');
        expect(out.status).toEqual(400);
        expect(out.location).toBeNull();

        out = runRedirect('EXPLORER.EXAMPLE.COM:3001', '/block/1');
        expect(out.status).toEqual(301);
        expect(out.location).toEqual('https://explorer.example.com/block/1');
      } finally {
        settings.webserver.tls.allowed_hosts = origAllowed;
        settings.webserver.tls.port = origTlsPort;
      }
    });

    it('normalizes uppercase Bech32 address in db.get_claim_name', function(done) {
      const db = require('../lib/database');
      const ClaimAddress = require('../models/claimaddress');
      const origFindOne = ClaimAddress.findOne;
      let capturedFilter = null;

      ClaimAddress.findOne = function(filter) {
        capturedFilter = filter;
        return {
          lean: () => Promise.resolve({ a_id: filter.a_id, claim_name: 'Alice' })
        };
      };

      const upper = 'BLK1QXY2KGDYGJRSQTZQ2N0YRF2493P83KKFJHX0WLH';
      db.get_claim_name(upper, function(claimName) {
        ClaimAddress.findOne = origFindOne;
        expect(capturedFilter).toEqual({ a_id: upper.toLowerCase() });
        expect(claimName).toEqual('Alice');
        done();
      });
    });

    it('matches uppercase Bech32 addresses in db.get_extracted_by_claim_names', function(done) {
      const db = require('../lib/database');
      const origEnabled = settings.claim_address_page.enabled;
      const origGetClaimNames = db.get_claim_names;
      const upper = 'BLK1QXY2KGDYGJRSQTZQ2N0YRF2493P83KKFJHX0WLH';
      let capturedList = null;

      settings.claim_address_page.enabled = true;
      db.get_claim_names = function(list, cb) {
        capturedList = list;
        return cb([{ a_id: upper.toLowerCase(), claim_name: 'Bob' }]);
      };

      db.get_extracted_by_claim_names([upper, 'B62qre3erTHsQckNu8F7B5p2A1G9vK8z11'], function(result) {
        settings.claim_address_page.enabled = origEnabled;
        db.get_claim_names = origGetClaimNames;
        expect(capturedList).toEqual([upper.toLowerCase(), 'B62qre3erTHsQckNu8F7B5p2A1G9vK8z11']);
        expect(result).toEqual([
          { a_id: upper, claimname: 'Bob' },
          { a_id: 'B62qre3erTHsQckNu8F7B5p2A1G9vK8z11', claimname: '' }
        ]);
        done();
      });
    });

    it('validates reCAPTCHA v3 success, action, and optional hostname before accepting score', function(done) {
      const postmanRequest = require('postman-request');
      const origPost = postmanRequest.post;
      const origR3 = Object.assign({}, settings.captcha.google_recaptcha3);
      let nextBody = null;

      postmanRequest.post = function(opts, cb) {
        cb(null, { statusCode: 200 }, nextBody);
      };

      settings.captcha.google_recaptcha3.enabled = true;
      settings.captcha.google_recaptcha3.secret_key = 'test-secret';
      settings.captcha.google_recaptcha3.pass_score = 0.5;
      settings.captcha.google_recaptcha3.expected_hostname = 'explorer.example.com';

      function check(body, expectedError) {
        return new Promise((resolve) => {
          nextBody = body;
          app._validateCaptcha(true, { google_recaptcha3: 'tok' }, (hasErr) => {
            expect(hasErr).toEqual(expectedError);
            resolve();
          });
        });
      }

      Promise.resolve()
        .then(() => check({ success: false, action: 'submit', hostname: 'explorer.example.com', score: 0.9 }, true))
        .then(() => check({ success: true, action: 'login', hostname: 'explorer.example.com', score: 0.9 }, true))
        .then(() => check({ success: true, action: 'submit', hostname: 'evil.example.com', score: 0.9 }, true))
        .then(() => check({ success: true, action: 'submit', hostname: 'explorer.example.com', score: 0.2 }, true))
        .then(() => check({ success: true, action: 'submit', hostname: 'explorer.example.com', score: 0.8 }, false))
        .finally(() => {
          postmanRequest.post = origPost;
          settings.captcha.google_recaptcha3 = origR3;
          done();
        });
    });

    it('cleans up MongoDB tools temp config on abnormal process exit and guards Windows cmd fallback', function() {
      const { execFileSync } = require('child_process');
      const script = [
        "const exp = require('./lib/explorer');",
        "const cfg = exp.create_mongo_tools_config('exit-secret');",
        "console.log(cfg.tempDir);",
        "process.exit(1);"
      ].join(' ');
      let createdDir = '';
      try {
        execFileSync(process.execPath, ['-e', script], { cwd: path.join(__dirname, '..'), encoding: 'utf8' });
      } catch (err) {
        createdDir = String(err.stdout || '').trim().split('\n').pop();
      }
      expect(createdDir.length).toBeGreaterThan(0);
      expect(fs.existsSync(createdDir)).toBeFalse();

      const root = path.join(__dirname, '..');
      for (const rel of ['scripts/create_backup.js', 'scripts/restore_backup.js']) {
        const src = fs.readFileSync(path.join(root, rel), 'utf8');
        expect(src).toContain("process.once('SIGINT'");
        expect(src).toContain("process.once('SIGTERM'");
      }

      const prestartSrc = fs.readFileSync(path.join(root, 'scripts/prestart.js'), 'utf8');
      expect(prestartSrc).toContain('quoteWindowsCmdArg');
      expect(prestartSrc).toContain('windowsVerbatimArguments: true');
      expect(prestartSrc).toContain('shell: false');
      const prestartCode = prestartSrc.replace(/\/\/.*$/gm, '');
      expect(prestartCode).not.toMatch(/shell\s*:\s*true/);
    });
  });
});
