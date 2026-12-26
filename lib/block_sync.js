const Stats = require('../models/stats');
const Tx = require('../models/tx');
const Address = require('../models/address');
const AddressTx = require('../models/addresstx');
const Orphans = require('../models/orphans');
const lib = require('./explorer');
const pendingBlock = require('./pending_block');
const settings = require('../lib/settings');
const async = require('async');
const mongoose = require('mongoose');
const Decimal = require('decimal.js');
let stopSync = false;
let stackSizeErrorId = null;

function check_delete_tx(tx, block_height, timeout, cb) {
  // check if the tx object exists and does not match the current block height
  if (tx && tx.blockindex != block_height) {
    // the transaction exists but does not match the correct block height, therefore it should be deleted
    module.exports.delete_and_cleanup_tx(tx.txid, tx.blockindex, timeout, function(updated_tx_count) {
      // finished removing the transaction
      return cb(updated_tx_count, true);
    });
  } else {
    // tx dosn't exist or block heights match so nothing to do
    return cb(0, false);
  }
}

function delete_tx(txid, block_height, cb) {
  // delete the tx from the local database
  Tx.deleteOne({txid: txid, blockindex: block_height}).then((tx_result) => {
    return cb(null, tx_result);
  }).catch((err) => {
    return cb(err, null);
  });
}

function fix_address_data(address_data, cb) {
  const amount = new Decimal(address_data.amount.toString());
  let addr_inc = {};

  // determine how to fix the address balances
  if (address_data.a_id == 'coinbase')
    addr_inc.sent = mongoose.Types.Decimal128.fromString(amount.negated().toString());
  else if (amount.lt(0)) {
    // vin
    addr_inc.sent = mongoose.Types.Decimal128.fromString(amount.toString());
    addr_inc.balance = mongoose.Types.Decimal128.fromString(amount.negated().toString());
  } else {
    // vout
    addr_inc.received = mongoose.Types.Decimal128.fromString(amount.negated().toString());
    addr_inc.balance = mongoose.Types.Decimal128.fromString(amount.negated().toString());
  }

  // reverse the amount from the running totals in the Address collection for the current address
  Address.findOneAndUpdate({a_id: address_data.a_id}, {
    $inc: addr_inc
  }, {
    upsert: false
  }).then((return_address) => {
    // finished fixing the address balance data 
    return cb();
  }).catch((err) => {
    console.log(err);
    return cb();
  });
}

function hex_to_ascii(hex) {
  let str = '';
  let allPrintable = true;

  for (let i = 0; i < hex.length; i += 2) {
    const byte = parseInt(hex.substr(i, 2), 16);
    const char = String.fromCharCode(byte);
    str += char;
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0A && byte !== 0x0D) allPrintable = false;
    if (byte > 0x7E) allPrintable = false;
  }

  return allPrintable ? str : hex;
}

function update_addresses(addresses, blockheight, txid, cb) {
  const bulkAddresses = addresses.map((address) => ({
    updateOne: {
      filter: { a_id: address.hash },
      update: {
        $setOnInsert: { a_id: address.hash },
        $inc: {
          sent: mongoose.Types.Decimal128.fromString(address.sent.toString()),
          balance: mongoose.Types.Decimal128.fromString(address.balance.toString()),
          received: mongoose.Types.Decimal128.fromString(address.received.toString())
        }
      },
      upsert: true
    }
  }));

  const bulkAddressTxes = addresses
    .filter((address) => address.hash !== 'coinbase')
    .map((address) => {
      // amount is Decimal.js; apply sign before converting
      const signedAmount = (address.type === 'vin')
        ? address.amount.negated()
        : address.amount;

      return {
        updateOne: {
          filter: { a_id: address.hash, txid: txid },
          update: {
            $setOnInsert: { a_id: address.hash, blockindex: blockheight, txid: txid },
            $inc: { amount: mongoose.Types.Decimal128.fromString(signedAmount.toString()) }
          },
          upsert: true
        }
      };
    });

  try {
    let completed = 0;
    let errorCalled = false;

    // callback to run when one of the 2 table writes is complete
    function onDone(err) {
      // check if the previous process already returned an error
      if (errorCalled) {
        // stop if there was already an error
        return;
      } else {
        // check if there was an error
        if (err) {
          // ensure the next data set knows there was already an error
          errorCalled = true;

          // return the error
          return cb(err);
        }

        // increment the completed counter
        completed += 1;

        // check if both data sets completed
        if (completed === 2) {
          // finished updating address data
          return cb();
        }
      }
    }

    // start processing both sets of data in parallel
    processInBatches(Address, bulkAddresses, onDone);
    processInBatches(AddressTx, bulkAddressTxes, onDone);
  } catch (err) {
    return cb(err);
  }
}

function processInBatches(collection, data, cb) {
  const batch_size = settings.sync.batch_size;
  let index = 0;

  function processNextBatch() {
    // check if all records were saved
    if (index >= data.length) {
      // all records were saved
      return cb();
    }

    // get the next batch of data
    const batch = data.slice(index, index + batch_size);

    // increment the index by the batch size
    index += batch_size;

    // save the batch to the database with retries enabled
    write_batch_with_retries(collection, batch, 0, processNextBatch);
  }

  // start processing records
  processNextBatch();
}

// maximum number of retry attempts for failed bulk writes before giving up and logging the errors
const bulk_write_retry_attempts = 10;
const bulk_write_retry_delay_ms = 100;

