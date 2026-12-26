const EventEmitter = require('events');
const http = require('http');
const nodeapi = require('../lib/nodeapi');
const settings = require('../lib/settings');
const { createMockRpcClient } = require('./fixtures/sampleFixtures');

const VALID_HASH = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const VALID_TXID = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

function invokeApp(app, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const socket = new EventEmitter();
    socket.remoteAddress = '203.0.113.10';
    socket.writable = true;
    socket.destroyed = false;
    socket.cork = () => {};
    socket.uncork = () => {};
    socket.destroy = () => { socket.destroyed = true; };

    const req = new http.IncomingMessage(socket);
    req.method = 'GET';
    req.url = urlPath;
    req.headers = Object.assign({ host: 'example.com' }, headers);

    const res = new http.ServerResponse(req);
    const chunks = [];

    res.assignSocket(socket);
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);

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
      } catch (e) {
        // plain text response
      }

      if (typeof chunk === 'function')
        chunk();
      else if (typeof encoding === 'function')
        encoding();
      else if (typeof cb === 'function')
        cb();

      resolve({ status: res.statusCode, headers: res.getHeaders(), body: body, text: text });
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

describe('nodeapi', function() {
  let lastCmd;
  let mockResponse;
  let mockErr;
  let origMaxVerbose;
  let origGetblockCmd;
  let rpcClient;

  beforeAll(function() {
    origMaxVerbose = settings.api_page.public_apis.rpc.getblock.max_verbose;
    origGetblockCmd = settings.api_cmds.getblock;

    const apiAccessList = [];
    Object.keys(settings.api_cmds).forEach(function(key) {
      if (key !== 'use_rpc' && key !== 'rpc_concurrent_tasks' && settings.api_cmds[key])
        apiAccessList.push(key);
    });
    nodeapi.setAccess('only', apiAccessList);

    const dispatch = (params) => {
      if (mockErr)
        return mockErr;
      return mockResponse;
    };

    rpcClient = createMockRpcClient({
      getblock: dispatch,
      getblockheader: dispatch,
      getblockstats: dispatch,
      getchaintxstats: dispatch,
      gettxout: dispatch,
      getpeerinfo: dispatch,
      getstakinginfo: dispatch,
      getmempoolinfo: dispatch,
      getchaintips: dispatch
    });

    const origCmd = rpcClient.cmd;
    rpcClient.cmd = function(command, cb) {
      lastCmd = command;
      return origCmd(command, cb);
    };

    nodeapi.setWalletDetails(rpcClient);
  });

  afterAll(function() {
    settings.api_page.public_apis.rpc.getblock.max_verbose = origMaxVerbose;
    settings.api_cmds.getblock = origGetblockCmd;
  });

  beforeEach(function() {
    lastCmd = null;
    mockResponse = { ok: true };
    mockErr = null;
    settings.api_page.public_apis.rpc.getblock.max_verbose = 1;
    settings.api_cmds.getblock = origGetblockCmd;
  });

  describe('getblock verbosity cap and validation', function() {
    it('allows omitted verbose (defaults to daemon verbosity 1)', async function() {
      const res = await invokeApp(nodeapi.app, `/getblock?hash=${VALID_HASH}`);
      expect(res.status).toEqual(200);
      expect(lastCmd).toEqual([{ method: 'getblock', params: [VALID_HASH] }]);
    });

    it('allows verbose=0 and verbose=1 when max_verbose is 1', async function() {
      mockResponse = '00000001deadbeef';
      let res = await invokeApp(nodeapi.app, `/getblock?hash=${VALID_HASH}&verbose=0`);
      expect(res.status).toEqual(200);
      expect(res.text).toEqual('00000001deadbeef');
      expect(lastCmd).toEqual([{ method: 'getblock', params: [VALID_HASH, 0] }]);

      mockResponse = { hash: VALID_HASH, height: 100 };
      res = await invokeApp(nodeapi.app, `/getblock?hash=${VALID_HASH}&verbose=1`);
      expect(res.status).toEqual(200);
      expect(lastCmd).toEqual([{ method: 'getblock', params: [VALID_HASH, 1] }]);
    });

    it('rejects verbose=2 and verbose=3 with HTTP 400 when max_verbose is 1', async function() {
      let res = await invokeApp(nodeapi.app, `/getblock?hash=${VALID_HASH}&verbose=2`);
      expect(res.status).toEqual(400);
      expect(res.body.error).toContain('exceeds maximum allowed (1)');
      expect(lastCmd).toBeNull();

      res = await invokeApp(nodeapi.app, `/getblock?hash=${VALID_HASH}&verbose=3`);
      expect(res.status).toEqual(400);
      expect(res.body.error).toContain('exceeds maximum allowed (1)');
      expect(lastCmd).toBeNull();
    });

    it('allows verbose=2 when configured max_verbose is 2 and rejects verbose=3', async function() {
      settings.api_page.public_apis.rpc.getblock.max_verbose = 2;

      let res = await invokeApp(nodeapi.app, `/getblock?hash=${VALID_HASH}&verbose=2`);
      expect(res.status).toEqual(200);
      expect(lastCmd).toEqual([{ method: 'getblock', params: [VALID_HASH, 2] }]);

      lastCmd = null;
      res = await invokeApp(nodeapi.app, `/getblock?hash=${VALID_HASH}&verbose=3`);
      expect(res.status).toEqual(400);
      expect(res.body.error).toContain('exceeds maximum allowed (2)');
      expect(lastCmd).toBeNull();
    });

    it('enforces max_verbose=0 on omitted verbose and decrypt=1', async function() {
      settings.api_page.public_apis.rpc.getblock.max_verbose = 0;

      let res = await invokeApp(nodeapi.app, `/getblock?hash=${VALID_HASH}`);
      expect(res.status).toEqual(200);
      expect(lastCmd).toEqual([{ method: 'getblock', params: [VALID_HASH, 0] }]);

      lastCmd = null;
      res = await invokeApp(nodeapi.app, `/getblock?hash=${VALID_HASH}&decrypt=1`);
      expect(res.status).toEqual(400);
      expect(res.body.error).toContain('exceeds maximum allowed (0)');
      expect(lastCmd).toBeNull();
    });

    it('rejects invalid hash, invalid verbose, and invalid decrypt with HTTP 400', async function() {
      let res = await invokeApp(nodeapi.app, '/getblock?hash=notahash');
      expect(res.status).toEqual(400);
      expect(lastCmd).toBeNull();

      res = await invokeApp(nodeapi.app, `/getblock?hash=${VALID_HASH}&verbose=4`);
      expect(res.status).toEqual(400);
      expect(lastCmd).toBeNull();

      res = await invokeApp(nodeapi.app, `/getblock?hash=${VALID_HASH}&verbose=abc`);
      expect(res.status).toEqual(400);
      expect(lastCmd).toBeNull();

      res = await invokeApp(nodeapi.app, `/getblock?hash=${VALID_HASH}&decrypt=maybe`);
      expect(res.status).toEqual(400);
      expect(lastCmd).toBeNull();
    });

    it('maps valid decrypt=0 and decrypt=1 correctly', async function() {
      let res = await invokeApp(nodeapi.app, `/getblock?hash=${VALID_HASH}&decrypt=0`);
      expect(res.status).toEqual(200);
      expect(lastCmd).toEqual([{ method: 'getblock', params: [VALID_HASH, 0] }]);

      res = await invokeApp(nodeapi.app, `/getblock?hash=${VALID_HASH}&decrypt=1`);
      expect(res.status).toEqual(200);
      expect(lastCmd).toEqual([{ method: 'getblock', params: [VALID_HASH, 1] }]);
    });

    it('rejects fixed RPC parameters in api_cmds.getblock so max_verbose cannot be bypassed', async function() {
      settings.api_cmds.getblock = 'getblock 2';

      const res = await invokeApp(nodeapi.app, `/getblock?hash=${VALID_HASH}`);
      expect(res.status).toEqual(400);
      expect(res.body.error).toContain('Fixed RPC parameters are not allowed');
      expect(lastCmd).toBeNull();
    });
  });

  describe('new RPC parameter validators', function() {
    it('validates getblockheader hash and optional verbose boolean', async function() {
      let res = await invokeApp(nodeapi.app, '/getblockheader?hash=bad');
      expect(res.status).toEqual(400);
      expect(lastCmd).toBeNull();

      res = await invokeApp(nodeapi.app, `/getblockheader?hash=${VALID_HASH}&verbose=nope`);
      expect(res.status).toEqual(400);
      expect(lastCmd).toBeNull();

      res = await invokeApp(nodeapi.app, `/getblockheader?hash=${VALID_HASH}&verbose=false`);
      expect(res.status).toEqual(200);
      expect(lastCmd).toEqual([{ method: 'getblockheader', params: [VALID_HASH, false] }]);
    });

    it('validates getblockstats hash_or_height and known stats list', async function() {
      let res = await invokeApp(nodeapi.app, '/getblockstats?hash_or_height=-1');
      expect(res.status).toEqual(400);
      expect(lastCmd).toBeNull();

      res = await invokeApp(nodeapi.app, '/getblockstats?hash_or_height=100&stats=bad-stat!');
      expect(res.status).toEqual(400);
      expect(lastCmd).toBeNull();

      res = await invokeApp(nodeapi.app, '/getblockstats?hash_or_height=100&stats=notafield');
      expect(res.status).toEqual(400);
      expect(res.body.error).toEqual('Invalid stats parameter');
      expect(lastCmd).toBeNull();

      res = await invokeApp(nodeapi.app, '/getblockstats?hash_or_height=100&stats=feerate_percentiles');
      expect(res.status).toEqual(400);
      expect(res.body.error).toEqual('Invalid stats parameter');
      expect(lastCmd).toBeNull();

      res = await invokeApp(nodeapi.app, '/getblockstats?hash_or_height=100&stats=height,txs,totalfee');
      expect(res.status).toEqual(200);
      expect(lastCmd).toEqual([{ method: 'getblockstats', params: [100, ['height', 'txs', 'totalfee']] }]);

      res = await invokeApp(nodeapi.app, `/getblockstats?hash_or_height=${VALID_HASH}`);
      expect(res.status).toEqual(200);
      expect(lastCmd).toEqual([{ method: 'getblockstats', params: [VALID_HASH] }]);
    });

    it('translates daemon invalid-parameter RPC errors (-8 / -32602) into HTTP 400 JSON', async function() {
      const rpcErr = new Error('Invalid selected statistic');
      rpcErr.code = -8;
      mockErr = rpcErr;

      const res = await invokeApp(nodeapi.app, '/getblockstats?hash_or_height=100');
      expect(res.status).toEqual(400);
      expect(res.body.error).toEqual('Invalid selected statistic');
    });

    it('validates getchaintxstats optional nblocks and blockhash', async function() {
      let res = await invokeApp(nodeapi.app, '/getchaintxstats?nblocks=abc');
      expect(res.status).toEqual(400);
      expect(lastCmd).toBeNull();

      res = await invokeApp(nodeapi.app, `/getchaintxstats?blockhash=${VALID_HASH}`);
      expect(res.status).toEqual(200);
      expect(lastCmd).toEqual([{ method: 'getchaintxstats', params: [null, VALID_HASH] }]);

      res = await invokeApp(nodeapi.app, `/getchaintxstats?nblocks=1000&blockhash=${VALID_HASH}`);
      expect(res.status).toEqual(200);
      expect(lastCmd).toEqual([{ method: 'getchaintxstats', params: [1000, VALID_HASH] }]);
    });

    it('validates gettxout txid, n, and optional include_mempool', async function() {
      let res = await invokeApp(nodeapi.app, `/gettxout?txid=${VALID_TXID}`);
      expect(res.status).toEqual(400);
      expect(lastCmd).toBeNull();

      res = await invokeApp(nodeapi.app, `/gettxout?txid=${VALID_TXID}&n=0&include_mempool=maybe`);
      expect(res.status).toEqual(400);
      expect(lastCmd).toBeNull();

      res = await invokeApp(nodeapi.app, `/gettxout?txid=${VALID_TXID}&n=1&include_mempool=true`);
      expect(res.status).toEqual(200);
      expect(lastCmd).toEqual([{ method: 'gettxout', params: [VALID_TXID, 1, true] }]);
    });
  });

  describe('public RPC response redaction and filtering', function() {
    it('strips addrbind and addrlocal from getpeerinfo', async function() {
      mockResponse = [
        { id: 1, addr: '1.2.3.4:15714', addrbind: '192.168.1.5:15714', addrlocal: '5.6.7.8:15714', subver: '/BlackMore:28.0/' }
      ];
      const res = await invokeApp(nodeapi.app, '/getpeerinfo');
      expect(res.status).toEqual(200);
      expect(res.body.length).toEqual(1);
      expect(res.body[0].addr).toEqual('1.2.3.4:15714');
      expect(res.body[0].addrbind).toBeUndefined();
      expect(res.body[0].addrlocal).toBeUndefined();
    });

    it('strips wallet-specific staking fields from getstakinginfo', async function() {
      mockResponse = {
        enabled: true,
        staking: false,
        'search-interval': 16,
        weight: 0,
        expectedtime: 0,
        netstakeweight: 12345678,
        difficulty: 42.5
      };
      const res = await invokeApp(nodeapi.app, '/getstakinginfo');
      expect(res.status).toEqual(200);
      expect(res.body.netstakeweight).toEqual(12345678);
      expect(res.body.difficulty).toEqual(42.5);
      expect(res.body.enabled).toBeUndefined();
      expect(res.body.staking).toBeUndefined();
      expect(res.body['search-interval']).toBeUndefined();
      expect(res.body.weight).toBeUndefined();
      expect(res.body.expectedtime).toBeUndefined();
    });

    it('strips loaded status from getmempoolinfo', async function() {
      mockResponse = { loaded: true, size: 5, bytes: 1200 };
      const res = await invokeApp(nodeapi.app, '/getmempoolinfo');
      expect(res.status).toEqual(200);
      expect(res.body.size).toEqual(5);
      expect(res.body.loaded).toBeUndefined();
    });

    it('filters getchaintips to active and valid-fork tips with branchlen > 2 only', async function() {
      mockResponse = [
        { height: 1000, hash: VALID_HASH, branchlen: 0, status: 'active' },
        { height: 999, hash: VALID_TXID, branchlen: 1, status: 'valid-fork' },
        { height: 998, hash: VALID_TXID, branchlen: 2, status: 'valid-fork' },
        { height: 997, hash: VALID_TXID, branchlen: 3, status: 'valid-fork' },
        { height: 950, hash: VALID_TXID, branchlen: 4, status: 'valid-headers' },
        { height: 900, hash: VALID_TXID, branchlen: 5, status: 'headers-only' },
        { height: 800, hash: VALID_TXID, branchlen: 6, status: 'invalid' }
      ];
      const res = await invokeApp(nodeapi.app, '/getchaintips');
      expect(res.status).toEqual(200);
      expect(res.body.length).toEqual(2);
      expect(res.body.map((t) => ({ status: t.status, branchlen: t.branchlen }))).toEqual([
        { status: 'active', branchlen: 0 },
        { status: 'valid-fork', branchlen: 3 }
      ]);
    });
  });
});
