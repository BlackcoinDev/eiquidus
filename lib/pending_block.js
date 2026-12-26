const mongoose = require('mongoose');
const Decimal = require('decimal.js');
const PendingBlock = require('../models/pendingblock');
const Tx = require('../models/tx');
const Address = require('../models/address');
const AddressTx = require('../models/addresstx');
const Stats = require('../models/stats');

function toDecimal128(val) {
  if (val != null && typeof val === 'object' && val._bsontype === 'Decimal128')
    return val;
  const dec = new Decimal(val == null ? '0' : val.toString());
  return mongoose.Types.Decimal128.fromString(dec.toFixed(0));
}

function getDefaultDeps(overrides) {
  const o = overrides || {};
  return {
    PendingBlock: o.PendingBlock || PendingBlock,
    Tx: o.Tx || Tx,
    Address: o.Address || Address,
    AddressTx: o.AddressTx || AddressTx,
    Stats: o.Stats || Stats,
    coin: o.coin || null,
    onBoundary: (typeof o.onBoundary === 'function') ? o.onBoundary : null
  };
}

function checkBoundary(deps, name) {
  if (deps.onBoundary)
    deps.onBoundary(name);
}

// Recompute exact gross received/sent and balance for one address using indexed lookups:
//   1. Fetch the address's txids from indexed AddressTx ({ a_id: 1 }).
//   2. Fetch those Tx docs in batches via unique-indexed Tx ({ txid: { $in: batch } }).
// Never scans Tx on unindexed vin.addresses/vout.addresses, while still preserving exact gross
// received/sent totals for self-transfers and change outputs.
async function reconcileAddressFromTxLedger(a_id, deps) {
  const addressTxRows = await deps.AddressTx.find({ a_id });
  const txidSet = new Set();
  for (let i = 0; i < addressTxRows.length; i++) {
    if (addressTxRows[i] && addressTxRows[i].txid)
      txidSet.add(addressTxRows[i].txid);
  }
  const txids = Array.from(txidSet);

  let received = new Decimal('0');
  let sent = new Decimal('0');
  const TX_BATCH_SIZE = 500;

  for (let offset = 0; offset < txids.length; offset += TX_BATCH_SIZE) {
    const batch = txids.slice(offset, offset + TX_BATCH_SIZE);
    const txDocs = await deps.Tx.find({ txid: { $in: batch } });

    for (let i = 0; i < txDocs.length; i++) {
      const tx = txDocs[i];
      if (!tx)
        continue;

      const vinList = Array.isArray(tx.vin) ? tx.vin : [];
      for (let v = 0; v < vinList.length; v++) {
        const inp = vinList[v];
        if (!inp)
          continue;
        const addr = Array.isArray(inp.addresses) ? inp.addresses[0] : inp.addresses;
        if (addr === a_id)
          sent = sent.add(new Decimal(inp.amount == null ? '0' : inp.amount.toString()));
      }

      const voutList = Array.isArray(tx.vout) ? tx.vout : [];
      for (let v = 0; v < voutList.length; v++) {
        const out = voutList[v];
        if (!out)
          continue;
        const addr = Array.isArray(out.addresses) ? out.addresses[0] : out.addresses;
        if (addr === a_id)
          received = received.add(new Decimal(out.amount == null ? '0' : out.amount.toString()));
      }
    }
  }

  const balance = received.sub(sent);

  await deps.Address.updateOne(
    { a_id },
    {
      $setOnInsert: { a_id },
      $set: {
        received: toDecimal128(received),
        sent: toDecimal128(sent),
        balance: toDecimal128(balance)
      }
    },
    { upsert: true }
  );
}