// saves a single batch of records to the database and retries any records that failed to save.
//
// this is critical for address bookkeeping: when multiple sync threads process txes in parallel
// (settings.sync.block_parallel_tasks > 1) and upsert the SAME newly created address document at
// the same time, one of the upserts will win the insert race and the others will fail with a
// duplicate key (E11000) error. for example, when a new address receives coins and then spends
// them in the same block, the received amount is incremented by one upsert while the sent/balance
// amounts are incremented by the other. if the losing upsert (and its $inc values) was silently
// discarded, the address totals would permanently drift from reality (this is exactly what was
// happening before).
//
// a retry of a failed upsert will now find the document that the winner already created and apply
// the previously dropped $inc values as a normal update which resolves the race.
function write_batch_with_retries(collection, batch, attempt, cb) {
  // always use acknowledged (w:1) writes for these records.
  collection.bulkWrite(batch, { ordered: false, writeConcern: { w: 1 } }).then(() => {
    return cb(null);
  }).catch((err) => {
    const writeErrors = (err && Array.isArray(err.writeErrors)) ? err.writeErrors : [];

    // connection-level errors (no writeErrors) must be propagated so caller aborts/retries the block
    if (writeErrors.length === 0) {
      console.error(err);
      return cb(err || new Error('bulkWrite failed'));
    }

    const failed_ops = writeErrors.map((writeErr) => batch[writeErr.index]).filter((op) => op != null);

    if (attempt + 1 >= bulk_write_retry_attempts) {
      const failed_ids = failed_ops.slice(0, 5).map((op) => {
        const filter = (op.updateOne && op.updateOne.filter) || (op.updateMany && op.updateMany.filter) || (op.deleteOne && op.deleteOne.filter) || (op.deleteMany && op.deleteMany.filter) || {};
        if (filter.a_id != null)
          return filter.a_id;
        if (filter.txid != null)
          return filter.txid;
        if (filter._id != null)
          return filter._id.toString();
        return JSON.stringify(filter);
      });

      const exhaustedErr = new Error(`Failed to save ${writeErrors.length} of ${batch.length} record(s) to the ${collection.collection.collectionName} collection after ${attempt + 1} attempt(s): ${writeErrors[0].errmsg || writeErrors[0].code} (records: ${failed_ids.join(', ')}${failed_ops.length > 5 ? ', ...' : ''})`);
      console.error(exhaustedErr.message);
      return cb(exhaustedErr);
    }

    setTimeout(function() {
      write_batch_with_retries(collection, failed_ops, attempt + 1, cb);
    }, bulk_write_retry_delay_ms * (attempt + 1));
  });
}

function finalize_update_tx_db(coin, check_only, end, txes, abortedErr, cb, statsModel) {
  const targetStats = statsModel || Stats;
  let statUpdateObject = {};

  // Never advance Stats.last on check/fix modes, aborts, stack-size errors, or sync errors
  if (stopSync || stackSizeErrorId || abortedErr || check_only != 0) {
    statUpdateObject.txes = txes;
  } else {
    statUpdateObject = {
      txes: txes,
      last: end
    };
  }

  targetStats.updateOne({ coin: coin }, { $set: statUpdateObject }).then(() => {
    return cb(abortedErr || null);
  }).catch((err) => {
    console.error(err);
    return cb(abortedErr || err);
  });
}

// Decode a single tx object (either inline from getblock v3 or fetched via getrawtransaction) into a plain Tx entry
function decodeTxObject(tx, blockheight, block, cb) {
  const txid = tx && tx.txid;
  if (!tx || !txid)
    return cb(new Error('Invalid or missing tx object'), false, null);

  lib.prepare_vin(tx, function(vin, tx_type_vin, vinErr) {
    if (vinErr)
      return cb(vinErr, false, null);

    const vhidden = (!settings.blockchain_specific.zksnarks.enabled || typeof tx.vjoinsplit === 'undefined' || tx.vjoinsplit == null) ? [] : tx.vjoinsplit;
    lib.prepare_vout(tx.vout, txid, vin, vhidden, function(vout, nvin, tx_type_vout) {
      if (vout == null) {
        const customError = new Error(tx_type_vout);
        customError.code = tx_type_vout;
        return cb(customError, false, null);
      }

      const total = lib.calculate_total(vout);
      let op_return = null;
      let algo = null;

      if (settings.transaction_page.show_op_return && Array.isArray(tx.vout)) {
        tx.vout.forEach(function(vout_data) {
          if (vout_data.scriptPubKey != null && vout_data.scriptPubKey.asm != null && vout_data.scriptPubKey.asm.indexOf('OP_RETURN') > -1) {
            op_return = hex_to_ascii(vout_data.scriptPubKey.asm.replace('OP_RETURN', '').trim());
          }
        });
      }

      if (settings.block_page.multi_algorithm.show_algo && block) {
        algo = block[settings.block_page.multi_algorithm.key_name];
      }

      const txEntry = {
        txid: tx.txid,
        vin: (vin == null || vin.length == 0 ? [] : nvin),
        vout: vout,
        total: total.toFixed(0),
        timestamp: (tx.time != null ? tx.time : (block && block.time != null ? block.time : 0)),
        blockhash: (tx.blockhash || (block && block.hash) || ''),
        blockindex: blockheight,
        tx_type: (tx_type_vout == null ? tx_type_vin : tx_type_vout),
        op_return: op_return,
        algo: algo
      };

      return cb(null, vout.length > 0, txEntry);
    });
  });
}

// Fetch a block using verbosity 3 (inline prevouts); fall back to verbosity 1 if node returns error/null
function fetchBlockForSync(blockhash, cb) {
  lib.get_block_verbose(blockhash, 3, function(block) {
    if (block && Array.isArray(block.tx))
      return cb(null, block);

    lib.get_block(blockhash, function(fallbackBlock) {
      if (fallbackBlock && Array.isArray(fallbackBlock.tx))
        return cb(null, fallbackBlock);
      return cb(new Error('Block not found: ' + blockhash), null);
    });
  });
}

