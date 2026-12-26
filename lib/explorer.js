const request = require('postman-request');
const async = require('async');
const settings = require('./settings');
const Address = require('../models/address');
const onode = require('./node');
const client = new onode.Client(settings.wallet);
const Decimal = require('decimal.js');

if (settings.api_cmds && settings.api_cmds.use_rpc === false)
  console.warn('WARNING: api_cmds.use_rpc=false is deprecated and ignored; internal explorer calls always use direct RPC.');

const rpc_queue = async.queue((task_params, cb) => {
  client.cmd([task_params], function(err, response) {
    if (err)
      return cb(`${settings.localization.ex_error}: ${settings.localization.check_console}`);
    else
      return cb(response);
  });
}, settings.api_cmds.rpc_concurrent_tasks);

const activeMongoConfigDirs = new Set();
let mongoConfigExitHookRegistered = false;

function ensureMongoConfigExitCleanup() {
  if (mongoConfigExitHookRegistered)
    return;
  mongoConfigExitHookRegistered = true;
  const fs = require('fs');
  process.on('exit', () => {
    for (const dir of activeMongoConfigDirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // best-effort exit cleanup
      }
    }
    activeMongoConfigDirs.clear();
  });
}

// returns coinbase total sent as current coin supply
function coinbase_supply(cb) {
  Address.findOne({a_id: 'coinbase'}).then((address) => {
    if (address)
      return cb(new Decimal(address.sent.toString()));
    else
      return cb(new Decimal('0'));
  }).catch((err) => {
    console.log(err);
    return cb(new Decimal('0'));
  });
}

function rpcCommand(params, cb) {
  rpc_queue.push({method: params[0].method, params: params[0].parameters}, cb);
}

function prepareRpcCommand(cmd, addParams) {
  var method_name = '';
  var params = addParams || [];

  // check for null/blank string
  if (cmd != null && cmd.trim() != '') {
    // split cmd by spaces
    var split = cmd.split(' ');

    for (i = 0; i < split.length; i++) {
      if (i == 0)
        method_name = split[i];
      else
        params.push(split[i]);
    }
  }

  return { method: method_name, parameters: params };
}

function convertHashUnits(hashes) {
  if (settings.shared_pages.page_header.panels.network_panel.nethash_units == 'K') {
    // return units in KH/s
    return hashes.div(1000).toFixed(4);
  } else if (settings.shared_pages.page_header.panels.network_panel.nethash_units == 'M') {
    // return units in MH/s
    return hashes.div(1000000).toFixed(4);
  } else if (settings.shared_pages.page_header.panels.network_panel.nethash_units == 'G') {
    // return units in GH/s
    return hashes.div(1000000000).toFixed(4);
  } else if (settings.shared_pages.page_header.panels.network_panel.nethash_units == 'T') {
    // return units in TH/s
    return hashes.div(1000000000000).toFixed(4);
  } else if (settings.shared_pages.page_header.panels.network_panel.nethash_units == 'P') {
    // return units in PH/s
    return hashes.div(1000000000000000).toFixed(4);
  } else {
    // return units in H/s
    return hashes.toFixed(4);
  }
}

function processVoutAddresses(address_list, vout_value, arr_vout) {
  // check if there are any addresses to process
  if (address_list != null && address_list.length > 0) {
    // check if vout address is inside an array
    if (Array.isArray(address_list[0])) {
      // extract the address
      address_list[0] = address_list[0][0];
    }

    const amount_sat = module.exports.convert_to_satoshi(new Decimal(vout_value.toString()));
    const index = module.exports.is_unique(arr_vout, address_list[0], 'addresses');

    // check if vout address is unique, if so add to array, if not add its amount to existing index
    if (index == -1) {
      // unique vout
      arr_vout.push({addresses: address_list[0], amount: amount_sat});
    } else {
      // already exists
      arr_vout[index].amount = arr_vout[index].amount.add(amount_sat);
    }
  }

  // return the list of addresses
  return arr_vout;
}

const { createTtlCache } = require('./cache');
const p2pkAddressCache = createTtlCache({ ttlMs: 24 * 60 * 60 * 1000, maxEntries: 50000 });

function encodeP2PKaddress(p2pk_descriptor, cb) {
  if (typeof p2pk_descriptor !== 'string' || p2pk_descriptor.trim() === '')
    return cb(null);

  const cached = p2pkAddressCache.get(p2pk_descriptor);
  if (cached !== undefined)
    return cb(cached);

  // find the descriptor value
  module.exports.get_descriptorinfo(p2pk_descriptor, function(descriptor_info) {
    // check for errors
    if (descriptor_info != null) {
      // encode the address using the output descriptor
      module.exports.get_deriveaddresses(descriptor_info.descriptor, function(p2pkh_address) {
        // check for errors
        if (p2pkh_address != null) {
          p2pkAddressCache.set(p2pk_descriptor, p2pkh_address);
          // return P2PKH address
          return cb(p2pkh_address);
        } else {
          // address could not be encoded
          return cb(null);
        }
      });
    } else {
      // address could not be encoded
      return cb(null);
    }
  });
}

function normalizeMasternodeCount(raw_count) {
  // check if any data was returned
  if (raw_count != null) {
    // check if the data is in the expected object format
    if (raw_count.total != null && raw_count.enabled != null) {
      // data is already in the correct format
      return raw_count;
    } else {
      const regex = /^\d+ \/ \d+$/;

      // check if the data is in the format of "{enabled_count} / {total_count}"
      if (regex.test(raw_count)) {
        const splitCount = raw_count.split('/');

        // enabled / total format detected
        // return the data formatted as an object
        return {
          enabled: splitCount[0].trim(),
          total: splitCount[1].trim()
        };
      // check if the data is in the format of "Total: {total_count} Enabled: {enabled_count}"
      } else if (raw_count.toString().indexOf('Total: ') > -1 && raw_count.toString().indexOf('Enabled: ') > -1) {
        // Total: {total_count} Enabled: {enabled_count}" format detected
        const totalRegex = /Total: (\d+)/;
        const enabledRegex = /Enabled: (\d+)/;
        const totalMatch = raw_count.match(totalRegex);
        const enabledMatch = raw_count.match(enabledRegex);

        // check if both the total and enabled values were found
        if (totalMatch && enabledMatch) {
          // return the data formatted as an object
          return {
            total: totalMatch[1],
            enabled: enabledMatch[1]
          };
        } else {
          // the data is in an unrecognized format
          return raw_count;
        }
      } else {
        // the data is in an unrecognized format
        return raw_count;
      }
    }
  } else {
    // no data returned, so nothing to fix
    return raw_count;
  }
}