// Compute deterministic per-(a_id, txid) net AddressTx ops and per-a_id Address deltas for a block's txs
function buildBlockLedgerOps(txEntries, blockindex) {
  const addressTxMap = new Map();
  const addressDeltaMap = new Map();
  const txDocs = [];
  let coinbaseDelta = new Decimal('0');

  for (let i = 0; i < txEntries.length; i++) {
    const tx = txEntries[i];
    if (!tx)
      continue;

    const txDoc = Object.assign({}, tx, {
      blockindex,
      total: new Decimal(tx.total == null ? '0' : tx.total.toString()).toFixed(0)
    });
    txDocs.push(txDoc);

    const txNetMap = new Map();
    const vinList = Array.isArray(tx.vin) ? tx.vin : [];
    const voutList = Array.isArray(tx.vout) ? tx.vout : [];

    for (let v = 0; v < vinList.length; v++) {
      const inp = vinList[v];
      const addr = Array.isArray(inp.addresses) ? inp.addresses[0] : inp.addresses;
      if (!addr)
        continue;
      const amt = new Decimal(inp.amount == null ? '0' : inp.amount.toString());

      if (addr === 'coinbase') {
        coinbaseDelta = coinbaseDelta.add(amt);
        continue;
      }

      const prevDelta = addressDeltaMap.get(addr) || {
        a_id: addr,
        received: new Decimal('0'),
        sent: new Decimal('0'),
        balance: new Decimal('0')
      };
      prevDelta.sent = prevDelta.sent.add(amt);
      prevDelta.balance = prevDelta.balance.sub(amt);
      addressDeltaMap.set(addr, prevDelta);

      const prevNet = txNetMap.get(addr) || new Decimal('0');
      txNetMap.set(addr, prevNet.sub(amt));
    }

    for (let v = 0; v < voutList.length; v++) {
      const out = voutList[v];
      const addr = Array.isArray(out.addresses) ? out.addresses[0] : out.addresses;
      if (!addr)
        continue;
      const amt = new Decimal(out.amount == null ? '0' : out.amount.toString());

      const prevDelta = addressDeltaMap.get(addr) || {
        a_id: addr,
        received: new Decimal('0'),
        sent: new Decimal('0'),
        balance: new Decimal('0')
      };
      prevDelta.received = prevDelta.received.add(amt);
      prevDelta.balance = prevDelta.balance.add(amt);
      addressDeltaMap.set(addr, prevDelta);

      const prevNet = txNetMap.get(addr) || new Decimal('0');
      txNetMap.set(addr, prevNet.add(amt));
    }

    for (const [addr, netAmt] of txNetMap.entries()) {
      addressTxMap.set(`${addr}::${tx.txid}`, {
        a_id: addr,
        txid: tx.txid,
        blockindex,
        amount: netAmt.toFixed(0)
      });
    }
  }

  const addressDeltas = Array.from(addressDeltaMap.values()).map((d) => ({
    a_id: d.a_id,
    received: d.received.toFixed(0),
    sent: d.sent.toFixed(0),
    balance: d.balance.toFixed(0)
  }));

  const affectedAddresses = Array.from(addressDeltaMap.keys()).sort();

  return {
    txDocs,
    addressTxOps: Array.from(addressTxMap.values()),
    addressDeltas,
    affectedAddresses,
    coinbaseDelta: coinbaseDelta.toFixed(0)
  };
}

async function applyTxAndAddressTxUpserts(marker, deps) {
  const txDocs = Array.isArray(marker.tx_docs) ? marker.tx_docs : [];
  if (txDocs.length > 0) {
    const txOps = txDocs.map((doc) => {
      const clean = Object.assign({}, doc);
      delete clean._id;
      clean.total = toDecimal128(clean.total);
      return {
        updateOne: {
          filter: { txid: clean.txid },
          update: { $set: clean },
          upsert: true
        }
      };
    });
    await deps.Tx.bulkWrite(txOps, { ordered: false, writeConcern: { w: 1 } });
  }

  const addressTxOps = Array.isArray(marker.address_tx_ops) ? marker.address_tx_ops : [];
  if (addressTxOps.length > 0) {
    const atxOps = addressTxOps.map((op) => ({
      updateOne: {
        filter: { a_id: op.a_id, txid: op.txid },
        update: {
          // Idempotent $set ensures replay after a crash can never double-apply
          $set: {
            a_id: op.a_id,
            txid: op.txid,
            blockindex: op.blockindex,
            amount: toDecimal128(op.amount)
          }
        },
        upsert: true
      }
    }));
    await deps.AddressTx.bulkWrite(atxOps, { ordered: false, writeConcern: { w: 1 } });
  }
}

async function applyAddressDeltas(marker, sign, deps) {
  const deltas = Array.isArray(marker.address_deltas) ? marker.address_deltas : [];
  const mult = sign < 0 ? -1 : 1;

  for (let i = 0; i < deltas.length; i++) {
    const d = deltas[i];
    const rec = new Decimal(d.received || '0').mul(mult);
    const snt = new Decimal(d.sent || '0').mul(mult);
    const bal = new Decimal(d.balance || '0').mul(mult);

    await deps.Address.updateOne(
      { a_id: d.a_id },
      {
        $setOnInsert: { a_id: d.a_id },
        $inc: {
          received: toDecimal128(rec),
          sent: toDecimal128(snt),
          balance: toDecimal128(bal)
        }
      },
      { upsert: true }
    );

    if (i === 0)
      checkBoundary(deps, mult > 0 ? 'mid_apply_address_batch' : 'mid_revert_address_batch');
  }

  const coinbaseDelta = new Decimal(marker.coinbase_delta || '0').mul(mult);
  if (!coinbaseDelta.isZero()) {
    await deps.Address.updateOne(
      { a_id: 'coinbase' },
      {
        $setOnInsert: { a_id: 'coinbase', received: toDecimal128(0), balance: toDecimal128(0) },
        $inc: { sent: toDecimal128(coinbaseDelta) }
      },
      { upsert: true }
    );
  }
}

