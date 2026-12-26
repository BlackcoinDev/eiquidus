const fs = require('fs');
const path = require('path');
const Decimal = require('decimal.js');

const ROOT = path.resolve(__dirname, '..');
const { createTtlCache } = require('../lib/cache');
const explorer = require('../lib/explorer');
const db = require('../lib/database');
const Address = require('../models/address');
const AddressTx = require('../models/addresstx');
const Tx = require('../models/tx');
const ClaimAddress = require('../models/claimaddress');

describe('Phase 5A: Backend DB, Caching & Sync Efficiency', function() {
  describe('lib/cache.js createTtlCache', function() {
    it('returns cached values within TTL and expires them afterwards', function() {
      let now = 1000;
      const cache = createTtlCache({ ttlMs: 500, maxEntries: 3, now: () => now });

      expect(cache.get('a')).toBeUndefined();
      cache.set('a', { ok: true });
      expect(cache.get('a')).toEqual({ ok: true });
      expect(cache.has('a')).toBeTrue();

      now = 1499;
      expect(cache.get('a')).toEqual({ ok: true });

      now = 1500;
      expect(cache.get('a')).toBeUndefined();
      expect(cache.has('a')).toBeFalse();
    });

    it('evicts the oldest entry when maxEntries is reached', function() {
      const cache = createTtlCache({ ttlMs: 10000, maxEntries: 2 });
      cache.set('k1', 1);
      cache.set('k2', 2);
      cache.set('k3', 3);
      expect(cache.get('k1')).toBeUndefined();
      expect(cache.get('k2')).toBe(2);
      expect(cache.get('k3')).toBe(3);
      expect(cache.size()).toBe(2);
      cache.delete('k2');
      expect(cache.get('k2')).toBeUndefined();
      cache.clear();
      expect(cache.size()).toBe(0);
    });
  });

  describe('lib/explorer.js optimizations', function() {
    it('balance_supply uses MongoDB $sum aggregation instead of full-collection find', function(done) {
      let aggPipeline = null;
      const origAgg = Address.aggregate;
      const origFind = Address.find;
      Address.find = function() {
        throw new Error('balance_supply should not call Address.find');
      };
      Address.aggregate = function(pipeline) {
        aggPipeline = pipeline;
        return Promise.resolve([{ _id: null, total: { toString: () => '1234567890' } }]);
      };

      explorer.balance_supply((total) => {
        Address.aggregate = origAgg;
        Address.find = origFind;
        expect(Array.isArray(aggPipeline)).toBeTrue();
        expect(aggPipeline[0]).toEqual({ $match: { balance: { $gt: 0 } } });
        expect(aggPipeline[1]).toEqual({ $group: { _id: null, total: { $sum: '$balance' } } });
        expect(total.eq(new Decimal('1234567890'))).toBeTrue();
        done();
      });
    });
  });

  describe('lib/database.js batching, lean, and cache optimizations', function() {
    it('check_show_sync_message caches fs.existsSync and invalidates cleanly', function() {
      const origExists = fs.existsSync;
      let calls = 0;
      fs.existsSync = function() {
        calls++;
        return true;
      };
      try {
        db.invalidate_sync_message_cache();
        expect(db.check_show_sync_message()).toBeTrue();
        expect(db.check_show_sync_message()).toBeTrue();
        expect(calls).toBe(1);
        db.invalidate_sync_message_cache();
        expect(db.check_show_sync_message()).toBeTrue();
        expect(calls).toBe(2);
      } finally {
        fs.existsSync = origExists;
        db.invalidate_sync_message_cache();
      }
    });

    it('get_txs batches lookup with $in and preserves block.tx order', function(done) {
      const origFind = Tx.find;
      let queryUsed = null;
      Tx.find = function(query) {
        queryUsed = query;
        return {
          select: () => ({
            lean: () => Promise.resolve([
              { txid: 't2', total: { toString: () => '200' } },
              { txid: 't1', total: { toString: () => '100' } }
            ])
          })
        };
      };

      db.get_txs({ tx: ['t1', 't_missing', 't2'] }, (txs) => {
        Tx.find = origFind;
        expect(queryUsed).toEqual({ txid: { $in: ['t1', 't_missing', 't2'] } });
        expect(txs.map((t) => t.txid)).toEqual(['t1', 't2']);
        expect(txs[0].total).toBe('100');
        expect(txs[1].total).toBe('200');
        done();
      });
    });

    it('populate_claim_address_names batches claim lookups into a single $in query', function(done) {
      const addr1 = 'blk1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh';
      const addr1Upper = addr1.toUpperCase();
      const addr2 = 'coinbase';
      const origFind = ClaimAddress.find;
      let findCalls = 0;
      let seenQuery = null;
      ClaimAddress.find = function(query) {
        findCalls++;
        seenQuery = query;
        return {
          lean: () => ({
            exec: () => Promise.resolve([
              { a_id: addr1, claim_name: 'Alice' }
            ])
          })
        };
      };

      const tx = {
        vin: [{ addresses: addr1Upper }, { addresses: addr2 }],
        vout: [{ addresses: addr1 }]
      };

      db.populate_claim_address_names(tx, (result) => {
        ClaimAddress.find = origFind;
        expect(findCalls).toBe(1);
        expect(seenQuery).toEqual({ a_id: { $in: [addr1, addr2] } });
        expect(result.vin[0].claim_name).toBe('Alice');
        expect(result.vin[1].claim_name).toBeUndefined();
        expect(result.vout[0].claim_name).toBe('Alice');
        done();
      });
    });

    it('get_address_txs_ajax skips AddressTx.aggregate when start === 0 and batches Tx lookups', function(done) {
      const origCount = AddressTx.find;
      const origAgg = AddressTx.aggregate;
      const origAddrFindOne = Address.findOne;
      const origTxFind = Tx.find;
      let txFindCalls = 0;

      AddressTx.aggregate = function() {
        throw new Error('aggregate should not run when start === 0');
      };
      AddressTx.find = function() {
        return {
          countDocuments: () => Promise.resolve(2),
          sort: () => ({
            skip: () => ({
              limit: () => ({
                lean: () => ({
                  exec: () => Promise.resolve([
                    { txid: 'tx_dup', amount: { toString: () => '50' }, blockindex: 2 },
                    { txid: 'tx_dup', amount: { toString: () => '30' }, blockindex: 1 }
                  ])
                })
              })
            })
          })
        };
      };
      Address.findOne = function() {
        return {
          select: () => ({
            lean: () => Promise.resolve({ balance: { toString: () => '100' } })
          })
        };
      };
      Tx.find = function(query) {
        txFindCalls++;
        expect(query).toEqual({ txid: { $in: ['tx_dup'] } });
        return {
          select: () => ({
            lean: () => Promise.resolve([{ txid: 'tx_dup', total: { toString: () => '50' } }])
          })
        };
      };

      db.get_address_txs_ajax('BAddr1', 0, 10, (txs, totalCount) => {
        AddressTx.find = origCount;
        AddressTx.aggregate = origAgg;
        Address.findOne = origAddrFindOne;
        Tx.find = origTxFind;
        expect(txFindCalls).toBe(1);
        expect(totalCount).toBe(2);
        expect(txs.length).toBe(2);
        // Duplicate txid rows must keep distinct running balances
        expect(txs[0].balance.toString()).toBe('100');
        expect(txs[1].balance.toString()).toBe('50');
        done();
      });
    });
  });

  describe('Behavioral block_sync and sync fast-path tests', function() {
    it('shouldSkipPostSyncWork handles established synced DB, orphan checkpoints, pending orphans, reorgs, and tip regressions', function() {
      const blkSync = require('../lib/block_sync');
      // Established synced DB with nothing changed: fast path activates
      expect(blkSync.shouldSkipPostSyncWork({ reindex: false, count: 1000, last: 1000, orphanIndex: 999, orphanCurrent: 0, blocksMutated: false })).toBeTrue();
      // Fresh/migrated Stats with orphan_index === 0: must NOT skip initial orphan discovery
      expect(blkSync.shouldSkipPostSyncWork({ reindex: false, count: 1000, last: 1000, orphanIndex: 0, orphanCurrent: 0, blocksMutated: false })).toBeFalse();
      // Pending orphan repair: must NOT skip
      expect(blkSync.shouldSkipPostSyncWork({ reindex: false, count: 1000, last: 1000, orphanIndex: 999, orphanCurrent: 500, blocksMutated: false })).toBeFalse();
      // Same-height reorg replaced tip block: must NOT skip richlist rebuild
      expect(blkSync.shouldSkipPostSyncWork({ reindex: false, count: 1000, last: 1000, orphanIndex: 999, orphanCurrent: 0, blocksMutated: true })).toBeFalse();
      // Tip regression (count < last): must NOT skip
      expect(blkSync.shouldSkipPostSyncWork({ reindex: false, count: 999, last: 1000, orphanIndex: 999, orphanCurrent: 0, blocksMutated: false })).toBeFalse();
      // New blocks or reindex: must NOT skip
      expect(blkSync.shouldSkipPostSyncWork({ reindex: false, count: 1001, last: 1000, orphanIndex: 999, orphanCurrent: 0, blocksMutated: false })).toBeFalse();
      expect(blkSync.shouldSkipPostSyncWork({ reindex: true, count: 1000, last: 1000, orphanIndex: 999, orphanCurrent: 0, blocksMutated: false })).toBeFalse();
    });

    it('update_tx_db with timeout 0 uses setImmediate instead of setTimeout and reports blocksMutated accurately', function(done) {
      const blkSync = require('../lib/block_sync');
      const origSetTimeout = global.setTimeout;
      let setTimeoutCalls = 0;
      let seenCheckDeleteTimeout = null;
      const seenTxFindIn = [];

      global.setTimeout = function(fn, ms, ...args) {
        setTimeoutCalls++;
        return origSetTimeout(fn, ms, ...args);
      };

      const deps = {
        parallel_tasks: 2,
        recoverPendingBlocks: async () => 0,
        reconcileReorgAtHeight: async () => ({ rolledBack: 0, rolledBackTxWithVout: 0, heightsToReplay: [] }),
        applyBlockWithOutbox: async () => ({ txWithVoutCount: 1 }),
        Stats: { updateOne: async () => ({ matchedCount: 1 }) },
        Tx: {
          find: (q) => {
            seenTxFindIn.push(q);
            return Promise.resolve([{ txid: 'tx_existing_10', blockindex: 10, blockhash: 'hash_10' }]);
          },
          findOne: () => Promise.resolve(null)
        },
        get_blockhash: (h, cb) => cb(`hash_${h}`),
        fetchBlockForSync: (hash, cb) => {
          if (hash === 'hash_10')
            return cb(null, { hash: 'hash_10', time: 100, tx: [{ txid: 'tx_existing_10' }] });
          return cb(null, { hash: 'hash_11', time: 101, tx: [{ txid: 'tx_new_11' }] });
        },
        decodeTxObject: (txObj, h, _b, cb) => cb(null, true, { txid: txObj.txid, blockindex: h, blockhash: txObj.blockhash, vout: [{}] }),
        check_delete_tx: (_tx, _h, t, cb) => {
          seenCheckDeleteTimeout = t;
          cb(0, false);
        }
      };

      // Run skipped-only block 10 first -> blocksMutated should be false
      blkSync.update_tx_db('Blackcoin', 10, 10, 1, 0, 0, (_txes1, err1, meta1) => {
        expect(err1).toBeNull();
        expect(meta1).toEqual({ blocksMutated: false });
        expect(setTimeoutCalls).toBe(0);

        // Run range 10..11 (block 11 applied) -> blocksMutated should be true, still 0 setTimeout calls
        blkSync.update_tx_db('Blackcoin', 10, 11, 1, 0, 0, (_txes2, err2, meta2) => {
          global.setTimeout = origSetTimeout;
          expect(err2).toBeNull();
          expect(meta2).toEqual({ blocksMutated: true });
          expect(setTimeoutCalls).toBe(0);
          expect(seenCheckDeleteTimeout).toBeNull();
          expect(seenTxFindIn.length).toBeGreaterThanOrEqual(2);
          expect(seenTxFindIn[0]).toEqual({ txid: { $in: ['tx_existing_10'] } });
          done();
        }, deps);
      }, deps);
    });

    it('get_last_txs batches extracted-by claim lookups into a single $in query across multiple transactions', function(done) {
      const settings = require('../lib/settings');
      const origShow = settings.index_page.show_extracted_by;
      const origClaimEnabled = settings.claim_address_page.enabled;
      const origAjax = db.get_last_txs_ajax;
      const origClaimFind = ClaimAddress.find;
      const addr1 = 'blk1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh';
      const addr2 = 'coinbase';
      let claimFindCalls = 0;
      let seenQuery = null;

      settings.index_page.show_extracted_by = true;
      settings.claim_address_page.enabled = true;
      db.get_last_txs_ajax = (_s, _l, _m, cb) => cb([
        { blockindex: 2, blockhash: 'h2', txid: 't2', vin: [], vout: [{ addresses: addr1, amount: 50 }], total: '5000000000', timestamp: 200 },
        { blockindex: 1, blockhash: 'h1', txid: 't1', vin: [], vout: [{ addresses: addr2, amount: 25 }], total: '2500000000', timestamp: 100 }
      ], 2);
      ClaimAddress.find = (q) => {
        claimFindCalls++;
        seenQuery = q;
        return {
          lean: () => ({
            exec: () => Promise.resolve([{ a_id: addr1, claim_name: 'StakerOne' }])
          })
        };
      };

      db.get_last_txs(0, 10, 0, true, (rows, count) => {
        settings.index_page.show_extracted_by = origShow;
        settings.claim_address_page.enabled = origClaimEnabled;
        db.get_last_txs_ajax = origAjax;
        ClaimAddress.find = origClaimFind;

        expect(count).toBe(2);
        expect(claimFindCalls).toBe(1);
        expect(seenQuery).toEqual({ a_id: { $in: [addr1, addr2] } });
        const ext2 = rows[0].find((cell) => typeof cell === 'string' && cell.startsWith('extracted_by:'));
        const ext1 = rows[1].find((cell) => typeof cell === 'string' && cell.startsWith('extracted_by:'));
        expect(JSON.parse(ext2.slice('extracted_by:'.length))).toEqual([{ a_id: addr1, claimname: 'StakerOne' }]);
        expect(JSON.parse(ext1.slice('extracted_by:'.length))).toEqual([{ a_id: addr2, claimname: '' }]);
        done();
      });
    });

    it('block_sync.js uses Map dedup and sync.js streams totals without address_entries copy', function() {
      const blkSrc = fs.readFileSync(path.join(ROOT, 'lib/block_sync.js'), 'utf8');
      expect(blkSrc).toContain('const addressMap = new Map()');
      expect(blkSrc).not.toContain('lib.is_unique(addressBatch');

      const syncSrc = fs.readFileSync(path.join(ROOT, 'scripts/sync.js'), 'utf8');
      expect(syncSrc).toContain('blkSync.shouldSkipPostSyncWork(');
      expect(syncSrc).not.toContain('const address_entries = []');
      expect(syncSrc).toContain('for (const entry of totals)');
    });

    it('app.js caches bad-words filter, /ext/getsummary, and /ext/getnetworkchartdata; routes/index.js caches file timestamps', function() {
      const appSrc = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8');
      expect(appSrc).toContain('badWordFilterPromise');
      expect(appSrc).toContain('summaryCache.get(');
      expect(appSrc).toContain('networkChartCache.get(');

      const routesSrc = fs.readFileSync(path.join(ROOT, 'routes/index.js'), 'utf8');
      expect(routesSrc).toContain('fileTimestampCache.get(');
    });

    it('drops redundant/unused single-key Mongoose indexes while keeping covering compound indexes', function() {
      const AddressTx = require('../models/addresstx');
      const Tx = require('../models/tx');
      const Address = require('../models/address');
      const Peers = require('../models/peers');
      const PendingBlock = require('../models/pendingblock');
      const Markets = require('../models/markets');

      expect(AddressTx.schema.path('a_id').options.index).toBeUndefined();
      expect(AddressTx.schema.path('amount').options.index).toBeUndefined();
      expect(AddressTx.schema.indexes().some(([f]) => f.a_id === 1 && f.blockindex === -1)).toBeTrue();
      expect(AddressTx.schema.indexes().some(([f]) => f.a_id === 1 && f.txid === 1)).toBeTrue();

      expect(Tx.schema.path('timestamp').options.index).toBeUndefined();
      expect(Tx.schema.indexes().some(([f]) => f.blockindex === -1 && f.total === -1)).toBeTrue();

      expect(Address.schema.path('sent').options.index).toBeUndefined();
      expect(Address.schema.path('balance').options.index).toBeTrue();

      expect(Peers.schema.path('table_type').options.index).toBeUndefined();
      expect(Peers.schema.indexes().some(([f]) => f.table_type === 1 && f.ipv6 === 1 && f.address === 1)).toBeTrue();

      expect(PendingBlock.schema.path('blockindex').options.index).toBeUndefined();
      expect(PendingBlock.schema.indexes().some(([f, o]) => f.blockindex === 1 && f.blockhash === 1 && f.direction === 1 && o && o.unique === true)).toBeTrue();

      expect(Markets.schema.path('market').options.index).toBeUndefined();
      expect(Markets.schema.indexes().some(([f]) => f.market === 1 && f.coin_symbol === 1 && f.pair_symbol === 1)).toBeTrue();
    });
  });
});