// Detect and roll back:
//   1. Any stale/orphaned blockhash at `height` itself (handles depth-1 same-height replacement).
//   2. Any mismatched blocks walking backwards from `height - 1` to the common ancestor.
// Returns { rolledBack, rolledBackTxWithVout, commonAncestor, heightsToReplay } so the caller can
// adjust Stats.txes and re-apply every replacement canonical block from (commonAncestor + 1)..(height - 1).
async function reconcileReorgAtHeight(coin, height, block, overrideDeps) {
  const result = {
    rolledBack: 0,
    rolledBackTxWithVout: 0,
    commonAncestor: height - 1,
    heightsToReplay: []
  };

  if (height < 1 || !block || !block.hash)
    return result;

  const deps = overrideDeps || {};
  const txModel = deps.Tx || Tx;
  const orphanModel = deps.Orphans || Orphans;
  const statsModel = deps.Stats || Stats;
  const getBlockHashFn = deps.get_blockhash || lib.get_blockhash;
  const getBlockFn = deps.get_block || lib.get_block;
  const rollbackFn = deps.rollbackBlockWithOutbox || pendingBlock.rollbackBlockWithOutbox;

  const newCanonicalHash = String(block.hash).toLowerCase();

  // Step 1: Roll back any stored txs at `height` belonging to a different (orphaned) blockhash
  const existingAtHeight = await txModel.find({ blockindex: height });
  const staleByHash = new Map();
  for (let i = 0; i < existingAtHeight.length; i++) {
    const doc = existingAtHeight[i];
    if (!doc || !doc.blockhash)
      continue;
    const h = String(doc.blockhash).toLowerCase();
    if (h !== newCanonicalHash) {
      if (!staleByHash.has(h))
        staleByHash.set(h, []);
      staleByHash.get(h).push(doc);
    }
  }

  for (const [staleHash, staleDocs] of staleByHash.entries()) {
    await rollbackFn({
      blockindex: height,
      blockhash: staleHash,
      txids: staleDocs.map((d) => d.txid),
      txDocs: staleDocs
    }, deps);

    result.rolledBack++;
    result.rolledBackTxWithVout += staleDocs.filter((d) => Array.isArray(d.vout) && d.vout.length > 0).length;

    await orphanModel.updateOne(
      { blockindex: height, orphan_blockhash: staleHash },
      {
        $set: {
          blockindex: height,
          orphan_blockhash: staleHash,
          good_blockhash: newCanonicalHash,
          prev_blockhash: block.previousblockhash || '',
          next_blockhash: block.nextblockhash || ''
        }
      },
      { upsert: true }
    );
  }

  // Step 2: Walk backwards from height - 1 while stored hash mismatches expected previousblockhash
  if (height > 1 && block.previousblockhash) {
    let curHeight = height - 1;
    let expectedPrevHash = String(block.previousblockhash).toLowerCase();

    while (curHeight >= 1) {
      const storedSample = await txModel.findOne({ blockindex: curHeight });
      if (!storedSample || !storedSample.blockhash) {
        result.commonAncestor = curHeight - 1;
        break;
      }

      const storedHash = String(storedSample.blockhash).toLowerCase();
      if (storedHash === expectedPrevHash) {
        result.commonAncestor = curHeight;
        break;
      }

      const canonicalHash = await new Promise((resolve, reject) => {
        getBlockHashFn(curHeight, (h) => {
          if (!h || h === `${settings.localization.ex_error}: ${settings.localization.check_console}`)
            return reject(new Error(`RPC getblockhash failed at height ${curHeight} during reorg walk`));
          resolve(String(h).toLowerCase());
        });
      });

      if (storedHash === canonicalHash) {
        result.commonAncestor = curHeight;
        break;
      }

      const canonicalBlock = await new Promise((resolve, reject) => {
        getBlockFn(canonicalHash, (b) => {
          if (!b || b === `${settings.localization.ex_error}: ${settings.localization.check_console}`)
            return reject(new Error(`RPC getblock failed for ${canonicalHash} at height ${curHeight} during reorg walk`));
          resolve(b);
        });
      });

      const orphanedDocs = await txModel.find({ blockindex: curHeight, blockhash: storedHash });
      const orphanedTxids = orphanedDocs.map((d) => d.txid);

      await rollbackFn({
        blockindex: curHeight,
        blockhash: storedHash,
        txids: orphanedTxids,
        txDocs: orphanedDocs
      }, deps);

      await orphanModel.updateOne(
        { blockindex: curHeight, orphan_blockhash: storedHash },
        {
          $set: {
            blockindex: curHeight,
            orphan_blockhash: storedHash,
            good_blockhash: canonicalHash,
            prev_blockhash: canonicalBlock.previousblockhash || '',
            next_blockhash: canonicalBlock.nextblockhash || ''
          }
        },
        { upsert: true }
      );

      result.rolledBack++;
      result.rolledBackTxWithVout += orphanedDocs.filter((d) => Array.isArray(d.vout) && d.vout.length > 0).length;
      result.heightsToReplay.unshift(curHeight);
      expectedPrevHash = String(canonicalBlock.previousblockhash || '').toLowerCase();
      curHeight--;
      result.commonAncestor = curHeight;
    }
  }

  if (result.rolledBack > 0 && coin && deps.updateStatsLast !== false) {
    const newLast = Math.max(0, result.heightsToReplay.length > 0 ? result.commonAncestor : height - 1);
    await statsModel.updateOne({ coin }, { $set: { last: newLast } });
  }

  return result;
}