async function deleteMarker(marker, deps) {
  await deps.PendingBlock.deleteOne({
    blockindex: marker.blockindex,
    blockhash: marker.blockhash,
    direction: marker.direction
  });
}

async function advanceStatsLastIfHigher(blockindex, deps) {
  if (!deps.coin)
    return;
  const stats = await deps.Stats.findOne({ coin: deps.coin });
  if (!stats)
    return;
  const currentLast = (typeof stats.last === 'number') ? stats.last : 0;
  if (blockindex > currentLast) {
    await deps.Stats.updateOne({ coin: deps.coin }, { $set: { last: blockindex } });
  }
}

async function applyBlockWithOutbox(blockInput, overrideDeps) {
  const deps = getDefaultDeps(overrideDeps);
  const blockindex = blockInput.blockindex;
  const blockhash = String(blockInput.blockhash || '').toLowerCase();
  const advanceStatsLast = Boolean(blockInput.advanceStatsLast);

  const ledger = buildBlockLedgerOps(blockInput.txEntries || [], blockindex);
  const cbDoc = await deps.Address.findOne({ a_id: 'coinbase' });
  const coinbaseBeforeSent = (cbDoc && cbDoc.sent != null) ? new Decimal(cbDoc.sent.toString()).toFixed(0) : '0';

  const marker = {
    blockindex,
    blockhash,
    direction: 'apply',
    state: 'staged',
    tx_docs: ledger.txDocs,
    txids: ledger.txDocs.map((t) => t.txid),
    address_tx_ops: ledger.addressTxOps,
    address_deltas: ledger.addressDeltas,
    affected_addresses: ledger.affectedAddresses,
    coinbase_before_sent: coinbaseBeforeSent,
    coinbase_delta: ledger.coinbaseDelta,
    advance_stats_last: advanceStatsLast,
    created_at: new Date()
  };

  // Step 1: persist staged marker before touching Tx / AddressTx / Address
  await deps.PendingBlock.updateOne(
    { blockindex, blockhash, direction: 'apply' },
    { $set: marker },
    { upsert: true }
  );
  checkBoundary(deps, 'after_staged');

  // Step 2: idempotent Tx & AddressTx upserts
  await applyTxAndAddressTxUpserts(marker, deps);
  checkBoundary(deps, 'after_tx_writes');

  // Step 3: transition state before touching Address
  marker.state = 'applying_addresses';
  await deps.PendingBlock.updateOne(
    { blockindex, blockhash, direction: 'apply' },
    { $set: { state: 'applying_addresses' } }
  );

  // Step 4: apply O(1) Address $inc deltas
  await applyAddressDeltas(marker, 1, deps);
  checkBoundary(deps, 'after_address_writes');

  // Step 5: advance Stats.last (if requested) and delete marker
  if (advanceStatsLast)
    await advanceStatsLastIfHigher(blockindex, deps);
  await deleteMarker(marker, deps);

  return {
    txCount: ledger.txDocs.length,
    txWithVoutCount: ledger.txDocs.filter((t) => Array.isArray(t.vout) && t.vout.length > 0).length
  };
}

async function rollbackBlockWithOutbox(blockInput, overrideDeps) {
  const deps = getDefaultDeps(overrideDeps);
  const blockindex = blockInput.blockindex;
  const blockhash = String(blockInput.blockhash || '').toLowerCase();
  const txids = Array.isArray(blockInput.txids) ? blockInput.txids : [];

  const ledger = buildBlockLedgerOps(blockInput.txDocs || [], blockindex);
  const cbDoc = await deps.Address.findOne({ a_id: 'coinbase' });
  const coinbaseBeforeSent = (cbDoc && cbDoc.sent != null) ? new Decimal(cbDoc.sent.toString()).toFixed(0) : '0';

  const marker = {
    blockindex,
    blockhash,
    direction: 'rollback',
    state: 'staged',
    tx_docs: [],
    txids,
    address_tx_ops: [],
    address_deltas: ledger.addressDeltas,
    affected_addresses: ledger.affectedAddresses,
    coinbase_before_sent: coinbaseBeforeSent,
    coinbase_delta: ledger.coinbaseDelta,
    advance_stats_last: false,
    created_at: new Date()
  };

  // Step 1: write staged rollback marker
  await deps.PendingBlock.updateOne(
    { blockindex, blockhash, direction: 'rollback' },
    { $set: marker },
    { upsert: true }
  );
  checkBoundary(deps, 'after_rollback_staged');

  // Step 2: idempotent scoped deletes on Tx and AddressTx
  if (txids.length > 0) {
    await deps.Tx.deleteMany({ txid: { $in: txids }, blockindex });
    await deps.AddressTx.deleteMany({ txid: { $in: txids }, blockindex });
  }
  checkBoundary(deps, 'after_rollback_deletes');

  // Step 3: transition state before reverting Address balances
  marker.state = 'reverting_addresses';
  await deps.PendingBlock.updateOne(
    { blockindex, blockhash, direction: 'rollback' },
    { $set: { state: 'reverting_addresses' } }
  );

  // Step 4: apply negated Address deltas
  await applyAddressDeltas(marker, -1, deps);
  checkBoundary(deps, 'after_rollback_addresses');

  // Step 5: delete marker
  await deleteMarker(marker, deps);
}

