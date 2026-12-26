const mongoose = require('mongoose');
const Decimal = require('decimal.js');
const fs = require('fs');
const path = require('path');
const db = require('../lib/database');
const explorer = require('../lib/explorer');
const blkSync = require('../lib/block_sync');
const pendingBlock = require('../lib/pending_block');
const TxModel = require('../models/tx');
const PeersModel = require('../models/peers');
const PendingBlockModel = require('../models/pendingblock');

function createMockStore() {
  const stores = {
    PendingBlock: new Map(),
    Tx: new Map(),
    Address: new Map(),
    AddressTx: new Map(),
    Orphans: new Map(),
    Stats: new Map()
  };

  function matchDoc(doc, filter) {
    if (!filter || Object.keys(filter).length === 0)
      return true;
    for (const key of Object.keys(filter)) {
      const cond = filter[key];
      if (key === '$or' && Array.isArray(cond)) {
        if (!cond.some((sub) => matchDoc(doc, sub)))
          return false;
        continue;
      }
      if (key.indexOf('.') > -1) {
        const [arrKey, propKey] = key.split('.');
        const arr = doc[arrKey];
        if (!Array.isArray(arr) || !arr.some((item) => item && item[propKey] === cond))
          return false;
        continue;
      }
      const val = doc[key];
      if (cond && typeof cond === 'object' && !(cond instanceof RegExp)) {
        if (Array.isArray(cond.$in)) {
          if (!cond.$in.includes(val))
            return false;
          continue;
        }
      }
      if (val !== cond)
        return false;
    }
    return true;
  }

  function applyUpdate(existing, update, isInsert) {
    const doc = Object.assign({}, existing);
    if (isInsert && update.$setOnInsert)
      Object.assign(doc, update.$setOnInsert);
    if (update.$set)
      Object.assign(doc, update.$set);
    if (update.$max) {
      for (const k of Object.keys(update.$max)) {
        if (doc[k] == null || update.$max[k] > doc[k])
          doc[k] = update.$max[k];
      }
    }
    if (update.$inc) {
      for (const k of Object.keys(update.$inc)) {
        const cur = new Decimal(doc[k] == null ? '0' : doc[k].toString());
        const delta = new Decimal(update.$inc[k].toString());
        doc[k] = mongoose.Types.Decimal128.fromString(cur.add(delta).toFixed(0));
      }
    }
    return doc;
  }

  function wrapCollection(map, keyFn) {
    function findArr(filter) {
      return Array.from(map.values()).filter((d) => matchDoc(d, filter));
    }

    return {
      find(filter) {
        const results = findArr(filter);
        return {
          sort(spec) {
            const keys = Object.keys(spec);
            results.sort((a, b) => {
              for (const k of keys) {
                const av = a[k] instanceof Date ? a[k].getTime() : a[k];
                const bv = b[k] instanceof Date ? b[k].getTime() : b[k];
                if (av < bv) return spec[k] < 0 ? 1 : -1;
                if (av > bv) return spec[k] < 0 ? -1 : 1;
              }
              return 0;
            });
            return Promise.resolve(results);
          },
          then: (res, rej) => Promise.resolve(results).then(res, rej)
        };
      },
      findOne(filter) {
        const found = findArr(filter)[0] || null;
        return Promise.resolve(found);
      },
      updateOne(filter, update, opts) {
        let matchedKey = null;
        for (const [k, v] of map.entries()) {
          if (matchDoc(v, filter)) {
            matchedKey = k;
            break;
          }
        }
        if (matchedKey != null) {
          map.set(matchedKey, applyUpdate(map.get(matchedKey), update, false));
          return Promise.resolve({ matchedCount: 1, modifiedCount: 1 });
        }
        if (opts && opts.upsert) {
          const base = Object.assign({}, filter);
          const created = applyUpdate(base, update, true);
          map.set(keyFn(created), created);
          return Promise.resolve({ matchedCount: 0, upsertedCount: 1 });
        }
        return Promise.resolve({ matchedCount: 0, modifiedCount: 0 });
      },
      deleteOne(filter) {
        for (const [k, v] of map.entries()) {
          if (matchDoc(v, filter)) {
            map.delete(k);
            return Promise.resolve({ deletedCount: 1 });
          }
        }
        return Promise.resolve({ deletedCount: 0 });
      },
      deleteMany(filter) {
        let count = 0;
        for (const [k, v] of Array.from(map.entries())) {
          if (matchDoc(v, filter)) {
            map.delete(k);
            count++;
          }
        }
        return Promise.resolve({ deletedCount: count });
      },
      bulkWrite(ops) {
        const chain = ops.map((op) => {
          if (op.updateOne)
            return this.updateOne(op.updateOne.filter, op.updateOne.update, { upsert: Boolean(op.updateOne.upsert) });
          return Promise.resolve();
        });
        return Promise.all(chain);
      }
    };
  }

  return {
    stores,
    deps: {
      coin: 'Blackcoin',
      PendingBlock: wrapCollection(stores.PendingBlock, (d) => `${d.blockindex}:${d.blockhash}:${d.direction}`),
      Tx: wrapCollection(stores.Tx, (d) => d.txid),
      Address: wrapCollection(stores.Address, (d) => d.a_id),
      AddressTx: wrapCollection(stores.AddressTx, (d) => `${d.a_id}::${d.txid}`),
      Orphans: wrapCollection(stores.Orphans, (d) => `${d.blockindex}:${d.orphan_blockhash}`),
      Stats: wrapCollection(stores.Stats, (d) => d.coin)
    }
  };
}