const TRANSIENT_RPC_ERROR_CODES = new Set(['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EPIPE']);
const PREVOUT_MAX_TRANSIENT_RETRIES = 5;

function resolvePrevoutObject(prevout, txid, addresses, cb) {
  if (!prevout || !prevout.scriptPubKey || prevout.value == null) {
    return cb(null, null, new Error(`Missing prevout fields for tx ${txid}`));
  }

  const spk = prevout.scriptPubKey;
  const valDec = new Decimal(prevout.value.toString());

  if (spk.address || (Array.isArray(spk.addresses) && spk.addresses.length > 0)) {
    let new_address = spk.address || spk.addresses[0];
    if (Array.isArray(new_address))
      new_address = new_address[0];

    const index = module.exports.is_unique(addresses, new_address, 'hash');
    if (index == -1)
      addresses.push({ hash: new_address, amount: valDec });
    else
      addresses[index].amount = addresses[index].amount.add(valDec);

    return cb(addresses, null, null);
  }

  if (settings.blockchain_specific.bitcoin.enabled == true && typeof spk.asm === 'string' && spk.asm.trim() !== '') {
    encodeP2PKaddress(spk.asm, function(p2pkh_address) {
      if (p2pkh_address != null) {
        if (Array.isArray(p2pkh_address))
          p2pkh_address = p2pkh_address[0];

        const index = module.exports.is_unique(addresses, p2pkh_address, 'hash');
        if (index == -1)
          addresses.push({ hash: p2pkh_address, amount: valDec });
        else
          addresses[index].amount = addresses[index].amount.add(valDec);

        return cb(addresses, 'p2pk', null);
      }

      console.log('Failed to find vin address from tx ' + txid);
      const index = module.exports.is_unique(addresses, 'unknown_address', 'hash');
      if (index == -1)
        addresses.push({ hash: 'unknown_address', amount: valDec });
      else
        addresses[index].amount = addresses[index].amount.add(valDec);

      return cb(addresses, null, null);
    });
    return;
  }

  console.log('Failed to find vin address from tx ' + txid);
  const index = module.exports.is_unique(addresses, 'unknown_address', 'hash');
  if (index == -1)
    addresses.push({ hash: 'unknown_address', amount: valDec });
  else
    addresses[index].amount = addresses[index].amount.add(valDec);

  return cb(addresses, null, null);
}

function fetchPrevoutWithBoundedRetry(txid, attempt, cb) {
  module.exports.get_rawtransaction_with_meta(txid, function(err, tx) {
    if (!err && tx)
      return cb(null, tx);

    const code = err && err.code;
    const isTransient = Boolean(code && TRANSIENT_RPC_ERROR_CODES.has(code));

    if (isTransient && attempt < PREVOUT_MAX_TRANSIENT_RETRIES) {
      const delayMs = Math.min(2000, 100 * Math.pow(2, attempt));
      setTimeout(() => fetchPrevoutWithBoundedRetry(txid, attempt + 1, cb), delayMs);
      return;
    }

    const permanentMsg = `Prevout tx ${txid} unavailable: enable txindex=1 on a non-pruned node or use a daemon supporting getblock verbosity 3` +
      (err && err.message ? ` (${err.message})` : '');
    const fatalErr = new Error(permanentMsg);
    fatalErr.code = (code === -5 || !isTransient) ? 'PREVOUT_UNAVAILABLE' : code;
    return cb(fatalErr, null);
  });
}

function get_input_addresses(input, vout, cb) {
  let addresses = [];

  if (input.coinbase) {
    let amount = new Decimal('0');

    for (let i = 0; i < vout.length; i++)
      amount = amount.add(new Decimal(vout[i].value.toString()));

    addresses.push({ hash: 'coinbase', amount: amount });
    return cb(addresses, null, null);
  }

  // Fast path: inline prevout returned by getblock verbosity 3 (or getrawtransaction verbosity 2)
  if (input.prevout && input.prevout.scriptPubKey && input.prevout.value != null) {
    resolvePrevoutObject(input.prevout, input.txid, addresses, cb);
    return;
  }

  // Fallback path for nodes/callers without inline prevout (bounded transient retry, fail-fast on -5)
  fetchPrevoutWithBoundedRetry(input.txid, 0, function(err, tx) {
    if (err || !tx || !Array.isArray(tx.vout)) {
      return cb(null, null, err || new Error(`Prevout tx ${input.txid} unavailable: enable txindex=1 on a non-pruned node or use a daemon supporting getblock verbosity 3`));
    }

    const matchedVout = tx.vout.find((v) => v && v.n == input.vout);
    if (!matchedVout) {
      const missingErr = new Error(`Prevout output ${input.txid}:${input.vout} not found`);
      missingErr.code = 'PREVOUT_UNAVAILABLE';
      return cb(null, null, missingErr);
    }

    resolvePrevoutObject(matchedVout, input.txid, addresses, cb);
  });
}