async function recoverPendingBlocks(overrideDeps) {
  const deps = getDefaultDeps(overrideDeps);
  const pending = await deps.PendingBlock.find({}).sort({ created_at: 1, blockindex: 1 });
  let recoveredCount = 0;

  for (let i = 0; i < pending.length; i++) {
    const marker = pending[i];
    if (marker.direction === 'apply') {
      // Idempotently ensure Tx & AddressTx are present
      await applyTxAndAddressTxUpserts(marker, deps);

      if (marker.state === 'staged') {
        // Address was never touched before crash -> apply normal deltas
        await deps.PendingBlock.updateOne(
          { blockindex: marker.blockindex, blockhash: marker.blockhash, direction: 'apply' },
          { $set: { state: 'applying_addresses' } }
        );
        await applyAddressDeltas(marker, 1, deps);
      } else {
        // Crash occurred mid-address batch -> deterministically reconcile gross received/sent/balance from Tx via $set
        const affected = Array.isArray(marker.affected_addresses) ? marker.affected_addresses : [];
        for (let a = 0; a < affected.length; a++)
          await reconcileAddressFromTxLedger(affected[a], deps);

        const cbDelta = new Decimal(marker.coinbase_delta || '0');
        if (!cbDelta.isZero()) {
          const targetCbSent = new Decimal(marker.coinbase_before_sent || '0').add(cbDelta);
          await deps.Address.updateOne(
            { a_id: 'coinbase' },
            {
              $setOnInsert: { a_id: 'coinbase', received: toDecimal128(0), balance: toDecimal128(0) },
              $set: { sent: toDecimal128(targetCbSent) }
            },
            { upsert: true }
          );
        }
      }

      if (marker.advance_stats_last)
        await advanceStatsLastIfHigher(marker.blockindex, deps);
    } else if (marker.direction === 'rollback') {
      const txids = Array.isArray(marker.txids) ? marker.txids : [];
      if (txids.length > 0) {
        await deps.Tx.deleteMany({ txid: { $in: txids }, blockindex: marker.blockindex });
        await deps.AddressTx.deleteMany({ txid: { $in: txids }, blockindex: marker.blockindex });
      }

      if (marker.state === 'staged') {
        await deps.PendingBlock.updateOne(
          { blockindex: marker.blockindex, blockhash: marker.blockhash, direction: 'rollback' },
          { $set: { state: 'reverting_addresses' } }
        );
        await applyAddressDeltas(marker, -1, deps);
      } else {
        const affected = Array.isArray(marker.affected_addresses) ? marker.affected_addresses : [];
        for (let a = 0; a < affected.length; a++)
          await reconcileAddressFromTxLedger(affected[a], deps);

        const cbDelta = new Decimal(marker.coinbase_delta || '0');
        if (!cbDelta.isZero()) {
          const targetCbSent = Decimal.max(0, new Decimal(marker.coinbase_before_sent || '0').sub(cbDelta));
          await deps.Address.updateOne(
            { a_id: 'coinbase' },
            {
              $setOnInsert: { a_id: 'coinbase', received: toDecimal128(0), balance: toDecimal128(0) },
              $set: { sent: toDecimal128(targetCbSent) }
            },
            { upsert: true }
          );
        }
      }
    }

    await deleteMarker(marker, deps);
    recoveredCount++;
  }

  return recoveredCount;
}

module.exports = {
  buildBlockLedgerOps,
  reconcileAddressFromTxLedger,
  reconcileAddressFromAddressTx: reconcileAddressFromTxLedger,
  applyBlockWithOutbox,
  rollbackBlockWithOutbox,
  recoverPendingBlocks
};