function getBalance(mock, a_id) {
  const doc = mock.stores.Address.get(a_id);
  return doc ? new Decimal(doc.balance.toString()).toFixed(0) : '0';
}

function getCoinbaseSent(mock) {
  const doc = mock.stores.Address.get('coinbase');
  return doc ? new Decimal(doc.sent.toString()).toFixed(0) : '0';
}

describe('Phase 3 data integrity and sync correctness', function() {
  describe('convertToDecimal128 precision and init_claimaddress safety', function() {
    it('strips IEEE-754 double artifacts for fractional Stats fields and preserves large satoshis', function() {
      expect(db.convertToDecimal128(0.1, 'fractional').toString()).toEqual('0.1');
      expect(db.convertToDecimal128(0.00000123, 'fractional').toString()).toEqual('0.00000123');
      expect(db.convertToDecimal128(62543210.12345678, 'fractional').toString()).toEqual('62543210.12345678');
      expect(db.convertToDecimal128('10000000000000000', 'integer').toString()).toEqual('10000000000000000');
      expect(db.convertToDecimal128(12345.6, 'integer').toString()).toEqual('12346');

      const existing = mongoose.Types.Decimal128.fromString('42.5');
      expect(db.convertToDecimal128(existing, 'fractional')).toBe(existing);
    });

    it('preserves Address.name when any ClaimAddress migration write fails', function(done) {
      let removeCalled = false;
      let statsUpdated = false;
      const fakeStats = {
        findOne: () => Promise.resolve({ coin: 'Blackcoin', newer_claim_address: false }),
        updateOne: () => { statsUpdated = true; return Promise.resolve({}); }
      };
      const fakeAddress = {
        find: () => ({
          exec: () => Promise.resolve([
            { a_id: 'B1', name: 'Alice' },
            { a_id: 'B2', name: 'Bob' }
          ])
        })
      };
      let calls = 0;
      const fakeClaim = {
        updateOne: () => {
          calls++;
          if (calls === 2)
            return Promise.reject(new Error('claim write failed'));
          return Promise.resolve({});
        }
      };

      db.init_claimaddress('Blackcoin', (ok, err) => {
        expect(ok).toBeFalse();
        expect(err).toBeInstanceOf(Error);
        expect(removeCalled).toBeFalse();
        expect(statsUpdated).toBeFalse();
        done();
      }, {
        Stats: fakeStats,
        Address: fakeAddress,
        ClaimAddress: fakeClaim,
        check_remove_db_field: (_m, _f, cb) => { removeCalled = true; cb(true, null); }
      });
    });
  });

  describe('PendingBlock outbox state machine and crash recovery', function() {
    const sampleBlock = {
      blockindex: 10,
      blockhash: '0000000000000000000000000000000000000000000000000000000000000010',
      advanceStatsLast: true,
      txEntries: [
        {
          txid: 'tx_cb_10',
          vin: [{ addresses: 'coinbase', amount: '500000000' }],
          vout: [{ addresses: 'AddrA', amount: '500000000' }],
          total: '500000000',
          blockhash: '0000000000000000000000000000000000000000000000000000000000000010',
          blockindex: 10
        },
        {
          txid: 'tx_spend_10',
          vin: [{ addresses: 'AddrA', amount: '200000000' }],
          vout: [{ addresses: 'AddrB', amount: '150000000' }, { addresses: 'AddrC', amount: '50000000' }],
          total: '200000000',
          blockhash: '0000000000000000000000000000000000000000000000000000000000000010',
          blockindex: 10
        }
      ]
    };

    for (const boundary of ['after_staged', 'after_tx_writes', 'mid_apply_address_batch', 'after_address_writes']) {
      it(`recovers cleanly with zero balance drift after crash at ${boundary}`, async function() {
        const mock = createMockStore();
        mock.stores.Stats.set('Blackcoin', { coin: 'Blackcoin', last: 9 });

        let crashed = false;
        try {
          await pendingBlock.applyBlockWithOutbox(sampleBlock, Object.assign({}, mock.deps, {
            onBoundary: (name) => {
              if (name === boundary) {
                crashed = true;
                throw new Error('SIMULATED_CRASH_' + boundary);
              }
            }
          }));
        } catch (err) {
          expect(err.message).toEqual('SIMULATED_CRASH_' + boundary);
        }

        expect(crashed).toBeTrue();
        expect(mock.stores.PendingBlock.size).toEqual(1);

        const recovered = await pendingBlock.recoverPendingBlocks(mock.deps);
        expect(recovered).toEqual(1);
        expect(mock.stores.PendingBlock.size).toEqual(0);
        expect(getBalance(mock, 'AddrA')).toEqual('300000000');
        expect(getBalance(mock, 'AddrB')).toEqual('150000000');
        expect(getBalance(mock, 'AddrC')).toEqual('50000000');
        expect(getCoinbaseSent(mock)).toEqual('500000000');
        expect(mock.stores.Stats.get('Blackcoin').last).toEqual(10);
      });
    }

    for (const boundary of ['after_rollback_staged', 'mid_revert_address_batch']) {
      it(`recovers rollback cleanly after crash at ${boundary}`, async function() {
        const mock = createMockStore();
        mock.stores.Stats.set('Blackcoin', { coin: 'Blackcoin', last: 9 });
        await pendingBlock.applyBlockWithOutbox(sampleBlock, mock.deps);

        try {
          await pendingBlock.rollbackBlockWithOutbox({
            blockindex: 10,
            blockhash: sampleBlock.blockhash,
            txids: ['tx_cb_10', 'tx_spend_10'],
            txDocs: sampleBlock.txEntries
          }, Object.assign({}, mock.deps, {
            onBoundary: (name) => {
              if (name === boundary)
                throw new Error('SIMULATED_CRASH_' + boundary);
            }
          }));
        } catch (err) {
          expect(err.message).toEqual('SIMULATED_CRASH_' + boundary);
        }

        expect(mock.stores.PendingBlock.size).toEqual(1);
        const recovered = await pendingBlock.recoverPendingBlocks(mock.deps);
        expect(recovered).toEqual(1);
        expect(mock.stores.PendingBlock.size).toEqual(0);
        expect(getBalance(mock, 'AddrA')).toEqual('0');
        expect(getBalance(mock, 'AddrB')).toEqual('0');
        expect(getBalance(mock, 'AddrC')).toEqual('0');
        expect(getCoinbaseSent(mock)).toEqual('0');
        expect(mock.stores.Tx.size).toEqual(0);
        expect(mock.stores.AddressTx.size).toEqual(0);
      });
    }

    it('does not modify Stats.last during check_only === 2 reorg rollback', async function() {
      const mock = createMockStore();
      mock.stores.Stats.set('Blackcoin', { coin: 'Blackcoin', last: 50, txes: 2 });

      await pendingBlock.applyBlockWithOutbox({
        blockindex: 10,
        blockhash: 'h10_orph',
        txEntries: [{ txid: 't10_orph', vin: [{ addresses: 'coinbase', amount: '100' }], vout: [{ addresses: 'Old', amount: '100' }], total: '100', blockhash: 'h10_orph', blockindex: 10 }]
      }, mock.deps);

      const block10New = {
        hash: 'h10_new',
        previousblockhash: 'h9',
        time: 10,
        tx: [{ txid: 't10_new', vin: [{ coinbase: '00' }], vout: [{ value: 1, n: 0, scriptPubKey: { address: 'New', type: 'pubkeyhash' } }] }]
      };

      await new Promise((resolve) => {
        blkSync.update_tx_db('Blackcoin', 10, 10, 2, 1, 2, (_txes, err) => {
          expect(err).toBeNull();
          expect(mock.stores.Stats.get('Blackcoin').last).toEqual(50);
          expect(mock.stores.Tx.has('t10_orph')).toBeFalse();
          expect(mock.stores.Tx.has('t10_new')).toBeTrue();
          resolve();
        }, Object.assign({}, mock.deps, {
          get_blockhash: (_h, cb) => cb('h10_new'),
          fetchBlockForSync: (_h, cb) => cb(null, block10New),
          get_block: (_h, cb) => cb(block10New)
        }));
      });
    });

    it('detects and rolls back a 2-block deep reorg to the common ancestor', async function() {
      const mock = createMockStore();
      mock.stores.Stats.set('Blackcoin', { coin: 'Blackcoin', last: 3 });

      const blk1 = { blockindex: 1, blockhash: 'hash_1', txEntries: [{ txid: 't1', vin: [{ addresses: 'coinbase', amount: '100' }], vout: [{ addresses: 'A', amount: '100' }], total: '100', blockhash: 'hash_1', blockindex: 1 }] };
      const blk2Orph = { blockindex: 2, blockhash: 'hash_2_orph', txEntries: [{ txid: 't2o', vin: [{ addresses: 'coinbase', amount: '100' }], vout: [{ addresses: 'B', amount: '100' }], total: '100', blockhash: 'hash_2_orph', blockindex: 2 }] };
      const blk3Orph = { blockindex: 3, blockhash: 'hash_3_orph', txEntries: [{ txid: 't3o', vin: [{ addresses: 'coinbase', amount: '100' }], vout: [{ addresses: 'C', amount: '100' }], total: '100', blockhash: 'hash_3_orph', blockindex: 3 }] };

      await pendingBlock.applyBlockWithOutbox(blk1, mock.deps);
      await pendingBlock.applyBlockWithOutbox(blk2Orph, mock.deps);
      await pendingBlock.applyBlockWithOutbox(blk3Orph, mock.deps);

      const canonHashes = { 1: 'hash_1', 2: 'hash_2_canon', 3: 'hash_3_canon' };
      const canonBlocks = {
        hash_2_canon: { hash: 'hash_2_canon', previousblockhash: 'hash_1', nextblockhash: 'hash_3_canon' },
        hash_3_canon: { hash: 'hash_3_canon', previousblockhash: 'hash_2_canon', nextblockhash: 'hash_4_canon' }
      };

      const res = await blkSync.reconcileReorgAtHeight(
        'Blackcoin',
        4,
        { hash: 'hash_4_canon', previousblockhash: 'hash_3_canon' },
        Object.assign({}, mock.deps, {
          get_blockhash: (h, cb) => cb(canonHashes[h] || null),
          get_block: (h, cb) => cb(canonBlocks[h] || null)
        })
      );

      expect(res.rolledBack).toEqual(2);
      expect(res.rolledBackTxWithVout).toEqual(2);
      expect(res.commonAncestor).toEqual(1);
      expect(res.heightsToReplay).toEqual([2, 3]);
      expect(mock.stores.Orphans.size).toEqual(2);
      expect(mock.stores.Stats.get('Blackcoin').last).toEqual(1);
      expect(getBalance(mock, 'A')).toEqual('100');
      expect(getBalance(mock, 'B')).toEqual('0');
      expect(getBalance(mock, 'C')).toEqual('0');
      expect(getCoinbaseSent(mock)).toEqual('100');
    });

    it('preserves exact gross received/sent on self-transfer recovery mid-Address batch', async function() {
      const mock = createMockStore();
      mock.stores.Stats.set('Blackcoin', { coin: 'Blackcoin', last: 19 });

      const selfSpendBlock = {
        blockindex: 20,
        blockhash: 'hash_20',
        advanceStatsLast: true,
        txEntries: [
          {
            txid: 'tx_self_20',
            vin: [{ addresses: 'AddrSelf', amount: '1000' }],
            vout: [
              { addresses: 'AddrSelf', amount: '400' },
              { addresses: 'AddrOther', amount: '600' }
            ],
            total: '1000',
            blockhash: 'hash_20',
            blockindex: 20
          }
        ]
      };

      try {
        await pendingBlock.applyBlockWithOutbox(selfSpendBlock, Object.assign({}, mock.deps, {
          onBoundary: (name) => {
            if (name === 'mid_apply_address_batch')
              throw new Error('SIMULATED_CRASH');
          }
        }));
      } catch (err) {
        expect(err.message).toEqual('SIMULATED_CRASH');
      }

      await pendingBlock.recoverPendingBlocks(mock.deps);
      const doc = mock.stores.Address.get('AddrSelf');
      expect(new Decimal(doc.received.toString()).toFixed(0)).toEqual('400');
      expect(new Decimal(doc.sent.toString()).toFixed(0)).toEqual('1000');
      expect(new Decimal(doc.balance.toString()).toFixed(0)).toEqual('-600');
      expect(getBalance(mock, 'AddrOther')).toEqual('600');
    });

    it('uses indexed AddressTx -> Tx { txid: $in } lookups during crash recovery (no Tx COLLSCAN)', async function() {
      const mock = createMockStore();
      const recordedTxFilters = [];
      const recordedAtxFilters = [];
      const origTxFind = mock.deps.Tx.find;
      const origAtxFind = mock.deps.AddressTx.find;

      mock.deps.Tx.find = function(filter) {
        recordedTxFilters.push(filter);
        return origTxFind.call(this, filter);
      };
      mock.deps.AddressTx.find = function(filter) {
        recordedAtxFilters.push(filter);
        return origAtxFind.call(this, filter);
      };

      try {
        await pendingBlock.applyBlockWithOutbox(sampleBlock, Object.assign({}, mock.deps, {
          onBoundary: (name) => {
            if (name === 'mid_apply_address_batch')
              throw new Error('CRASH_FOR_INDEX_CHECK');
          }
        }));
      } catch (_) {}

      recordedTxFilters.length = 0;
      recordedAtxFilters.length = 0;

      await pendingBlock.recoverPendingBlocks(mock.deps);

      expect(recordedAtxFilters.length).toBeGreaterThan(0);
      expect(recordedAtxFilters.every((f) => typeof f.a_id === 'string')).toBeTrue();
      expect(recordedTxFilters.length).toBeGreaterThan(0);
      expect(recordedTxFilters.every((f) => f && f.txid && Array.isArray(f.txid.$in) && f.$or === undefined)).toBeTrue();
    });

    it('does not deadlock when bufferWaiters are parked and an earlier height fails RPC', function(done) {
      const mock = createMockStore();
      mock.stores.Stats.set('Blackcoin', { coin: 'Blackcoin', last: 0, txes: 0 });
      let finished = false;
      const guard = setTimeout(() => {
        if (!finished)
          done.fail('update_tx_db deadlocked with parked bufferWaiters');
      }, 2000);

      const blk2 = {
        hash: 'bh_2',
        previousblockhash: 'bh_1',
        time: 2,
        tx: [{ txid: 'tx_2', vin: [{ coinbase: '00' }], vout: [{ value: 1, n: 0, scriptPubKey: { address: 'AddrB', type: 'pubkeyhash' } }] }]
      };

      blkSync.update_tx_db('Blackcoin', 1, 2, 0, 1, 0, (_txes, err) => {
        finished = true;
        clearTimeout(guard);
        expect(err).toBeInstanceOf(Error);
        expect(err.message).toContain('RPC_BOOM_H1');
        done();
      }, Object.assign({}, mock.deps, {
        parallel_tasks: 2,
        maxBufferedBlocks: 1,
        get_blockhash: (h, cb) => cb(`bh_${h}`),
        fetchBlockForSync: (h, cb) => {
          if (h === 'bh_2')
            return cb(null, blk2); // fills buffer (size 1 === maxBufferedBlocks) and parks in bufferWaiters
          setTimeout(() => cb(new Error('RPC_BOOM_H1'), null), 30);
        }
      }));
    });

    it('skips matching existing txs during check_only === 2 without double-counting balances', function(done) {
      const mock = createMockStore();
      mock.stores.Stats.set('Blackcoin', { coin: 'Blackcoin', last: 10, txes: 1 });

      const block = {
        hash: 'hash_10',
        previousblockhash: 'hash_9',
        time: 1700000000,
        tx: [{
          txid: 'tx_10',
          vin: [{ coinbase: '00' }],
          vout: [{ value: 5, n: 0, scriptPubKey: { address: 'AddrA', type: 'pubkeyhash' } }]
        }]
      };

      pendingBlock.applyBlockWithOutbox({
        blockindex: 10,
        blockhash: 'hash_10',
        txEntries: [{
          txid: 'tx_10',
          vin: [{ addresses: 'coinbase', amount: '500000000' }],
          vout: [{ addresses: 'AddrA', amount: '500000000' }],
          total: '500000000',
          blockhash: 'hash_10',
          blockindex: 10
        }]
      }, mock.deps).then(() => {
        blkSync.update_tx_db('Blackcoin', 10, 10, 1, 1, 2, (updatedTxes, err) => {
          expect(err).toBeNull();
          expect(updatedTxes).toEqual(1);
          expect(getBalance(mock, 'AddrA')).toEqual('500000000');
          expect(new Decimal(mock.stores.Address.get('AddrA').received.toString()).toFixed(0)).toEqual('500000000');
          done();
        }, Object.assign({}, mock.deps, {
          get_blockhash: (_h, cb) => cb('hash_10'),
          fetchBlockForSync: (_h, cb) => cb(null, block)
        }));
      });
    });

    it('handles depth-1 same-height reorg and multi-block reorg replay with accurate Stats.txes and Stats.last', async function() {
      const mock = createMockStore();
      mock.stores.Stats.set('Blackcoin', { coin: 'Blackcoin', last: 3, txes: 3 });

      const blk1 = { blockindex: 1, blockhash: 'h1', txEntries: [{ txid: 't1', vin: [{ addresses: 'coinbase', amount: '100' }], vout: [{ addresses: 'A', amount: '100' }], total: '100', blockhash: 'h1', blockindex: 1 }] };
      const blk2o = { blockindex: 2, blockhash: 'h2_orph', txEntries: [{ txid: 't2_orph', vin: [{ addresses: 'coinbase', amount: '100' }], vout: [{ addresses: 'B_old', amount: '100' }], total: '100', blockhash: 'h2_orph', blockindex: 2 }] };
      const blk3o = { blockindex: 3, blockhash: 'h3_orph', txEntries: [{ txid: 't3_orph', vin: [{ addresses: 'coinbase', amount: '100' }], vout: [{ addresses: 'C_old', amount: '100' }], total: '100', blockhash: 'h3_orph', blockindex: 3 }] };

      await pendingBlock.applyBlockWithOutbox(blk1, mock.deps);
      await pendingBlock.applyBlockWithOutbox(blk2o, mock.deps);
      await pendingBlock.applyBlockWithOutbox(blk3o, mock.deps);

      const canonHashes = { 1: 'h1', 2: 'h2_new', 3: 'h3_new', 4: 'h4_new' };
      const canonBlocks = {
        h2_new: { hash: 'h2_new', previousblockhash: 'h1', time: 2, tx: [{ txid: 't2_new', vin: [{ coinbase: '02' }], vout: [{ value: 1, n: 0, scriptPubKey: { address: 'B_new', type: 'pubkeyhash' } }] }] },
        h3_new: { hash: 'h3_new', previousblockhash: 'h2_new', time: 3, tx: [{ txid: 't3_new', vin: [{ coinbase: '03' }], vout: [{ value: 1, n: 0, scriptPubKey: { address: 'C_new', type: 'pubkeyhash' } }] }] },
        h4_new: { hash: 'h4_new', previousblockhash: 'h3_new', time: 4, tx: [{ txid: 't4_new', vin: [{ coinbase: '04' }], vout: [{ value: 1, n: 0, scriptPubKey: { address: 'D_new', type: 'pubkeyhash' } }] }] }
      };

      await new Promise((resolve) => {
        blkSync.update_tx_db('Blackcoin', 3, 4, 3, 1, 0, (updatedTxes, err) => {
          expect(err).toBeNull();
          expect(updatedTxes).toEqual(4);
          expect(mock.stores.Stats.get('Blackcoin').last).toEqual(4);
          expect(mock.stores.Stats.get('Blackcoin').txes).toEqual(4);
          expect(getBalance(mock, 'A')).toEqual('100');
          expect(getBalance(mock, 'B_old')).toEqual('0');
          expect(getBalance(mock, 'C_old')).toEqual('0');
          expect(getBalance(mock, 'B_new')).toEqual('100000000');
          expect(getBalance(mock, 'C_new')).toEqual('100000000');
          expect(getBalance(mock, 'D_new')).toEqual('100000000');
          expect(mock.stores.Tx.has('t2_orph')).toBeFalse();
          expect(mock.stores.Tx.has('t3_orph')).toBeFalse();
          expect(mock.stores.Tx.has('t2_new')).toBeTrue();
          expect(mock.stores.Tx.has('t3_new')).toBeTrue();
          expect(mock.stores.Tx.has('t4_new')).toBeTrue();
          resolve();
        }, Object.assign({}, mock.deps, {
          parallel_tasks: 1,
          get_blockhash: (h, cb) => cb(canonHashes[h] || null),
          fetchBlockForSync: (h, cb) => cb(null, canonBlocks[h] || null),
          get_block: (h, cb) => cb(canonBlocks[h] || null)
        }));
      });
    });

    it('bounds readyBuffer size and propagates final Stats.updateOne error', function(done) {
      const mock = createMockStore();
      mock.stores.Stats.set('Blackcoin', { coin: 'Blackcoin', last: 0, txes: 0 });
      let maxObservedBuffer = 0;

      const origUpdateOne = mock.deps.Stats.updateOne;
      mock.deps.Stats.updateOne = (filter, update, opts) => {
        if (update.$set && update.$set.last === 6)
          return Promise.reject(new Error('FINAL_STATS_WRITE_FAIL'));
        return origUpdateOne(filter, update, opts);
      };

      const blocks = {};
      for (let h = 1; h <= 6; h++) {
        blocks[`bh_${h}`] = {
          hash: `bh_${h}`,
          previousblockhash: h === 1 ? 'gen' : `bh_${h - 1}`,
          time: h,
          tx: [{ txid: `tx_${h}`, vin: [{ coinbase: '00' }], vout: [{ value: 1, n: 0, scriptPubKey: { address: 'AddrB', type: 'pubkeyhash' } }] }]
        };
      }

      blkSync.update_tx_db('Blackcoin', 1, 6, 0, 1, 0, (_txes, err) => {
        expect(maxObservedBuffer).toBeLessThanOrEqual(2);
        expect(err).toBeInstanceOf(Error);
        expect(err.message).toEqual('FINAL_STATS_WRITE_FAIL');
        done();
      }, Object.assign({}, mock.deps, {
        parallel_tasks: 4,
        maxBufferedBlocks: 2,
        onBufferUpdate: (sz) => { if (sz > maxObservedBuffer) maxObservedBuffer = sz; },
        get_blockhash: (h, cb) => cb(`bh_${h}`),
        fetchBlockForSync: (h, cb) => setTimeout(() => cb(null, blocks[h]), h === 1 ? 15 : 1),
        get_block: (h, cb) => cb(blocks[h])
      }));
    });

    it('aborts save_tx without writing Tx/Address when prepare_vin returns an error', function(done) {
      const origGetRaw = explorer.get_rawtransaction;
      const origPrepVin = explorer.prepare_vin;
      const origPrepVout = explorer.prepare_vout;
      let voutCalled = false;

      explorer.get_rawtransaction = (_txid, cb) => cb({ txid: 'bad_tx', blockhash: 'blk1', vout: [] });
      explorer.prepare_vin = (_tx, cb) => cb([], null, new Error('PREVOUT_MISSING'));
      explorer.prepare_vout = () => { voutCalled = true; };

      blkSync.save_tx('bad_tx', 1, { hash: 'blk1' }, (err, hasVout, doc) => {
        explorer.get_rawtransaction = origGetRaw;
        explorer.prepare_vin = origPrepVin;
        explorer.prepare_vout = origPrepVout;
        expect(err).toBeInstanceOf(Error);
        expect(err.message).toEqual('PREVOUT_MISSING');
        expect(hasVout).toBeFalse();
        expect(doc).toBeNull();
        expect(voutCalled).toBeFalse();
        done();
      });
    });
  });

  describe('inline prevouts (getblock v3), PoS coinstake accounting, and fail-fast prevouts', function() {
    it('decodes real Blackcoin More PoS coinstake inline with zero extra RPC calls', function(done) {
      const origGetRaw = explorer.get_rawtransaction_with_meta;
      let rawCalls = 0;
      explorer.get_rawtransaction_with_meta = () => { rawCalls++; };

      // Real mainnet coinstake tx 8c56c1eb934a6e41b61590a3d16146eddc5455a4fe46418726f67d355429f05e
      const realCoinstake = {
        txid: '8c56c1eb934a6e41b61590a3d16146eddc5455a4fe46418726f67d355429f05e',
        blockhash: '0000000000000000000000000000000000000000000000000000000000000099',
        time: 1700000000,
        vin: [{
          txid: 'e227283a212d6d9e1ca7f62d9386a31e984463f75e6f01bf6c65450e31201fb1',
          vout: 1,
          prevout: {
            generated: false,
            height: 5868493,
            value: 828.07,
            scriptPubKey: {
              address: 'B5Cfafo3djAi38gCsE2cB564JP6HKJBcHi',
              type: 'pubkey'
            }
          }
        }],
        vout: [
          { value: 0, n: 0, scriptPubKey: { asm: '', hex: '', address: '', type: 'nonstandard' } },
          { value: 829.42, n: 1, scriptPubKey: { address: 'B5Cfafo3djAi38gCsE2cB564JP6HKJBcHi', type: 'pubkey' } }
        ]
      };

      explorer.prepare_vin(realCoinstake, (vin, txTypeVin, err) => {
        explorer.get_rawtransaction_with_meta = origGetRaw;
        expect(err).toBeNull();
        expect(rawCalls).toEqual(0);
        explorer.prepare_vout(realCoinstake.vout, realCoinstake.txid, vin, [], (vout, nvin, txTypeVout) => {
          expect(txTypeVout).toEqual('pos');
          expect(nvin.length).toEqual(0);
          expect(vout.length).toEqual(1);
          expect(vout[0].addresses).toEqual('B5Cfafo3djAi38gCsE2cB564JP6HKJBcHi');
          expect(vout[0].amount.toFixed(0)).toEqual('135000000'); // +1.35 BLK reward
          done();
        });
      });
    });

    it('never produces negative vout.amount on split PoS coinstakes and tags cold stakes as pos', function(done) {
      const splitCoinstake = {
        txid: 'split_pos_tx',
        vin: [{
          txid: 'prev_tx',
          vout: 0,
          prevout: { value: 1000, scriptPubKey: { address: 'StakerA', type: 'pubkeyhash' } }
        }],
        vout: [
          { value: 0, n: 0, scriptPubKey: { asm: '', hex: '', type: 'nonstandard' } },
          { value: 500.5, n: 1, scriptPubKey: { address: 'StakerA', type: 'pubkeyhash' } },
          { value: 500.5, n: 2, scriptPubKey: { address: 'StakerB', type: 'pubkeyhash' } }
        ]
      };

      explorer.prepare_vin(splitCoinstake, (vin) => {
        explorer.prepare_vout(splitCoinstake.vout, splitCoinstake.txid, vin, [], (vout, nvin, txType) => {
          expect(txType).toEqual('pos');
          expect(nvin.length).toEqual(1);
          expect(vout.every((o) => o.amount.gt(0))).toBeTrue();
          done();
        });
      });
    });

    it('fails fast with an operator error on permanent -5 prevout RPC error', function(done) {
      const origGetRaw = explorer.get_rawtransaction_with_meta;
      explorer.get_rawtransaction_with_meta = (_txid, cb) => {
        const err = new Error('No such mempool or blockchain transaction');
        err.code = -5;
        cb(err, null);
      };

      const txNoPrevout = {
        txid: 'missing_prev_tx',
        vin: [{ txid: 'pruned_txid', vout: 0 }],
        vout: [{ value: 1, n: 0, scriptPubKey: { address: 'AddrX', type: 'pubkeyhash' } }]
      };

      explorer.prepare_vin(txNoPrevout, (_vin, _t, err) => {
        explorer.get_rawtransaction_with_meta = origGetRaw;
        expect(err).toBeInstanceOf(Error);
        expect(err.code).toEqual('PREVOUT_UNAVAILABLE');
        expect(err.message).toContain('txindex=1');
        done();
      });
    });
  });

  describe('model indexes, write_batch_with_retries, and locale JSONC parsing', function() {
    it('defines clean non-duplicate Tx index, function-ref Peers default, and PendingBlock unique index', function() {
      const txIndexes = TxModel.schema.indexes();
      expect(txIndexes.some(([fields]) => fields.blockindex === -1 && fields.total === -1)).toBeTrue();
      expect(PeersModel.schema.path('createdAt').defaultValue).toBe(Date.now);
      const pbIndexes = PendingBlockModel.schema.indexes();
      expect(pbIndexes.some(([f, opts]) => f.blockindex === 1 && f.blockhash === 1 && f.direction === 1 && opts && opts.unique === true)).toBeTrue();
    });

    it('propagates connection-level errors from write_batch_with_retries', function(done) {
      const fakeCol = {
        collection: { collectionName: 'addresses' },
        bulkWrite: () => Promise.reject(new Error('ECONNRESET mongo'))
      };
      blkSync.write_batch_with_retries(fakeCol, [{ updateOne: { filter: { a_id: 'A' }, update: {} } }], 0, (err) => {
        expect(err).toBeInstanceOf(Error);
        expect(err.message).toContain('ECONNRESET mongo');
        done();
      });
    });

    it('strips multiple trailing commas safely in lib/locale.js without corrupting string values', function() {
      const locale = require('../lib/locale');
      const tmpRel = 'tmp/test-locale-' + Date.now() + '.json';
      const tmpAbs = path.join(__dirname, '..', tmpRel);
      fs.mkdirSync(path.dirname(tmpAbs), { recursive: true });
      fs.writeFileSync(tmpAbs, '{\n  // comment\n  "difficulty": "Diff,}",\n  "network": "Net",\n}\n', 'utf8');
      const origDiff = locale.localization.difficulty;
      const origNet = locale.localization.network;
      try {
        locale.reloadLocale(tmpRel);
        expect(locale.localization.difficulty).toEqual('Diff,}');
        expect(locale.localization.network).toEqual('Net');
      } finally {
        locale.localization.difficulty = origDiff;
        locale.localization.network = origNet;
        fs.unlinkSync(tmpAbs);
      }
    });
  });
});