function finalize_vout(first_vout, arr_vout, arr_vin, tx_type, txid, cb) {
  const isCoinstakeMarker = Boolean(
    first_vout &&
    first_vout.scriptPubKey &&
    first_vout.scriptPubKey.type == 'nonstandard' &&
    arr_vin.length > 0 &&
    arr_vout.length > 0
  );

  if (isCoinstakeMarker) {
    // blackcoin-more coinstake vout layout (see src/wallet/staking.cpp CreateCoinStake):
    //   vout[0]: empty nonstandard/OP_RETURN marker (value 0)
    //   vout[1]: optional P2PK minter key (value 0) for bech32/bech32m kernels
    //   vout[1 or 2]: stake refund (kernel + reward) or split outputs
    //   vout[last]: optional dev-fund / delegated output
    let stake_vout_index = -1;

    for (let i = 0; i < arr_vout.length; i++) {
      if (arr_vout[i].addresses == arr_vin[0].addresses) {
        stake_vout_index = i;
        break;
      }
    }

    const isEmptyZeroMarker = (
      (first_vout.value == null || Number(first_vout.value) === 0) &&
      (!first_vout.scriptPubKey.hex || first_vout.scriptPubKey.hex === '')
    );

    if (stake_vout_index >= 0 || isEmptyZeroMarker) {
      // Tag both standard, split, and cold/delegated coinstakes as 'pos'
      tx_type = (tx_type == null ? 'pos' : tx_type + ',pos');

      // Only wash the kernel when the matching refund output covers the full kernel amount.
      // Split stakes (refund < kernel) and cold/delegated stakes (different output address)
      // keep vin/vout intact so vout.amount never goes negative and balances stay exact.
      if (stake_vout_index >= 0 && arr_vout[stake_vout_index].amount.gte(arr_vin[0].amount)) {
        arr_vout[stake_vout_index].amount = arr_vout[stake_vout_index].amount.sub(arr_vin[0].amount);
        arr_vin.shift();
      }
    }
  }

  return cb(arr_vout, arr_vin, tx_type);
}

function inspectLockFile(pidFile, { graceMs, killFn, nowFn }) {
  const fs = require('fs');
  let raw = '';
  let stat = null;

  try {
    stat = fs.statSync(pidFile);
    raw = fs.readFileSync(pidFile, 'utf8').trim();
  } catch (err) {
    if (err && err.code === 'ENOENT')
      return { status: 'missing' };
    return { status: 'stale', reason: 'unreadable', dev: stat ? stat.dev : null, ino: stat ? stat.ino : null, raw: raw };
  }

  const identity = { dev: stat.dev, ino: stat.ino, raw: raw };

  if (!/^\d+$/.test(raw)) {
    const ageMs = nowFn() - stat.mtimeMs;
    if (ageMs >= 0 && ageMs < graceMs)
      return Object.assign({ status: 'creating' }, identity);
    return Object.assign({ status: 'stale', reason: 'malformed' }, identity);
  }

  const pid = Number(raw);
  if (!Number.isSafeInteger(pid) || pid <= 0)
    return Object.assign({ status: 'stale', reason: 'invalid_pid' }, identity);

  if (module.exports._isProcessAlive(pid, killFn))
    return Object.assign({ status: 'alive', pid: pid }, identity);

  return Object.assign({ status: 'stale', pid: pid, reason: 'dead' }, identity);
}

function reclaimStaleLock(pidFile, lockDir, expectedState, { graceMs, killFn, nowFn }) {
  const fs = require('fs');
  const path = require('path');
  const crypto = require('crypto');
  const guardPath = path.join(lockDir, `.reclaim.${path.basename(pidFile)}`);

  let guardFd = null;
  try {
    guardFd = fs.openSync(guardPath, 'wx', 0o600);
    fs.writeSync(guardFd, `${process.pid}\n`, 0, 'utf8');
    fs.closeSync(guardFd);
    guardFd = null;
  } catch (err) {
    if (guardFd !== null) {
      try { fs.closeSync(guardFd); } catch (_) {}
    }
    if (err && err.code === 'EEXIST') {
      try {
        const gStat = fs.statSync(guardPath);
        if ((nowFn() - gStat.mtimeMs) >= 5000)
          fs.unlinkSync(guardPath);
      } catch (_) {}
    }
    return false;
  }

  try {
    // Re-inspect under the reclaim mutex and verify the inode/content still matches the stale file we inspected
    const current = inspectLockFile(pidFile, { graceMs, killFn, nowFn });
    if (current.status !== 'stale')
      return false;

    if (
      expectedState &&
      (current.ino !== expectedState.ino || current.dev !== expectedState.dev || current.raw !== expectedState.raw)
    ) {
      return false;
    }

    const stalePath = path.join(lockDir, `.stale.${path.basename(pidFile)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}`);
    fs.renameSync(pidFile, stalePath);
    try { fs.unlinkSync(stalePath); } catch (_) {}
    return true;
  } catch (err) {
    return false;
  } finally {
    try { fs.unlinkSync(guardPath); } catch (_) {}
  }
}