module.exports = {
  save_tx: function(txid, blockheight, block, cb) {
    try {
      lib.get_rawtransaction(txid, function(tx) {
        if (
          tx &&
          tx != `${settings.localization.ex_error}: ${settings.localization.check_console}` &&
          tx.blockhash == block.hash
        ) {
          lib.prepare_vin(tx, function(vin, tx_type_vin, vinErr) {
            if (vinErr)
              return cb(vinErr, false, null);

            lib.prepare_vout(tx.vout, txid, vin, ((!settings.blockchain_specific.zksnarks.enabled || typeof tx.vjoinsplit === 'undefined' || tx.vjoinsplit == null) ? [] : tx.vjoinsplit), function(vout, nvin, tx_type_vout) {
              // check if vout is null which indicates an error
              if (vout != null) {
                const addressMap = new Map();

                // add all vin addresses to the map (O(1) lookup instead of O(n^2) is_unique)
                nvin.forEach(function(input) {
                  if (Array.isArray(input.addresses))
                    input.addresses = input.addresses[0];

                  if (input.addresses) {
                    const existing = addressMap.get(input.addresses);
                    let sent = input.amount;
                    let balance = (input.addresses == 'coinbase') ? new Decimal('0') : input.amount.negated();

                    if (!existing) {
                      addressMap.set(input.addresses, {
                        hash: input.addresses,
                        amount: input.amount,
                        type: 'vin',
                        sent: sent,
                        balance: balance,
                        received: new Decimal('0')
                      });
                    } else {
                      existing.amount = existing.amount.add(input.amount);
                      existing.sent = existing.sent.add(sent);
                      existing.balance = existing.balance.add(balance);
                    }
                  }
                });

                // add all vout addresses to the map
                vout.forEach(function(output) {
                  if (Array.isArray(output.addresses))
                    output.addresses = output.addresses[0];

                  if (output.addresses) {
                    const existing = addressMap.get(output.addresses);
                    const balance = output.amount;
                    const received = output.amount;

                    if (!existing) {
                      addressMap.set(output.addresses, {
                        hash: output.addresses,
                        amount: output.amount,
                        type: 'vout',
                        sent: 0,
                        balance: balance,
                        received: received
                      });
                    } else {
                      existing.amount = existing.amount.sub(output.amount);
                      existing.balance = existing.balance.add(balance);
                      existing.received = existing.received.add(received);
                    }
                  }
                });

                const addressBatch = Array.from(addressMap.values());

                // save the addresses to the database
                update_addresses(addressBatch, blockheight, txid, function(err) {
                  if (err)
                    return cb(err, false, null);
                  else {
                    const total = lib.calculate_total(vout);
                    let op_return = null;
                    let algo = null;

                    // check if the op_return value should be decoded and saved
                    if (settings.transaction_page.show_op_return) {
                      // loop through vout to find the op_return value
                      tx.vout.forEach(function(vout_data) {
                        // check if the op_return value exists
                        if (vout_data.scriptPubKey != null && vout_data.scriptPubKey.asm != null && vout_data.scriptPubKey.asm.indexOf('OP_RETURN') > -1) {
                          // decode the op_return value
                          op_return = hex_to_ascii(vout_data.scriptPubKey.asm.replace('OP_RETURN', '').trim());
                        }
                      });
                    }

                    // check if the algo value should be saved
                    if (settings.block_page.multi_algorithm.show_algo) {
                      // get the algo value
                      algo = block[settings.block_page.multi_algorithm.key_name];
                    }

                    // return the transaction data
                    return cb(null, vout.length > 0, new Tx({
                      txid: tx.txid,
                      vin: (vin == null || vin.length == 0 ? [] : nvin),
                      vout: vout,
                      total: total.toFixed(8),
                      timestamp: tx.time,
                      blockhash: tx.blockhash,
                      blockindex: blockheight,
                      tx_type: (tx_type_vout == null ? tx_type_vin : tx_type_vout),
                      op_return: op_return,
                      algo: algo
                    }));
                  }
                });
              } else {
                // create a custom error that will be specifically checked for later
                // NOTE: tx_type_vout contains the error code in this special case
                const customError = new Error(tx_type_vout);

                customError.code = tx_type_vout;

                // return the custom error
                return cb(customError, false, null);
              }
            });
          });
        } else
          return cb('tx not found: ' + txid, false, null);
      });
    } catch(err) {
      return cb(`Error querying database for txid ${txid}: ${err}`, false, null);
    }
  },

  // updates tx & address balances using parallel RPC fetch + bounded-buffer serialized ascending-height PendingBlock commits
  update_tx_db: function(coin, start, end, txes, timeout, check_only, cb, overrideDeps) {
    const deps = overrideDeps || {};
    const txModel = deps.Tx || Tx;
    const statsModel = deps.Stats || Stats;
    const getBlockHashFn = deps.get_blockhash || lib.get_blockhash;
    const fetchBlockFn = deps.fetchBlockForSync || fetchBlockForSync;
    const decodeTxFn = deps.decodeTxObject || decodeTxObject;
    const applyBlockFn = deps.applyBlockWithOutbox || pendingBlock.applyBlockWithOutbox;
    const recoverFn = deps.recoverPendingBlocks || pendingBlock.recoverPendingBlocks;
    const reconcileReorgFn = deps.reconcileReorgAtHeight || reconcileReorgAtHeight;
    const getRawTxFn = deps.get_rawtransaction_with_meta || lib.get_rawtransaction_with_meta;
    const checkDeleteTxFn = deps.check_delete_tx || check_delete_tx;

    let parallel_tasks = (typeof deps.parallel_tasks === 'number') ? deps.parallel_tasks : settings.sync.block_parallel_tasks;
    // Preserve explicit 0 (no artificial delay) separately from missing/invalid values
    const safeTimeout = (typeof timeout === 'number' && Number.isFinite(timeout) && timeout >= 0) ? timeout : 1;

    if (typeof start === 'undefined' || start < 1)
      start = 1;

    if (typeof parallel_tasks !== 'number' || parallel_tasks < 1)
      parallel_tasks = 1;

    // Backpressure bound so decoded-but-uncommitted blocks cannot exhaust memory on long reindexes
    const maxBufferedBlocks = (typeof deps.maxBufferedBlocks === 'number' && deps.maxBufferedBlocks > 0)
      ? deps.maxBufferedBlocks
      : Math.max(2, parallel_tasks * 2);

    const outboxDeps = Object.assign({}, deps, { coin });

    function fetchAndDecodeCanonicalBlock(replayHeight) {
      return new Promise((resolve, reject) => {
        getBlockHashFn(replayHeight, (replayHash) => {
          if (!replayHash)
            return reject(new Error(`Failed to fetch canonical blockhash for replay height ${replayHeight}`));
          fetchBlockFn(replayHash, (bErr, replayBlock) => {
            if (bErr || !replayBlock)
              return reject(bErr || new Error(`Failed to fetch canonical block ${replayHash} for replay height ${replayHeight}`));
            const rawTxs = Array.isArray(replayBlock.tx) ? replayBlock.tx : [];
            const replayEntries = [];
            async.eachSeries(rawTxs, (rawTx, nextTx) => {
              const isInline = (rawTx && typeof rawTx === 'object' && rawTx.txid);
              const txid = isInline ? rawTx.txid : rawTx;
              const runDecode = (txObj) => {
                decodeTxFn(txObj, replayHeight, replayBlock, (dErr, _hasVout, txEntry) => {
                  if (dErr)
                    return nextTx(dErr);
                  replayEntries.push(txEntry);
                  nextTx();
                });
              };
              if (isInline) {
                if (!rawTx.blockhash)
                  rawTx.blockhash = replayBlock.hash;
                if (rawTx.time == null)
                  rawTx.time = replayBlock.time;
                runDecode(rawTx);
              } else {
                getRawTxFn(txid, (rtErr, fetchedTx) => {
                  if (rtErr || !fetchedTx)
                    return nextTx(rtErr || new Error(`tx not found during replay: ${txid}`));
                  runDecode(fetchedTx);
                });
              }
            }, (err) => {
              if (err)
                return reject(err);
              resolve({ block: replayBlock, txEntries: replayEntries });
            });
          });
        });
      });
    }

    // Recover any interrupted PendingBlock markers before syncing new blocks
    recoverFn(outboxDeps).then((recovered) => {
      if (recovered > 0)
        console.log(`Recovered ${recovered} pending block(s) from previous interrupted sync.`);

      const totalBlocks = (end >= start) ? (end - start + 1) : 0;

      const readyBuffer = new Map();
      const bufferWaiters = [];
      let nextCommitHeight = start;
      let commitChain = Promise.resolve();
      let fatalSyncErr = null;
      let blocksMutated = false;

      function isAborting() {
        return Boolean(fatalSyncErr || stackSizeErrorId || (stopSync && check_only != 2));
      }

      function releaseBufferWaiters() {
        while (bufferWaiters.length > 0 && (isAborting() || readyBuffer.size < maxBufferedBlocks)) {
          const waiter = bufferWaiters.shift();
          waiter();
        }
      }

      function setFatalSyncError(err) {
        if (!fatalSyncErr && err)
          fatalSyncErr = err;
        releaseBufferWaiters();
      }

      function waitForBufferSpace(done) {
        if (isAborting() || readyBuffer.size < maxBufferedBlocks)
          return done();
        bufferWaiters.push(done);
      }

      function scheduleCommits() {
        commitChain = commitChain.then(async () => {
          while (!fatalSyncErr && readyBuffer.has(nextCommitHeight)) {
            const payload = readyBuffer.get(nextCommitHeight);
            readyBuffer.delete(nextCommitHeight);
            releaseBufferWaiters();

            if (payload && !payload.skipped && payload.txEntries.length > 0) {
              // Detect and roll back any stale block at this height + any diverged ancestors
              if (check_only === 0 || check_only === 2) {
                const reorgDeps = Object.assign({}, outboxDeps, { updateStatsLast: (check_only === 0) });
                const reorgRes = await reconcileReorgFn(coin, payload.block_height, payload.block, reorgDeps);
                if (reorgRes && reorgRes.rolledBack > 0) {
                  blocksMutated = true;
                  txes = Math.max(0, txes - (reorgRes.rolledBackTxWithVout || 0));
                  console.log(`Reorg detected at height ${payload.block_height}: rolled back ${reorgRes.rolledBack} orphaned block(s).`);

                  // Re-fetch and apply every replacement canonical block from commonAncestor+1 .. height-1
                  const replayHeights = Array.isArray(reorgRes.heightsToReplay) ? reorgRes.heightsToReplay : [];
                  for (let r = 0; r < replayHeights.length; r++) {
                    const rh = replayHeights[r];
                    const replayed = await fetchAndDecodeCanonicalBlock(rh);
                    if (replayed.txEntries.length > 0) {
                      const replayCommit = await applyBlockFn({
                        blockindex: rh,
                        blockhash: replayed.block.hash,
                        txEntries: replayed.txEntries,
                        advanceStatsLast: (check_only === 0)
                      }, outboxDeps);
                      txes += replayCommit.txWithVoutCount;
                    }
                  }
                }
              }

              const commitRes = await applyBlockFn({
                blockindex: payload.block_height,
                blockhash: payload.block.hash,
                txEntries: payload.txEntries,
                advanceStatsLast: (check_only === 0)
              }, outboxDeps);

              blocksMutated = true;
              txes += commitRes.txWithVoutCount;
            } else if (payload && payload.skipped && check_only === 0) {
              await statsModel.updateOne({ coin }, { $max: { last: payload.block_height } });
            }

            nextCommitHeight++;
          }
        }).catch((err) => {
          setFatalSyncError(err);
          console.error('Fatal error committing block:', err);
        });
      }

      async.timesLimit(totalBlocks, parallel_tasks, function(offset, next_block) {
        const block_height = start + offset;
        if (isAborting()) {
          releaseBufferWaiters();
          return next_block(fatalSyncErr || {});
        }

        if (check_only == 1)
          console.log('Checking block ' + block_height + '...');

        getBlockHashFn(block_height, function(blockhash) {
          if (!blockhash) {
            const err = new Error(`Failed to fetch blockhash for height ${block_height}`);
            setFatalSyncError(err);
            return next_block(err);
          }

          fetchBlockFn(blockhash, function(blockErr, block) {
            if (blockErr || !block) {
              const err = blockErr || new Error(`Block not found: ${blockhash}`);
              setFatalSyncError(err);
              return next_block(err);
            }

            const rawTxs = Array.isArray(block.tx) ? block.tx : [];
            const txEntries = [];
            const blockHashLower = String(block.hash || '').toLowerCase();
            const scheduleNextTx = (cb) => {
              if (safeTimeout > 0)
                setTimeout(cb, safeTimeout);
              else
                setImmediate(cb);
            };

            const blockTxids = rawTxs.map((rt) => (rt && typeof rt === 'object' && rt.txid) ? rt.txid : rt).filter(Boolean);
            const existingTxLookup = (blockTxids.length > 0 && typeof txModel.find === 'function')
              ? txModel.find({ txid: { $in: blockTxids } })
              : null;

            const withExistingMap = (existingTxLookup && typeof existingTxLookup.then === 'function')
              ? existingTxLookup.then((docs) => {
                const map = new Map();
                if (Array.isArray(docs)) {
                  for (const d of docs) {
                    if (d && d.txid)
                      map.set(d.txid, d);
                  }
                }
                return map;
              })
              : Promise.resolve(null);

            withExistingMap.then((existingTxMap) => {
              async.eachSeries(rawTxs, function(rawTx, next_tx) {
                if (isAborting()) {
                  releaseBufferWaiters();
                  return next_tx(fatalSyncErr || {});
                }

                const isInlineObj = (rawTx && typeof rawTx === 'object' && rawTx.txid);
                const txid = isInlineObj ? rawTx.txid : rawTx;
                const getExistingPromise = existingTxMap
                  ? Promise.resolve(existingTxMap.get(txid) || null)
                  : txModel.findOne({ txid });

                getExistingPromise.then((existingTx) => {
                  const existingHashLower = existingTx ? String(existingTx.blockhash || '').toLowerCase() : '';
                  // Never re-apply a transaction already stored at this exact height and blockhash
                  // (prevents double-counting Address balances during check_only === 2 orphan/fork cleanup)
                  if (existingTx && existingTx.blockindex === block_height && existingHashLower === blockHashLower) {
                    return scheduleNextTx(() => next_tx());
                  }

                  // During a same-height or ancestor reorg, do not skip a tx shared with the orphaned block;
                  // reconcileReorgAtHeight() rolls back the orphaned block first in the serialized commit queue,
                  // then applyBlockWithOutbox() inserts the complete replacement canonical block.
                  const isReorgReplacement = Boolean(
                    existingTx &&
                    (existingTx.blockindex !== block_height || existingHashLower !== blockHashLower)
                  );

                  const proceedDecode = () => {
                    const processTxObj = (txObj) => {
                      decodeTxFn(txObj, block_height, block, function(err, _hasVout, txEntry) {
                        if (err) {
                          if (err.code === 'StackSizeError') {
                            stackSizeErrorId = txid;
                            releaseBufferWaiters();
                          } else {
                            setFatalSyncError(err);
                          }
                          return next_tx(err);
                        }
                        console.log('%s: %s', block_height, txid);
                        txEntries.push(txEntry);
                        scheduleNextTx(() => next_tx());
                      });
                    };

                    if (isInlineObj) {
                      if (!rawTx.blockhash)
                        rawTx.blockhash = block.hash;
                      if (rawTx.time == null)
                        rawTx.time = block.time;
                      processTxObj(rawTx);
                    } else {
                      getRawTxFn(txid, function(rtErr, fetchedTx) {
                        if (rtErr || !fetchedTx) {
                          const err = rtErr || new Error(`tx not found: ${txid}`);
                          setFatalSyncError(err);
                          return next_tx(err);
                        }
                        processTxObj(fetchedTx);
                      });
                    }
                  };

                  if (!existingTx || ((check_only === 0 || check_only === 2) && isReorgReplacement)) {
                    proceedDecode();
                    return;
                  }

                  checkDeleteTxFn(existingTx, block_height, safeTimeout, function(updated_txes, tx_deleted) {
                    txes += updated_txes;

                    if (!tx_deleted && existingTx) {
                      return scheduleNextTx(() => next_tx());
                    }

                    proceedDecode();
                  });
                }).catch((err) => {
                  setFatalSyncError(err);
                  next_tx(err);
                });
              }, function(txErr) {
                if (txErr) {
                  setFatalSyncError(txErr);
                  return next_block(txErr);
                }

              readyBuffer.set(block_height, {
                block_height,
                block,
                txEntries,
                skipped: txEntries.length === 0
              });
              if (typeof deps.onBufferUpdate === 'function')
                deps.onBufferUpdate(readyBuffer.size);
              scheduleCommits();
              waitForBufferSpace(next_block);
              });
            }).catch((lookupErr) => {
              setFatalSyncError(lookupErr);
              return next_block(lookupErr);
            });
          });
        });
      }, function() {
        scheduleCommits();
        commitChain.then(() => {
          finalize_update_tx_db(coin, check_only, end, txes, fatalSyncErr, function(finalizeErr) {
            const finalErr = fatalSyncErr || finalizeErr || null;
            if (stackSizeErrorId) {
              module.exports.respawnSync();
            } else if (finalErr) {
              console.error('Sync stopped due to error:', finalErr.message || finalErr);
              return cb(txes, finalErr, { blocksMutated });
            } else {
              return cb(txes, null, { blocksMutated });
            }
          }, statsModel);
        });
      });
    }).catch((recErr) => {
      console.error('PendingBlock recovery failed:', recErr);
      return cb(txes, recErr);
    });
  },

  delete_and_cleanup_tx: function(txid, block_height, timeout, cb) {
    let tx_count = 0;

    // Scope AddressTx lookup to (txid, blockindex) so replacement txs in other blocks are untouched
    AddressTx.find({ txid: txid, blockindex: block_height }).exec().then((address_txes) => {
      if (address_txes.length == 0) {
        delete_tx(txid, block_height, function(tx_err) {
          if (tx_err)
            console.log(tx_err);
          return cb(tx_count);
        });
      } else {
        Tx.findOne({ txid: txid, blockindex: block_height }).then((tx) => {
          var addressTxArray = [];
          var has_vouts = Boolean(tx && tx.vout != null && tx.vout.length > 0);

          if (!tx) {
            // Tx record is already absent; reverse orphaned AddressTx rows directly
            address_txes.forEach(function(address_tx) {
              addressTxArray.push({
                txid: txid,
                a_id: address_tx.a_id,
                amount: new Decimal(address_tx.amount.toString())
              });
            });
          } else {
            // check if this is a coinbase tx (coinstakes have empty vin but should not be treated as coinbase)
            if (tx.vin == null || tx.vin.length == 0) {
              if (tx.tx_type == null || tx.tx_type.indexOf('pos') === -1) {
                addressTxArray.push({
                  txid: txid,
                  a_id: 'coinbase',
                  amount: new Decimal(tx.total.toString())
                });
              }
            }
          }

          // check if there are any vin addresses
          if (tx && tx.vin != null && tx.vin.length > 0) {
            // loop through the vin data
            for (var vin_tx_counter = tx.vin.length - 1; vin_tx_counter >= 0; vin_tx_counter--) {
              // loop through the addresstx data
              for (var vin_addresstx_counter = address_txes.length - 1; vin_addresstx_counter >= 0; vin_addresstx_counter--) {
                // check if there is a tx record that exactly matches to the addresstx
                if (tx.vin[vin_tx_counter].addresses == address_txes[vin_addresstx_counter].a_id && new Decimal(tx.vin[vin_tx_counter].amount.toString()).eq(new Decimal(address_txes[vin_addresstx_counter].amount.toString()).negated())) {
                  // add the address into the addressTxArray array
                  addressTxArray.push({
                    txid: txid,
                    a_id: tx.vin[vin_tx_counter].addresses,
                    amount: new Decimal(address_txes[vin_addresstx_counter].amount.toString())
                  });

                  // remove the found records from both arrays
                  tx.vin.splice(vin_tx_counter, 1);
                  address_txes.splice(vin_addresstx_counter, 1);

                  break;
                }
              }
            }
          }

          // check if there are any vout addresses
          if (tx && tx.vout != null && tx.vout.length > 0) {
            // loop through the vout data
            for (var vout_tx_counter = tx.vout.length - 1; vout_tx_counter >= 0; vout_tx_counter--) {
              // loop through the addresstxe data
              for (var vout_addresstx_counter = address_txes.length - 1; vout_addresstx_counter >= 0; vout_addresstx_counter--) {
                // check if there is a tx record that exactly matches to the addresstx
                if (tx.vout[vout_tx_counter].addresses == address_txes[vout_addresstx_counter].a_id && new Decimal(tx.vout[vout_tx_counter].amount.toString()).eq(new Decimal(address_txes[vout_addresstx_counter].amount.toString()))) {
                  // add the address into the addressTxArray array
                  addressTxArray.push({
                    txid: txid,
                    a_id: tx.vout[vout_tx_counter].addresses,
                    amount: new Decimal(address_txes[vout_addresstx_counter].amount.toString())
                  });

                  // remove the found records from both arrays
                  tx.vout.splice(vout_tx_counter, 1);
                  address_txes.splice(vout_addresstx_counter, 1);

                  break;
                }
              }
            }
          }

          // check if there are still more vin/vout records to process
          if (tx && (tx.vin.length > 0 || tx.vout.length > 0 || address_txes.length > 0)) {
            // get all unique remaining addresses
            var address_list = [];

            // get unique addresses from the tx vin
            tx.vin.forEach(function(vin) {
              if (address_list.indexOf(vin.addresses) == -1)
                address_list.push(vin.addresses);
            });

            // get unique addresses from the tx vout
            tx.vout.forEach(function(vout) {
              if (address_list.indexOf(vout.addresses) == -1)
                address_list.push(vout.addresses);
            });

            // get unique addresses from the addresstxes
            address_txes.forEach(function(address_tx) {
              if (address_list.indexOf(address_tx.a_id) == -1)
                address_list.push(address_tx.a_id);
            });

            // loop through each unique address
            address_list.forEach(function(address) {
              let vin_total = new Decimal('0');
              let vout_total = new Decimal('0');
              let address_tx_total = new Decimal('0');

              // add up all the vin amounts for this address
              tx.vin.forEach(function(vin) {
                // check if this is the correct address
                if (vin.addresses == address)
                  vin_total = vin_total.add(new Decimal(vin.amount.toString()));
              });

              // add up all the vout amounts for this address
              tx.vout.forEach(function(vout) {
                // check if this is the correct address
                if (vout.addresses == address)
                  vout_total = vout_total.add(new Decimal(vout.amount.toString()));
              });

              // add up all the addresstx amounts for this address
              address_txes.forEach(function(address_tx) {
                // check if this is the correct address
                if (address_tx.a_id == address)
                  address_tx_total = address_tx_total.add(new Decimal(address_tx.amount.toString()));
              });

              // check if the tx and addresstx totals match
              if ((vout_total.sub(vin_total)).eq(address_tx_total)) {
                // the values match (this indicates that this address sent coins to themselves)
                // add a vin record for this address into the addressTxArray array
                addressTxArray.push({
                  txid: txid,
                  a_id: address,
                  amount: vin_total.negated()
                });

                // add a vout record for this address into the addressTxArray array
                addressTxArray.push({
                  txid: txid,
                  a_id: address,
                  amount: vout_total
                });
              } else {
                // the values do not match (this indicates there was a problem saving the data)
                // output the data for this address as-is, using the addresstx values
                address_txes.forEach(function(address_tx) {
                  // check if this is the correct address
                  if (address_tx.a_id == address) {
                    // add a record for this address into the addressTxArray array
                    addressTxArray.push({
                      txid: txid,
                      a_id: address,
                      amount: new Decimal(address_tx.amount.toString())
                    });
                  }
                });
              }
            });
          }

          // loop through the address txes
          async.eachSeries(addressTxArray, function(addressTx, address_loop) {
             // fix the balance, sent and received data for the current address
            fix_address_data(addressTx, function() {
              setTimeout(function() {
                // move to the next address record
                address_loop();
              }, timeout);
            });
          }, function() {
            // delete scoped AddressTx records for this (txid, blockindex)
            AddressTx.deleteMany({ txid: txid, blockindex: block_height }).then(() => {
              // delete the tx from the local database
              delete_tx(txid, block_height, function(tx_err, tx_result) {
                if (tx_err) {
                  console.log(tx_err);
                  return cb(tx_count);
                } else {
                  // check if the deleted tx had vouts
                  if (has_vouts) {
                    // keep a running total of txes that were removed
                    tx_count -= tx_result.deletedCount;
                  }

                  return cb(tx_count);
                }
              });
            }).catch((err) => {
              console.log(err);

              // delete the tx from the local database
              delete_tx(txid, block_height, function(tx_err, tx_result) {
                if (tx_err) {
                  console.log(tx_err);
                  return cb(tx_count);
                } else {
                  // check if the deleted tx had vouts
                  if (has_vouts) {
                    // keep a running total of txes that were removed
                    tx_count -= tx_result.deletedCount;
                  }

                  return cb(tx_count);
                }
              });
            });
          });
        }).catch((err) => {
          console.log(err);
          return cb(tx_count);
        });
      }
    }).catch((err) => {
      console.log(err);
      return cb(tx_count);
    });
  },

  setStopSync: function(value) {
    stopSync = value;
  },

  getStopSync: function() {
    return stopSync;
  },

  setStackSizeErrorId: function(value) {
    stackSizeErrorId = value;
  },

  getStackSizeErrorId: function() {
    return stackSizeErrorId;
  },

  reconcileReorgAtHeight: reconcileReorgAtHeight,
  decodeTxObject: decodeTxObject,
  write_batch_with_retries: write_batch_with_retries,

  respawnSync: function() {
    let extraArgument = '';

    // check if this is the benchmark script which must be handled slightly differently than a normal sync
    if (process.argv[1].endsWith('benchmark.js')) {
      // add the extra argument for benchmark syncing
      extraArgument = '1';
    }

    const stackSizeArg = process.execArgv.find(arg => arg.startsWith('--stack-size='));
    let stackSize = 4096;

    // check if the script was called with a stack size argument
    if (stackSizeArg) {
      // set the default stack size to the value that is currently being used
      stackSize = parseInt(stackSizeArg.split('=')[1]);
    }

    // increase stack size by the elastic amount
    stackSize += settings.sync.elastic_stack_size;

    // show an error msg
    console.log(`${settings.localization.ex_error}: Maximum call stack size exceeded while processing txid ${stackSizeErrorId}`);
    console.log(`Restarting sync process with increased stack size of ${stackSize}. ${settings.localization.please_wait}..`);

    // filter out any existing --stack-size from execArgv
    const execArgvWithoutStackSize = process.execArgv.filter(arg => !arg.startsWith('--stack-size='));

    // populate child process arguments
    const args = [
      ...execArgvWithoutStackSize,
      `--stack-size=${stackSize}`,
      ...process.argv.slice(1) // includes the path to the sync script and any user args
    ];

    // add the extra argument to resume the benchmark sync and skip the unlock step
    if (extraArgument != '')
      args.push(extraArgument);
    else {
      // remove the actual database lock name ('index' unless market/peers/masternodes)
      const arg2 = process.argv[2];
      const lockName = (arg2 === 'market' ? 'markets' : (arg2 === 'peers' || arg2 === 'masternodes' ? arg2 : 'index'));
      lib.remove_lock(lockName);
    }

    const { spawn } = require('child_process');

    // reload the sync process
    const child = spawn(process.execPath, args, {
      stdio: 'inherit'
    });

    // when the child process ends, exit this parent process with the same code
    child.on('exit', code => {
      process.exit(code ?? 1);
    });
  },

  shouldSkipPostSyncWork: function({ reindex, count, last, orphanIndex, orphanCurrent, blocksMutated }) {
    return (
      !reindex &&
      count === last &&
      !blocksMutated &&
      !(Number(orphanCurrent) > 0) &&
      Number(orphanIndex) > 0
    );
  }
};