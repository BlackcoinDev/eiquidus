const fs = require('fs');
const path = require('path');
const pug = require('pug');
const Decimal = require('decimal.js');

const ROOT = path.resolve(__dirname, '..');
// Ensure postman-request is loaded before accessing require.cache so this spec works standalone
require('postman-request');
const requestCachePath = require.resolve('postman-request');
const rateLimitLib = require('../lib/ratelimit');

function withMockRequest(mockFn, fn) {
  const originalExport = require.cache[requestCachePath].exports;
  const originalSchedule = rateLimitLib.RateLimit.prototype.schedule;
  require.cache[requestCachePath].exports = mockFn;
  rateLimitLib.RateLimit.prototype.schedule = function(cb) {
    return cb();
  };
  const restore = () => {
    require.cache[requestCachePath].exports = originalExport;
    rateLimitLib.RateLimit.prototype.schedule = originalSchedule;
  };
  return Promise.resolve()
    .then(() => fn(restore))
    .finally(restore);
}

function loadFresh(relPath) {
  const full = require.resolve(path.join(ROOT, relPath));
  delete require.cache[full];
  return require(full);
}

describe('Phase 4: Operational Scripts, Markets & Frontend', function() {
  describe('http_helper', function() {
    it('safeTimestampSec handles seconds, millis, numeric strings, ISO strings, and invalid values', function() {
      const { safeTimestampSec } = require('../lib/markets/http_helper');
      expect(safeTimestampSec(1700000000)).toBe(1700000000);
      expect(safeTimestampSec(1700000000123, true)).toBe(1700000000);
      expect(safeTimestampSec('1700000000')).toBe(1700000000);
      expect(safeTimestampSec('1700000000999', true)).toBe(1700000000);
      expect(safeTimestampSec('2023-11-14T22:13:20Z')).toBe(1700000000);
      expect(safeTimestampSec(null)).toBe(0);
      expect(safeTimestampSec('')).toBe(0);
      expect(safeTimestampSec('not-a-date')).toBe(0);
      expect(safeTimestampSec(-5)).toBe(0);
      expect(safeTimestampSec(NaN)).toBe(0);
    });

    it('requestJson enforces timeout, rejects non-200 HTTP, and rejects non-object bodies', function(done) {
      let capturedOpts = null;
      const responses = [
        { err: null, res: { statusCode: 502 }, body: { ok: false } },
        { err: null, res: { statusCode: 200 }, body: '<html>error</html>' },
        { err: new Error('ETIMEDOUT'), res: null, body: null },
        { err: null, res: { statusCode: 200 }, body: { last: '1.23' } }
      ];
      let idx = 0;
      const mockReq = function(opts, cb) {
        capturedOpts = opts;
        const r = responses[idx++];
        cb(r.err, r.res, r.body);
      };

      withMockRequest(mockReq, () => {
        const helper = loadFresh('lib/markets/http_helper.js');
        expect(helper.MARKET_TIMEOUT_MS).toBeGreaterThan(0);

        helper.requestJson('https://example.test/1', 'api failed', (err1) => {
          expect(capturedOpts.timeout).toBe(helper.MARKET_TIMEOUT_MS);
          expect(String(err1)).toContain('HTTP 502');

          helper.requestJson('https://example.test/2', 'api failed', (err2) => {
            expect(err2).toBe('api failed');

            helper.requestJson('https://example.test/3', 'api failed', (err3) => {
              expect(err3.message).toBe('ETIMEDOUT');

              helper.requestJson('https://example.test/4', 'api failed', (err4, body4) => {
                expect(err4).toBeNull();
                expect(body4).toEqual({ last: '1.23' });
                done();
              });
            });
          });
        });
      });
    });
  });

  describe('Market adapters', function() {
    it('Poloniex populates stats.last from close and converts ms timestamps safely', function(done) {
      const mockReq = function(opts, cb) {
        const uri = opts.uri;
        if (uri.includes('/orderBook'))
          return cb(null, { statusCode: 200 }, { bids: ['0.001', '10'], asks: ['0.002', '5'] });
        if (uri.includes('/trades'))
          return cb(null, { statusCode: 200 }, [{ takerSide: 'BUY', price: '0.0015', quantity: '2', ts: '1700000000999' }]);
        if (uri.includes('/ticker24h'))
          return cb(null, { statusCode: 200 }, { high: '0.002', low: '0.001', quantity: '100', amount: '0.15', bid: '0.001', ask: '0.002', close: '0.0016', dailyChange: '0.05' });
        if (uri.includes('/candles'))
          return cb(null, { statusCode: 200 }, []);
        return cb(new Error('unexpected url: ' + uri));
      };

      withMockRequest(mockReq, () => {
        loadFresh('lib/markets/http_helper.js');
        const poloniex = loadFresh('lib/markets/poloniex.js');
        poloniex.get_data({ coin: 'blk', exchange: 'btc', api_error_msg: 'err' }, (err, data) => {
          expect(err).toBeNull();
          expect(data.stats.last).toBeCloseTo(0.0016, 8);
          expect(data.trades[0].timestamp).toBe(1700000000);
          done();
        });
      });
    });

    it('FreiExchange returns an error instead of zero-overwriting summary on HTTP error', function(done) {
      const mockReq = function(opts, cb) {
        if (opts.uri.includes('/orderbook/'))
          return cb(null, { statusCode: 200 }, { BUY: [{ price: '0.001', amount: '10' }], SELL: [] });
        return cb(null, { statusCode: 503 }, '<html>maintenance</html>');
      };

      withMockRequest(mockReq, () => {
        loadFresh('lib/markets/http_helper.js');
        const frei = loadFresh('lib/markets/freiexchange.js');
        frei.get_data({ coin: 'BLK', exchange: 'BTC', api_error_msg: 'frei error' }, (err, data) => {
          expect(err).toBeTruthy();
          expect(String(err)).toContain('HTTP 503');
          expect(data).toBeNull();
          done();
        });
      });
    });

    it('NonKYC maps volumeSecondaryNumber for non-USD quotes, volumeUsdNumber for USD quotes, and converts ms trade_timestamp', function(done) {
      const makeMock = () => function(opts, cb) {
        const uri = opts.uri;
        if (uri.includes('/getorderbookbysymbol/'))
          return cb(null, { statusCode: 200 }, { bids: [], asks: [] });
        if (uri.includes('/historical_trades'))
          return cb(null, { statusCode: 200 }, [{ type: 'BUY', price: '0.05', base_volume: '10', trade_timestamp: 1798305005476 }]);
        if (uri.includes('/getbysymbol/'))
          return cb(null, { statusCode: 200 }, {
            highPriceNumber: 0.06,
            lowPriceNumber: 0.04,
            volumeNumber: 1000,
            volumeUsdNumber: 76009.21,
            volumeSecondaryNumber: 1.5468,
            bestBidNumber: 0.049,
            bestAskNumber: 0.051,
            lastPriceNumber: 0.05,
            yesterdayPriceNumber: 0.048,
            changePercentNumber: 4.1
          });
        if (uri.includes('/candles/'))
          return cb(null, { statusCode: 200 }, { bars: [] });
        return cb(new Error('unexpected url: ' + uri));
      };

      withMockRequest(makeMock(), () => {
        loadFresh('lib/markets/http_helper.js');
        const nonkyc = loadFresh('lib/markets/nonkyc.js');
        nonkyc.get_data({ coin: 'BLK', exchange: 'BTC', api_error_msg: 'err' }, (errBtc, dataBtc) => {
          expect(errBtc).toBeNull();
          expect(dataBtc.stats.volume_btc).toBeCloseTo(1.5468, 8);
          expect(dataBtc.trades[0].timestamp).toBe(1798305005);

          nonkyc.get_data({ coin: 'BLK', exchange: 'USDT', api_error_msg: 'err' }, (errUsd, dataUsd) => {
            expect(errUsd).toBeNull();
            expect(dataUsd.stats.volume_btc).toBeCloseTo(76009.21, 8);
            expect(dataUsd.trades[0].timestamp).toBe(1798305005);
            done();
          });
        });
      });
    });

    it('QuTrade handles an empty trades list without error', function(done) {
      const mockReq = function(opts, cb) {
        const uri = opts.uri;
        if (uri.includes('market_depth'))
          return cb(null, { statusCode: 200 }, { result: 'success', list: { blk_btc: { bids: [], asks: [] } } });
        if (uri.includes('market_trades'))
          return cb(null, { statusCode: 200 }, { result: 'success', list: [] });
        if (uri.includes('market_data'))
          return cb(null, { statusCode: 200 }, {
            result: 'success',
            list: { blk_btc: { high: '1', low: '1', asset_1_volume: '0', asset_2_volume: '0', bid: '1', ask: '1', price: '1', trend: '0' } }
          });
        return cb(new Error('unexpected url: ' + uri));
      };

      withMockRequest(mockReq, () => {
        loadFresh('lib/markets/http_helper.js');
        const qutrade = loadFresh('lib/markets/qutrade.js');
        qutrade.get_data({ coin: 'BLK', exchange: 'BTC', api_error_msg: 'err' }, (err, data) => {
          expect(err).toBeNull();
          expect(data.trades).toEqual([]);
          done();
        });
      });
    });

    it('all 8 market adapters reference http_helper and avoid raw request timeouts missing', function() {
      const files = ['dexomy.js', 'dextrade.js', 'freiexchange.js', 'nestex.js', 'nonkyc.js', 'poloniex.js', 'qutrade.js', 'yobit.js'];
      for (const f of files) {
        const src = fs.readFileSync(path.join(ROOT, 'lib/markets', f), 'utf8');
        expect(src).toContain('./http_helper');
        expect(src).not.toContain("require('postman-request')");
      }
    });
  });

  describe('CoinGecko adapter', function() {
    it('guards divide-by-zero and uses separate priceCounter/usdCounter', function(done) {
      const mockReq = function(opts, cb) {
        expect(opts.timeout).toBe(10000);
        return cb(null, { statusCode: 200 }, {
          bitcoin: { usd: 100000, btc: 1 },
          litecoin: { usd: 0 }
        });
      };

      withMockRequest(mockReq, () => {
        const cg = loadFresh('lib/apis/coingecko.js');
        const markets = [
          { coingecko_id: 'bitcoin', currency: 'BTC', last_price: '0.000001' },
          { coingecko_id: 'litecoin', currency: 'LTC', last_price: '0.001' }
        ];
        cg.get_avg_market_prices('bitcoin,litecoin', 'BTC', markets, '', (err, lastPrice, lastUsd) => {
          expect(err).toBeNull();
          expect(lastPrice.eq(new Decimal('0.000001'))).toBeTrue();
          expect(lastUsd.eq(new Decimal('0.1'))).toBeTrue();
          done();
        });
      });
    });

    it('returns error on non-200 HTTP response', function(done) {
      const mockReq = function(opts, cb) {
        return cb(null, { statusCode: 429 }, { status: { error_message: 'rate limited' } });
      };
      withMockRequest(mockReq, () => {
        const cg = loadFresh('lib/apis/coingecko.js');
        cg.get_market_prices('blackcoin', 'btc', '', (err, lastPrice, lastUsd) => {
          expect(String(err)).toContain('HTTP 429');
          expect(lastPrice.eq(0)).toBeTrue();
          expect(lastUsd.eq(0)).toBeTrue();
          done();
        });
      });
    });
  });

  describe('Operational scripts static & logic checks', function() {
    it('no maintenance script, database.js, or bin/cluster uses exit code 999', function() {
      const files = ['scripts/create_backup.js', 'scripts/restore_backup.js', 'scripts/delete_database.js', 'scripts/benchmark.js', 'lib/database.js', 'bin/cluster'];
      for (const f of files) {
        const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
        expect(src).not.toMatch(/exit\s*\(\s*(?:[^,)]*,\s*)?999\s*\)/);
        expect(src).not.toMatch(/code\s*===\s*999/);
      }
    });

    it('stop_explorer helpers validate ports and parse POSIX/Windows PIDs accurately', function() {
      const stopExplorer = require('../scripts/stop_explorer');
      expect(stopExplorer.validate_port(3001)).toBeTrue();
      expect(stopExplorer.validate_port(0)).toBeFalse();
      expect(stopExplorer.validate_port(65536)).toBeFalse();
      expect(stopExplorer.validate_port('3001')).toBeFalse();
      expect(stopExplorer.validate_port(null)).toBeFalse();

      expect(stopExplorer.parseListenerPids('1234\n5678\n1234\nnot-a-pid\n0\n', 'linux')).toEqual([1234, 5678]);
      const netstatOut = '  TCP    0.0.0.0:3001           0.0.0.0:0              LISTENING       4321\r\n  TCP    [::]:3001              [::]:0                 LISTENING       4321\r\n  TCP    0.0.0.0:3001           0.0.0.0:0              LISTENING       8765\r\n';
      expect(stopExplorer.parseListenerPids(netstatOut, 'win32')).toEqual([4321, 8765]);
    });

    it('prestart helpers compare Node versions numerically and quote Windows args safely', function() {
      const prestart = require('../scripts/prestart');
      expect(prestart.parseNodeVersion('v26.13.1')).toEqual({ major: 26, minor: 13, revision: 1 });
      expect(prestart.isNodeVersionSupported('v20.19.0')).toBeTrue();
      expect(prestart.isNodeVersionSupported('v20.18.9')).toBeFalse();
      expect(prestart.isNodeVersionSupported('v20.9.0')).toBeFalse();
      expect(prestart.isNodeVersionSupported('v26.0.0')).toBeTrue();
      expect(prestart.isNodeVersionSupported('v9.99.0')).toBeFalse();
      expect(prestart.quoteWindowsCmdArg('C:\\my app\\100%')).toBe('"C:\\my app\\100"^%""');
      expect(() => prestart.quoteWindowsCmdArg('bad\narg')).toThrow();

      const winCall = prestart.resolveNpmCommand(['install', '-g', 'pm2@latest'], { cwd: '.' }, 'win32');
      expect(winCall.cmd).toBe(process.env.ComSpec || 'cmd.exe');
      expect(winCall.cmdArgs.slice(0, 3)).toEqual(['/d', '/s', '/c']);
      expect(winCall.cmdArgs[3]).toBe('""npm.cmd" "install" "-g" "pm2@latest""');
      expect(winCall.cmdOptions.shell).toBeFalse();
      expect(winCall.cmdOptions.windowsVerbatimArguments).toBeTrue();

      const linuxCall = prestart.resolveNpmCommand(['outdated'], { cwd: '.' }, 'linux');
      expect(linuxCall.cmd).toBe('npm');
      expect(linuxCall.cmdArgs).toEqual(['outdated']);
      expect(linuxCall.cmdOptions).toEqual({ cwd: '.' });
    });

    it('sync.js checks stopSync before destructive cleanup and timestamp updates', function() {
      const src = fs.readFileSync(path.join(ROOT, 'scripts/sync.js'), 'utf8');
      const mktFn = src.slice(src.indexOf('function finish_market_sync()'), src.indexOf('function coingecko_coin_list_api'));
      expect(mktFn.indexOf('if (stopSync)')).toBeGreaterThan(-1);
      expect(mktFn.indexOf('if (stopSync)')).toBeLessThan(mktFn.indexOf('db.update_last_updated_stats'));

      const mnBlock = src.slice(src.indexOf("database == 'masternodes'"), src.indexOf('No masternodes found'));
      expect(mnBlock.indexOf('if (stopSync)')).toBeGreaterThan(-1);
      expect(mnBlock.indexOf('if (stopSync)')).toBeLessThan(mnBlock.indexOf('db.remove_old_masternodes'));

      const peerIdx = src.indexOf('Skip peer %s%s');
      const peerBlock = src.slice(peerIdx, src.indexOf('Peer sync complete', peerIdx));
      expect(peerBlock.indexOf('if (stopSync)')).toBeGreaterThan(-1);
      expect(peerBlock.indexOf('if (stopSync)')).toBeLessThan(peerBlock.indexOf('bulkUpsertPeers(peerList'));
    });

    it('stop_explorer.js uses -sTCP:LISTEN and process.kill instead of shell kill', function() {
      const src = fs.readFileSync(path.join(ROOT, 'scripts/stop_explorer.js'), 'utf8');
      expect(src).toContain('-sTCP:LISTEN');
      expect(src).toContain("process.kill(pid, 'SIGINT')");
      expect(src).not.toContain('kill -2');
      expect(src).not.toContain('taskkill');
    });

    it('update_explorer.js uses git rev-parse HEAD, non-inverted reload check, and init_database before reload', function() {
      const src = fs.readFileSync(path.join(ROOT, 'scripts/update_explorer.js'), 'utf8');
      expect(src).toContain("'rev-parse', 'HEAD'");
      expect(src).toContain('stillOutdated !== outdatedPkgs');
      expect(src).not.toContain('.git/refs/heads/master');
      const initIdx = src.indexOf('init_database(function()');
      const pm2Idx = src.indexOf("execFileSync('pm2'");
      expect(initIdx).toBeGreaterThan(-1);
      expect(pm2Idx).toBeGreaterThan(initIdx);
    });

    it('compile_css.js initializes theme_name before conditional checks', function() {
      const src = fs.readFileSync(path.join(ROOT, 'scripts/compile_css.js'), 'utf8');
      expect(src).toContain('let theme_name = settings.shared_pages.theme;');
    });

    it('prestart.js compares Node version numerically and avoids shell npm calls', function() {
      const src = fs.readFileSync(path.join(ROOT, 'scripts/prestart.js'), 'utf8');
      expect(src).toContain('major > minNodeVersionMajor');
      expect(src).toContain('resolveNpmCommand(listArgs)');
      expect(src).toContain('resolveNpmCommand(installArgs)');
      expect(src).toContain('splitResponse.length > 1');
    });

    it('update_explorer.js routes npm calls through resolveNpmCommand instead of direct npm.cmd execFileSync', function() {
      const src = fs.readFileSync(path.join(ROOT, 'scripts/update_explorer.js'), 'utf8');
      expect(src).toContain('resolveNpmCommand');
      expect(src).not.toContain("npm.cmd");
      expect(src).not.toContain('execFileSync(npmCmd');
    });
  });

  describe('Frontend Pug views', function() {
    const viewFiles = [
      'address.pug', 'block.pug', 'claim_address.pug', 'error.pug', 'index.pug',
      'info.pug', 'layout.pug', 'market.pug', 'masternodes.pug', 'movement.pug',
      'network.pug', 'orphans.pug', 'reward.pug', 'richlist.pug', 'tx.pug'
    ];

    it('all modified Pug templates compile without syntax errors', function() {
      for (const file of viewFiles) {
        const full = path.join(ROOT, 'views', file);
        expect(() => pug.compileFile(full)).not.toThrow();
      }
    });

    it('no view contains invalid <ui> tag or nested duplicate #page-title-container', function() {
      for (const file of viewFiles) {
        const src = fs.readFileSync(path.join(ROOT, 'views', file), 'utf8');
        expect(src).not.toMatch(/^\s*ui\./m);
        const matches = src.match(/#page-title-container/g) || [];
        expect(matches.length).toBeLessThanOrEqual(1);
      }
    });

    it('all target="_blank" links include rel="noopener noreferrer"', function() {
      const toCheck = ['layout.pug', 'market.pug', 'masternodes.pug', 'includes/rl_labels.pug'];
      for (const file of toCheck) {
        const lines = fs.readFileSync(path.join(ROOT, 'views', file), 'utf8').split(/\r?\n/);
        for (const line of lines) {
          if (line.includes("target='_blank'") || line.includes('target="_blank"'))
            expect(line).toContain('noopener noreferrer');
        }
      }
    });

    it('layout.pug footer uses valid container markup instead of <ul> with direct <label> children', function() {
      const layoutSrc = fs.readFileSync(path.join(ROOT, 'views/layout.pug'), 'utf8');
      expect(layoutSrc).not.toMatch(/ul\.nav\.justify-content-end\s*\r?\n\s*label#lblBlockcount/);
      expect(layoutSrc).toMatch(/div\.nav\.justify-content-end\s*\r?\n\s*label#lblBlockcount/);
    });

    it('tx.pug places tbody as sibling of thead, market.pug uses autoWidth, masternodes.pug guards status and 3-digit days', function() {
      const txSrc = fs.readFileSync(path.join(ROOT, 'views/tx.pug'), 'utf8');
      expect(txSrc).toMatch(/^              thead\r?\n[\s\S]*?^              tbody/m);
      expect(txSrc).not.toContain(';;');

      const mktSrc = fs.readFileSync(path.join(ROOT, 'views/market.pug'), 'utf8');
      expect(mktSrc).toContain('autoWidth: true');
      expect(mktSrc).not.toContain('autowidth: true');

      const mnSrc = fs.readFileSync(path.join(ROOT, 'views/masternodes.pug'), 'utf8');
      expect(mnSrc).toContain("String(data['status'] || '').toUpperCase()");
      expect(mnSrc).not.toContain("('0' + dy).slice(-2)");
    });
  });
});