module.exports = {
  convert_to_satoshi: function(amount) {
    // multiply by 1e8 and round to nearest (half up)
    return amount.times('1e8').toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  },

  get_hashrate: function(cb) {
    // check if hash rate should be hidden
    if (settings.shared_pages.show_hashrate == false)
      return cb('-');

    // check how to acquire network hashrate
    if (settings.shared_pages.page_header.panels.network_panel.nethash == 'netmhashps') {
      const cmd = prepareRpcCommand(settings.api_cmds.getmininginfo);

      if (!(cmd.method == '' && cmd.parameters.length == 0)) {
        rpcCommand([{method:cmd.method, parameters: cmd.parameters}], function(response) {
          if (!response || response == `${settings.localization.ex_error}: ${settings.localization.check_console}`)
            return cb('-');

          let net_hash = null;

          if (response.netmhashps) {
            net_hash = new Decimal(response.netmhashps.toString()).mul(1000000);
          } else if (response.networkhashps)
            net_hash = new Decimal(response.networkhashps.toString());
          else if (response.hashespersec)
            net_hash = new Decimal(response.hashespersec.toString());

          if (net_hash)
            return cb(convertHashUnits(net_hash));
          else
            return cb('-');
        });
      } else {
        return cb('-');
      }
    } else if (settings.shared_pages.page_header.panels.network_panel.nethash == 'getnetworkhashps') {
      const cmd = prepareRpcCommand(settings.api_cmds.getnetworkhashps);

      if (!(cmd.method == '' && cmd.parameters.length == 0)) {
        rpcCommand([{method:cmd.method, parameters: cmd.parameters}], function(response) {
          if (response == `${settings.localization.ex_error}: ${settings.localization.check_console}`)
            return cb('-');
          if (response)
            return cb(convertHashUnits(new Decimal(response.toString())));
          else
            return cb('-');
        });
      } else {
        return cb('-');
      }
    } else {
      return cb('-');
    }
  },

  get_difficulty: function(cb) {
    const cmd = prepareRpcCommand(settings.api_cmds.getdifficulty);

    if (!(cmd.method == '' && cmd.parameters.length == 0)) {
      rpcCommand([{method:cmd.method, parameters: cmd.parameters}], function(response) {
        if (response == `${settings.localization.ex_error}: ${settings.localization.check_console}`)
          return cb(null);
        else
          return cb(response);
      });
    } else {
      return cb(null);
    }
  },

  get_connectioncount: function(cb) {
    const cmd = prepareRpcCommand(settings.api_cmds.getconnectioncount);

    if (!(cmd.method == '' && cmd.parameters.length == 0)) {
      rpcCommand([{method:cmd.method, parameters: cmd.parameters}], function(response) {
        if (response == `${settings.localization.ex_error}: ${settings.localization.check_console}`)
          return cb(null);
        else
          return cb(response);
      });
    } else {
      return cb(null);
    }
  },

  get_masternodelist: function(cb) {
    const cmd = prepareRpcCommand(settings.api_cmds.getmasternodelist);

    if (!(cmd.method == '' && cmd.parameters.length == 0)) {
      rpcCommand([{method:cmd.method, parameters: cmd.parameters}], function(response) {
        if (response == `${settings.localization.ex_error}: ${settings.localization.check_console}`)
          return cb(null);
        else
          return cb(response);
      });
    } else {
      return cb(null);
    }
  },

  get_masternodecount: function(cb) {
    if (
      settings.api_page.public_apis.rpc.getmasternodecount.enabled == true &&
      settings.api_cmds['getmasternodecount'] != null &&
      settings.api_cmds['getmasternodecount'] != ''
    ) {
      const cmd = prepareRpcCommand(settings.api_cmds.getmasternodecount);

      if (!(cmd.method == '' && cmd.parameters.length == 0)) {
        rpcCommand([{method:cmd.method, parameters: cmd.parameters}], function(response) {
          if (response == `${settings.localization.ex_error}: ${settings.localization.check_console}`)
            return cb(null);
          else
            return cb(normalizeMasternodeCount(response));
        });
      } else {
        return cb(null);
      }
    } else {
      return cb(null);
    }
  },

  get_blockcount: function(cb) {
    const cmd = prepareRpcCommand(settings.api_cmds.getblockcount);

    if (!(cmd.method == '' && cmd.parameters.length == 0)) {
      rpcCommand([{method:cmd.method, parameters: cmd.parameters}], function(response) {
        if (response == `${settings.localization.ex_error}: ${settings.localization.check_console}`)
          return cb(null);
        else
          return cb(response);
      });
    } else {
      return cb(null);
    }
  },

  get_blockhash: function(height, cb) {
    const cmd = prepareRpcCommand(settings.api_cmds.getblockhash, (height !== null && height !== undefined && height !== '' ? [parseInt(height)] : []));

    if (!(cmd.method == '' && cmd.parameters.length == 0)) {
      rpcCommand([{method:cmd.method, parameters: cmd.parameters}], function(response) {
        if (response == `${settings.localization.ex_error}: ${settings.localization.check_console}`)
          return cb(null);
        else
          return cb(response);
      });
    } else {
      return cb(null);
    }
  },

  get_block: function(hash, cb) {
    const cmd = prepareRpcCommand(settings.api_cmds.getblock, (hash ? [hash] : []));

    if (!(cmd.method == '' && cmd.parameters.length == 0)) {
      rpcCommand([{method:cmd.method, parameters: cmd.parameters}], function(response) {
        if (response == `${settings.localization.ex_error}: ${settings.localization.check_console}`)
          return cb(null);
        else
          return cb(response);
      });
    } else {
      return cb(null);
    }
  },

  get_block_verbose: function(hash, verbosity, cb) {
    const level = (typeof verbosity === 'number' && Number.isInteger(verbosity) && verbosity >= 0 && verbosity <= 3) ? verbosity : 1;
    const cmd = prepareRpcCommand(settings.api_cmds.getblock, (hash ? [hash, level] : []));

    if (!(cmd.method == '' && cmd.parameters.length == 0)) {
      rpcCommand([{ method: cmd.method, parameters: cmd.parameters }], function(response) {
        if (response == `${settings.localization.ex_error}: ${settings.localization.check_console}`)
          return cb(null);
        else
          return cb(response);
      });
    } else {
      return cb(null);
    }
  },

  get_rawtransaction_with_meta: function(hash, cb) {
    const cmd = prepareRpcCommand(settings.api_cmds.getrawtransaction, (hash ? [hash, 1] : []));

    if (cmd.method == '' && cmd.parameters.length == 0)
      return cb(new Error('getrawtransaction RPC command not configured'), null);

    client.cmd([{ method: cmd.method, params: cmd.parameters }], function(err, response) {
      if (err)
        return cb(err, null);
      return cb(null, response);
    });
  },

  get_rawtransaction: function(hash, cb) {
    const cmd = prepareRpcCommand(settings.api_cmds.getrawtransaction, (hash ? [hash, 1] : []));

    if (!(cmd.method == '' && cmd.parameters.length == 0)) {
      rpcCommand([{method:cmd.method, parameters: cmd.parameters}], function(response) {
        if (response == `${settings.localization.ex_error}: ${settings.localization.check_console}`)
          return cb(null);
        else
          return cb(response);
      });
    } else {
      return cb(null);
    }
  },

  get_maxmoney: function(cb) {
    const cmd = prepareRpcCommand(settings.blockchain_specific.heavycoin.api_cmds.getmaxmoney);

    if (!(cmd.method == '' && cmd.parameters.length == 0)) {
      rpcCommand([{method:cmd.method, parameters: cmd.parameters}], function(response) {
        if (response == `${settings.localization.ex_error}: ${settings.localization.check_console}`)
          return cb(null);
        else
          return cb(response);
      });
    } else {
      return cb(null);
    }
  },

  get_maxvote: function(cb) {
    const cmd = prepareRpcCommand(settings.blockchain_specific.heavycoin.api_cmds.getmaxvote);

    if (!(cmd.method == '' && cmd.parameters.length == 0)) {
      rpcCommand([{method:cmd.method, parameters: cmd.parameters}], function(response) {
        if (response == `${settings.localization.ex_error}: ${settings.localization.check_console}`)
          return cb(null);
        else
          return cb(response);
      });
    } else {
      return cb(null);
    }
  },

  get_vote: function(cb) {
    const cmd = prepareRpcCommand(settings.blockchain_specific.heavycoin.api_cmds.getvote);

    if (!(cmd.method == '' && cmd.parameters.length == 0)) {
      rpcCommand([{method:cmd.method, parameters: cmd.parameters}], function(response) {
        if (response == `${settings.localization.ex_error}: ${settings.localization.check_console}`)
          return cb(null);
        else
          return cb(response);
      });
    } else {
      return cb(null);
    }
  },

  get_phase: function(cb) {
    const cmd = prepareRpcCommand(settings.blockchain_specific.heavycoin.api_cmds.getphase);

    if (!(cmd.method == '' && cmd.parameters.length == 0)) {
      rpcCommand([{method:cmd.method, parameters: cmd.parameters}], function(response) {
        if (response == `${settings.localization.ex_error}: ${settings.localization.check_console}`)
          return cb(null);
        else
          return cb(response);
      });
    } else {
      return cb(null);
    }
  },

  get_reward: function(cb) {
    const cmd = prepareRpcCommand(settings.blockchain_specific.heavycoin.api_cmds.getreward);

    if (!(cmd.method == '' && cmd.parameters.length == 0)) {
      rpcCommand([{method:cmd.method, parameters: cmd.parameters}], function(response) {
        if (response == `${settings.localization.ex_error}: ${settings.localization.check_console}`)
          return cb(null);
        else
          return cb(response);
      });
    } else {
      return cb(null);
    }
  },

  get_estnext: function(cb) {
    const cmd = prepareRpcCommand(settings.blockchain_specific.heavycoin.api_cmds.getnextrewardestimate);

    if (!(cmd.method == '' && cmd.parameters.length == 0)) {
      rpcCommand([{method:cmd.method, parameters: cmd.parameters}], function(response) {
        if (response == `${settings.localization.ex_error}: ${settings.localization.check_console}`)
          return cb(null);
        else
          return cb(response);
      });
    } else {
      return cb(null);
    }
  },

  get_nextin: function(cb) {
    const cmd = prepareRpcCommand(settings.blockchain_specific.heavycoin.api_cmds.getnextrewardwhenstr);

    if (!(cmd.method == '' && cmd.parameters.length == 0)) {
      rpcCommand([{method:cmd.method, parameters: cmd.parameters}], function(response) {
        if (response == `${settings.localization.ex_error}: ${settings.localization.check_console}`)
          return cb(null);
        else
          return cb(response);
      });
    } else {
      return cb(null);
    }
  },

  get_descriptorinfo: function(descriptor, cb) {
    descriptor = 'pkh(' + descriptor.replace(' OP_CHECKSIG', '') + ')';

    const cmd = prepareRpcCommand(settings.blockchain_specific.bitcoin.api_cmds.getdescriptorinfo, (descriptor ? [descriptor] : []));

    if (!(cmd.method == '' && cmd.parameters.length == 0)) {
      rpcCommand([{method:cmd.method, parameters: cmd.parameters}], function(response) {
        if (response == `${settings.localization.ex_error}: ${settings.localization.check_console}`)
          return cb(null);
        else
          return cb(response);
      });
    } else {
      return cb(null);
    }
  },

  get_deriveaddresses: function(descriptor, cb) {
    const cmd = prepareRpcCommand(settings.blockchain_specific.bitcoin.api_cmds.deriveaddresses, (descriptor ? [descriptor] : []));

    if (!(cmd.method == '' && cmd.parameters.length == 0)) {
      rpcCommand([{method:cmd.method, parameters: cmd.parameters}], function(response) {
        if (response == `${settings.localization.ex_error}: ${settings.localization.check_console}`)
          return cb(null);
        else
          return cb(response);
      });
    } else {
      return cb(null);
    }
  },

  balance_supply: function(cb) {
    Address.aggregate([
      { $match: { balance: { $gt: 0 } } },
      { $group: { _id: null, total: { $sum: '$balance' } } }
    ]).then((rows) => {
      const total = (Array.isArray(rows) && rows.length > 0 && rows[0].total != null)
        ? rows[0].total.toString()
        : '0';
      return cb(new Decimal(total));
    }).catch((err) => {
      console.log(err);
      return cb(new Decimal('0'));
    });
  },

  get_supply: function(cb) {
    if (settings.sync.supply == 'HEAVY') {
      const cmd = prepareRpcCommand(settings.blockchain_specific.heavycoin.api_cmds.getsupply);

      if (!(cmd.method == '' && cmd.parameters.length == 0)) {
        rpcCommand([{method:cmd.method, parameters: cmd.parameters}], function(response) {
          if (response == `${settings.localization.ex_error}: ${settings.localization.check_console}`)
            return cb(null);
          else
            return cb(response != null ? new Decimal(response.toString()) : null);
        });
      } else {
        return cb(null);
      }
    } else if (settings.sync.supply == 'GETINFO') {
      const cmd = prepareRpcCommand(settings.api_cmds.getinfo);

      if (!(cmd.method == '' && cmd.parameters.length == 0)) {
        rpcCommand([{method:cmd.method, parameters: cmd.parameters}], function(response) {
          if (!response || response.moneysupply == null || response == `${settings.localization.ex_error}: ${settings.localization.check_console}`)
            return cb(null);
          else
            return cb(new Decimal(response.moneysupply.toString()));
        });
      } else {
        return cb(null);
      }
    } else if (settings.sync.supply == 'BALANCES') {
      module.exports.balance_supply(function(supply) {
        return cb(supply.div(100000000));
      });
    } else if (settings.sync.supply == 'TXOUTSET') {
      const cmd = prepareRpcCommand(settings.api_cmds.gettxoutsetinfo);

      if (!(cmd.method == '' && cmd.parameters.length == 0)) {
        rpcCommand([{method:cmd.method, parameters: cmd.parameters}], function(response) {
          if (!response || response.total_amount == null || response == `${settings.localization.ex_error}: ${settings.localization.check_console}`)
            return cb(null);
          else
            return cb(new Decimal(response.total_amount.toString()));
        });
      } else {
        return cb(null);
      }
    } else if (settings.sync.supply == 'GETBLOCKCHAININFO') {
      const cmd = prepareRpcCommand(settings.api_cmds.getblockchaininfo);

      if (!(cmd.method == '' && cmd.parameters.length == 0)) {
        rpcCommand([{method:cmd.method, parameters: cmd.parameters}], function(response) {
          if (!response || response.moneysupply == null || response == `${settings.localization.ex_error}: ${settings.localization.check_console}`)
            return cb(null);
          else
            return cb(new Decimal(response.moneysupply.toString()));
        });
      } else {
        return cb(null);
      }
    } else {
      coinbase_supply(function(supply) {
        return cb(supply.div(100000000));
      });
    }
  },

  get_peerinfo: function(cb) {
    const cmd = prepareRpcCommand(settings.api_cmds.getpeerinfo);

    if (!(cmd.method == '' && cmd.parameters.length == 0)) {
      rpcCommand([{method:cmd.method, parameters: cmd.parameters}], function(response) {
        if (response == `${settings.localization.ex_error}: ${settings.localization.check_console}`)
          return cb(null);
        else
          return cb(response);
      });
    } else {
      return cb(null);
    }
  },

  verify_message: function(address, signature, message, cb) {
    const cmd = prepareRpcCommand(settings.api_cmds.verifymessage, [address, signature, message]);

    if (!(cmd.method == '' && cmd.parameters.length == 0)) {
      rpcCommand([{method:cmd.method, parameters: cmd.parameters}], function(response) {
        if (response == `${settings.localization.ex_error}: ${settings.localization.check_console}`)
          return cb(null);
        else
          return cb(response);
      });
    } else {
      return cb(null);
    }
  },

  get_geo_location: function(address, cb) {
    request({uri: 'http://ip-api.com/json/' + encodeURIComponent(address) + '?fields=status,message,country,countryCode', json: true, timeout: 10000}, function (error, response, geo) {
      return cb(error, geo);
    });
  },

  is_unique: function(array, object, key_name) {
    for (let i = 0; i < array.length; i++) {
      if (array[i][key_name] === object)
        return i;
    }

    return -1;
  },

  calculate_total: function(vout) {
    let total = new Decimal('0');

    for (let i = 0; i < vout.length; i++)
      total = total.add(new Decimal(vout[i].amount.toString()));

    return total;
  },

  prepare_vout: function(vout, txid, vin, vhidden, cb) {
    let arr_vout = [];
    let arr_vin = vin;
    let tx_type = null;

    try {
      async.eachSeries(vout, function(current_vout, loop) {
        // make sure vout has an address
        if (current_vout.scriptPubKey.type != 'nonstandard' && current_vout.scriptPubKey.type != 'nulldata') {
          // check if this is a zerocoin tx
          if (current_vout.scriptPubKey.type != 'zerocoinmint') {
            const address_list = current_vout.scriptPubKey.addresses;

            // check if there are one or more addresses in the vout
            if (address_list == null || address_list.length == 0) {
              // no addresses defined
              // check if there is a single address defined
              if (current_vout.scriptPubKey.address == null) {
                // no single address defined
                // check if bitcoin features are enabled
                if (settings.blockchain_specific.bitcoin.enabled == true) {
                  // assume the asm value is a P2PK (Pay To Pubkey) public key that should be encoded
                  // as a P2PKH (Pay To Pubkey Hash) address
                  encodeP2PKaddress(current_vout.scriptPubKey.asm, function(p2pkh_address) {
                    // check if the address was encoded properly
                    if (p2pkh_address != null) {
                      // mark this tx as p2pk
                      tx_type = 'p2pk';

                      // process vout addresses and save the updated array
                      arr_vout = processVoutAddresses(p2pkh_address, current_vout.value, arr_vout);
                    } else {
                      // could not decipher the address, save as unknown
                      console.log('Failed to find vout address from tx ' + txid);

                      // process vout addresses and save the updated array
                      arr_vout = processVoutAddresses(['unknown_address'], current_vout.value, arr_vout);
                    }

                    // move to next vout
                    loop();
                  });
                } else {
                  // could not decipher the address, save as unknown and move to next vout
                  console.log('Failed to find vout address from tx ' + txid);

                  // process vout addresses and save the updated array
                  arr_vout = processVoutAddresses(['unknown_address'], current_vout.value, arr_vout);

                  // move to next vout
                  loop();
                }
              } else {
                // process vout addresses and save the updated array
                arr_vout = processVoutAddresses([current_vout.scriptPubKey.address], current_vout.value, arr_vout);

                // move to next vout
                loop();
              }
            } else {
              // process vout addresses and save the updated array
              arr_vout = processVoutAddresses(address_list, current_vout.value, arr_vout);

              // move to next vout
              loop();
            }
          } else {
            // TODO: add support for zerocoin transactions
            console.log('Zerocoin tx found. skipping for now as it is unsupported');
            tx_type = "zerocoin";
            loop();
          }
        } else {
          // no address, move to next vout
          loop();
        }
      }, function() {
        // check if zksnarks is enabled and there are any hidden/anonymous outputs
        if (settings.blockchain_specific.zksnarks.enabled == true && vhidden != null && vhidden.length > 0) {
          const hidden_address = 'hidden_address';
          tx_type = 'zksnarks';

          // loop through all hidden/anonymous outputs
          async.eachSeries(vhidden, function(current_vhidden, loop) {
            if (current_vhidden.vpub_old > 0) {
              // process vout addresses and save the updated array
              arr_vout = processVoutAddresses([hidden_address], current_vhidden.vpub_old, arr_vout);

              // move to next vout
              loop();
            } else {
              const amount_sat = module.exports.convert_to_satoshi(new Decimal(current_vhidden.vpub_new.toString()));
              const index = module.exports.is_unique(arr_vin, hidden_address, 'addresses');

              if ((!vout || vout.length == 0) && (!vin || vin.length == 0)) {
                // hidden sender is sending to hidden recipient
                // the sent and received values are not known in this case. only the fee paid is known and subtracted from the sender.
                // process vout addresses and save the updated array
                arr_vout = processVoutAddresses([hidden_address], 0, arr_vout);

                // add a private send address with the known amount sent
                if (index == -1) {
                  // add hidden address to array
                  arr_vin.push({addresses: hidden_address, amount: amount_sat});
                } else {
                  // update hidden address amount in array
                  arr_vin[index].amount = arr_vin[index].amount.add(amount_sat);
                }

                // move to next vout
                loop();
              } else {
                // add a private send address with the known amount sent
                if (index == -1) {
                  // add hidden address to array
                  arr_vin.push({addresses: hidden_address, amount: amount_sat});
                } else {
                  // update hidden address amount in array
                  arr_vin[index].amount = arr_vin[index].amount.add(amount_sat);
                }

                // move to next vout
                loop();
              }
            }
          }, function() {
            // finished updating hidden vout data
            finalize_vout(vout[0], arr_vout, arr_vin, tx_type, txid, function(final_arr_vout, final_arr_vin, final_tx_type) {
              return cb(final_arr_vout, final_arr_vin, final_tx_type);
            });
          });
        } else {
          // finalize vout data
          finalize_vout(vout[0], arr_vout, arr_vin, tx_type, txid, function(final_arr_vout, final_arr_vin, final_tx_type) {
            return cb(final_arr_vout, final_arr_vin, final_tx_type);
          });
        }
      });
    } catch(err) {
      // check if a "Maximum call stack size exceeded" error occurred
      if (err instanceof RangeError && /Maximum call stack size exceeded/i.test(err.message)) {
        // return invalid results with error msg
        return cb(null, null, 'StackSizeError');
      } else {
        // any other error should be output normally
        throw err;
      }
    }
  },

  prepare_vin: function(tx, cb) {
    let arr_vin = [];
    let tx_type = null;
    let fatal_err = null;

    if (!tx || !Array.isArray(tx.vin))
      return cb(arr_vin, tx_type, null);

    async.eachSeries(tx.vin, function(vin, loop) {
      get_input_addresses(vin, tx.vout, function(addresses, tx_type_vin, input_err) {
        if (input_err) {
          fatal_err = input_err;
          return loop(input_err);
        }

        // check if the tx type is set
        if (tx_type_vin != null) {
          // set the tx type return value
          tx_type = tx_type_vin;
        }

        if (addresses && addresses.length) {
          const amount_sat = module.exports.convert_to_satoshi(addresses[0].amount);
          const index = module.exports.is_unique(arr_vin, addresses[0].hash, 'addresses');

          if (index == -1)
            arr_vin.push({addresses: addresses[0].hash, amount: amount_sat});
          else
            arr_vin[index].amount = arr_vin[index].amount.add(amount_sat);

          loop();
        } else {
          const err = new Error('Failed to find vin address from tx ' + tx.txid);
          fatal_err = err;
          loop(err);
        }
      });
    }, function() {
      return cb(arr_vin, tx_type, fatal_err);
    });
  },

  _isProcessAlive: function(pid, killFn) {
    if (!Number.isInteger(pid) || pid <= 0)
      return false;

    const checker = killFn || process.kill;
    try {
      checker(pid, 0);
      return true;
    } catch (err) {
      if (err && err.code === 'EPERM')
        return true;
      return false;
    }
  },

  create_lock: function(lock, opts) {
    const fs = require('fs');
    const path = require('path');
    const crypto = require('crypto');

    if (typeof lock !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(lock)) {
      console.log('Error: Invalid lock name: %s', lock);
      return false;
    }

    const lockDir = (opts && opts.lockDir) ? opts.lockDir : path.join(path.dirname(__dirname), 'tmp');
    const pidFile = path.join(lockDir, `${lock}.pid`);
    const pidValue = (opts && Number.isInteger(opts.pid)) ? opts.pid : process.pid;
    const graceMs = (opts && typeof opts.graceMs === 'number') ? opts.graceMs : 2000;
    const killFn = (opts && opts.killFn) ? opts.killFn : process.kill;
    const nowFn = (opts && opts.nowFn) ? opts.nowFn : Date.now;

    try {
      fs.mkdirSync(lockDir, { recursive: true });
    } catch (err) {
      console.log('Error: Unable to create lock directory: %s', lockDir);
      return false;
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      const nonce = crypto.randomBytes(6).toString('hex');
      const tmpPath = path.join(lockDir, `.${lock}.${pidValue}.${nonce}.tmp`);

      let fd = null;
      try {
        fd = fs.openSync(tmpPath, 'wx', 0o600);
        fs.writeSync(fd, `${pidValue}\n`, 0, 'utf8');
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = null;

        fs.linkSync(tmpPath, pidFile);
        try { fs.unlinkSync(tmpPath); } catch (_) {}
        return true;
      } catch (err) {
        if (fd !== null) {
          try { fs.closeSync(fd); } catch (_) {}
        }
        try { fs.unlinkSync(tmpPath); } catch (_) {}

        if (err && err.code === 'EEXIST' && attempt === 0) {
          const state = inspectLockFile(pidFile, { graceMs, killFn, nowFn });
          if (state.status === 'stale' && reclaimStaleLock(pidFile, lockDir, state, { graceMs, killFn, nowFn }))
            continue;
          return false;
        }

        if (err && err.code !== 'EEXIST')
          console.log('Error: Unable to create lock: %s (%s)', pidFile, err.message);
        return false;
      }
    }

    return false;
  },

  remove_lock: function(lock, opts) {
    const fs = require('fs');
    const path = require('path');

    if (typeof lock !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(lock))
      return false;

    const lockDir = (opts && opts.lockDir) ? opts.lockDir : path.join(path.dirname(__dirname), 'tmp');
    const pidFile = path.join(lockDir, `${lock}.pid`);

    try {
      fs.unlinkSync(pidFile);
      return true;
    } catch (err) {
      if (err && err.code === 'ENOENT')
        return true;
      console.log('Error: Unable to remove lock: %s', pidFile);
      return false;
    }
  },

  is_locked: function(lock_array, silent = false, opts) {
    const fs = require('fs');
    const path = require('path');
    const lockDir = (opts && opts.lockDir) ? opts.lockDir : path.join(path.dirname(__dirname), 'tmp');
    const graceMs = (opts && typeof opts.graceMs === 'number') ? opts.graceMs : 2000;
    const killFn = (opts && opts.killFn) ? opts.killFn : process.kill;
    const nowFn = (opts && opts.nowFn) ? opts.nowFn : Date.now;

    for (let i = 0; i < lock_array.length; i++) {
      const lockName = lock_array[i];
      if (typeof lockName !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(lockName))
        continue;

      const pidFile = path.join(lockDir, `${lockName}.pid`);
      if (!fs.existsSync(pidFile))
        continue;

      const state = inspectLockFile(pidFile, { graceMs, killFn, nowFn });

      if (state.status === 'stale') {
        const reclaimed = reclaimStaleLock(pidFile, lockDir, state, { graceMs, killFn, nowFn });
        if (reclaimed)
          continue;

        // Fail closed unless the file is confirmed gone (reclaimed by another process)
        const afterState = inspectLockFile(pidFile, { graceMs, killFn, nowFn });
        if (afterState.status === 'missing')
          continue;

        if (!silent)
          console.log(`${lockName} lock could not be reclaimed safely..`);
        return true;
      }

      if (!silent)
        console.log(`${lockName} script is running..`);

      return true;
    }

    return false;
  },

  create_mongo_tools_config: function(password) {
    if (password == null || password === '')
      return null;

    const fs = require('fs');
    const os = require('os');
    const path = require('path');

    ensureMongoConfigExitCleanup();

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eiquidus-mongo-'));
    try {
      fs.chmodSync(tempDir, 0o700);
      const configFile = path.join(tempDir, 'config.yaml');
      // JSON double-quoted string is valid YAML 1.2 and safely escapes special characters
      const content = `password: ${JSON.stringify(String(password))}\n`;
      fs.writeFileSync(configFile, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      try {
        fs.chmodSync(configFile, 0o600);
      } catch {
        // ignore chmod issues on platforms that do not enforce POSIX modes (e.g. Windows)
      }
      const configInfo = { tempDir, configFile };
      activeMongoConfigDirs.add(tempDir);
      return configInfo;
    } catch (err) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure on error path
      }
      throw err;
    }
  },

  remove_mongo_tools_config: function(configInfo) {
    if (!configInfo || !configInfo.tempDir)
      return;
    const fs = require('fs');
    activeMongoConfigDirs.delete(configInfo.tempDir);
    try {
      fs.rmSync(configInfo.tempDir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  },

  get_market_currency_code: function() {
    let currency = '';

    // check if the market price is being updated by coingecko api
    if (settings.markets_page.market_price == 'COINGECKO') {
      currency = (settings.markets_page.coingecko_currency == null || settings.markets_page.coingecko_currency == '' ? '' : settings.markets_page.coingecko_currency);
    } else if (settings.markets_page.default_exchange.trading_pair != null && settings.markets_page.default_exchange.trading_pair.indexOf('/') > -1) {
      currency = settings.markets_page.default_exchange.trading_pair.split('/')[1];
    }

    return currency;
  },

  format_decimal_string: function(dec, { minFractionDigits = 2, maxFractionDigits = 8 } = {}) {
    // dec is a Decimal instance
    let s = dec.toFixed(maxFractionDigits); // string with up to maxFractionDigits
    const neg = s.startsWith('-');

    if (neg)
      s = s.slice(1);

    let [int, frac = ''] = s.split('.');

    // trim trailing zeros but keep at least minFractionDigits
    while (frac.length > minFractionDigits && frac.endsWith('0'))
      frac = frac.slice(0, -1);

    // add grouping to integer part
    int = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

    return neg ? `-${int}${frac ? '.'+frac : ''}` : `${int}${frac ? '.'+frac : ''}`;
  }
};