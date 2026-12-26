const mongoose = require('mongoose');
const Stats = require('../models/stats');
const Markets = require('../models/markets');
const Masternode = require('../models/masternode');
const Address = require('../models/address');
const AddressTx = require('../models/addresstx');
const Tx = require('../models/tx');
const Orphans = require('../models/orphans');
const Richlist = require('../models/richlist');
const Peers = require('../models/peers');
const Heavy = require('../models/heavy');
const NetworkHistory = require('../models/networkhistory');
const ClaimAddress = require('../models/claimaddress');
const lib = require('./explorer');
const settings = require('./settings');
const security = require('./security');
const peerUtils = require('./peers');
const { createTtlCache } = require('./cache');
const fs = require('fs');
const async = require('async');
const Decimal = require('decimal.js');

const TARGET_SCHEMA_VERSION = 2;
const syncMsgCache = createTtlCache({ ttlMs: 2000, maxEntries: 4 });
const SYNC_MSG_CACHE_KEY = 'show_sync_message';

function find_address(hash, caseSensitive, cb) {
  const normalized = security.normalizeAddressQuery(hash);
  if (!normalized)
    return cb();

  // Exact indexed lookup using Base58Check (case-sensitive) / Bech32 (lowercase canonical) rules
  Address.findOne({ a_id: normalized }).lean().then((address) => {
    if (address)
      return cb(address);
    else
      return cb();
  }).catch((err) => {
    console.log(err);
    return cb();
  });
}

function find_claim_name(hash, cb) {
  const normalized = security.normalizeAddressQuery(hash);
  if (!normalized)
    return cb();

  ClaimAddress.findOne({ a_id: normalized }).lean().then((claim_address) => {
    if (claim_address)
      return cb(claim_address.claim_name);
    else
      return cb();
  }).catch((err) => {
    console.log(err);
    return cb();
  });
}

function find_richlist(coin, cb) {
  Richlist.findOne({coin: coin}).lean().then((richlist) => {
    if (richlist)
      return cb(richlist);
    else
      return cb();
  }).catch((err) => {
    console.log(err);
    return cb();
  });
}

function find_tx(txid, cb) {
  Tx.findOne({txid: txid}).select('-_id -__v').lean().then((tx) => {
    if (tx) {
      // convert total field from Decimal128 to string
      if (tx.total != null && typeof tx.total === 'object' && typeof tx.total.toString === 'function')
        tx.total = tx.total.toString();
      else if (tx.total != null)
        tx.total = String(tx.total);

      return cb(tx);
    } else
      return cb(null);
  }).catch((err) => {
    console.log(err);
    return cb(null);
  });
}

function get_market_data(market, coin_symbol, pair_symbol, cb) {
  if (fs.existsSync('./lib/markets/' + market + '.js')) {
    exMarket = require('./markets/' + market);

    exMarket.get_data({coin: coin_symbol, exchange: pair_symbol, api_error_msg: settings.localization.mkt_unexpected_api_data}, function(err, obj) {
      return cb(err, obj);
    });
  } else
    return cb(null);
}

function check_add_db_field(model_obj, field_name, default_value, cb) {
  // determine if a particular field is missing in any document in the collection
  model_obj.findOne({ [field_name]: { $exists: false } }).then((model_data) => {
    if (model_data) {
      // add field only to documents that do not already have it
      model_obj.updateMany(
        { [field_name]: { $exists: false } },
        { $set: { [field_name]: default_value } }
      ).then(() => {
        return cb(true, null);
      }).catch((err) => {
        console.log(err);
        return cb(false, err);
      });
    } else
      return cb(false, null);
  }).catch((err) => {
    console.log(err);
    return cb(false, err);
  });
}

function check_rename_db_field(model_obj, old_field_name, new_field_name, cb) {
  // determine if the old field exists in any document in the collection
  model_obj.findOne({ [old_field_name]: { $exists: true } }).then((model_data) => {
    if (model_data) {
      // rename field only on documents that have the old field
      model_obj.updateMany(
        { [old_field_name]: { $exists: true } },
        { $rename: { [old_field_name]: new_field_name } },
        { strict: false }
      ).then(() => {
        return cb(true, null);
      }).catch((err) => {
        console.log(err);
        return cb(false, err);
      });
    } else
      return cb(false, null);
  }).catch((err) => {
    console.log(err);
    return cb(false, err);
  });
}

function check_remove_db_field(model_obj, field_name, cb) {
  // determine if a particular field exists in any document in the collection
  model_obj.findOne({ [field_name]: { $exists: true } }).then((model_data) => {
    if (model_data) {
      // remove field only from documents that have it
      model_obj.updateMany(
        { [field_name]: { $exists: true } },
        { $unset: { [field_name]: 1 } },
        { strict: false }
      ).then(() => {
        return cb(true, null);
      }).catch((err) => {
        console.log(err);
        return cb(false, err);
      });
    } else
      return cb(false, null);
  }).catch((err) => {
    console.log(err);
    return cb(false, err);
  });
}

function init_markets(cb) {
  let installed_markets = [];

  // check if markets/exchanges feature is enabled
  if (settings.markets_page.enabled == true) {
    let marketCounter = 0;

    // loop through and test all exchanges defined in the settings.json file
    Object.keys(settings.markets_page.exchanges).forEach(function (key, index, map) {
      // check if market is enabled via settings
      if (settings.markets_page.exchanges[key].enabled == true) {
        // check if exchange is installed/supported
        if (module.exports.fs.existsSync('./lib/markets/' + key + '.js')) {
          // check if there are any trading pairs
          if (settings.markets_page.exchanges[key].trading_pairs.length > 0) {
            let pairCounter = 0;

            // loop through all trading pairs
            settings.markets_page.exchanges[key].trading_pairs.forEach(function (pair_key, pair_index, pair_map) {
              // split the pair data
              let split_pair = pair_key.toUpperCase().split('/');

              // check if this is a valid trading pair
              if (split_pair.length == 2) {
                // add this pair to the list of installed markets
                installed_markets.push({
                  market: key,
                  coin_symbol: split_pair[0],
                  pair_symbol: split_pair[1]
                });

                // lookup the exchange in the market collection
                module.exports.check_market(key, split_pair[0], split_pair[1], function(market, exists) {
                  // check if exchange trading pair exists in the market collection
                  if (!exists) {
                    // exchange doesn't exist in the market collection so add a default definition now
                    console.log(`${settings.localization.creating_initial_entry.replace('{1}', `${market}[${split_pair[0]}/${split_pair[1]}]`)}.. ${settings.localization.please_wait}..`);

                    module.exports.create_market(split_pair[0], split_pair[1], market, function() {
                      pairCounter++;

                      // check if all pairs have been tested
                      if (pairCounter == settings.markets_page.exchanges[key].trading_pairs.length)
                        marketCounter++;

                      // check if all exchanges have been tested
                      if (marketCounter == Object.keys(settings.markets_page.exchanges).length) {
                        // finished initializing markets
                        return cb(installed_markets);
                      }
                    });
                  } else {
                    pairCounter++;

                    // check if all pairs have been tested
                    if (pairCounter == settings.markets_page.exchanges[key].trading_pairs.length)
                      marketCounter++;
                  }

                  // check if all exchanges have been tested
                  if (marketCounter == Object.keys(settings.markets_page.exchanges).length) {
                    // finished initializing markets
                    return cb(installed_markets);
                  }
                });
              } else {
                pairCounter++;

                // check if all pairs have been tested
                if (pairCounter == settings.markets_page.exchanges[key].trading_pairs.length)
                  marketCounter++;
              }
            });
          } else
            marketCounter++;
        } else
          marketCounter++;
      } else
        marketCounter++;
    });

    // check if all exchanges have been tested
    if (marketCounter == Object.keys(settings.markets_page.exchanges).length) {
      // finished initializing markets
      return cb(installed_markets);
    }
  } else
    return cb(installed_markets);
}

function remove_inactive_markets(installed_markets, cb) {
  // lookup the list of markets in the database collection
  Markets.find({}).then((db_markets) => {
    // check if the database has any markets installed
    if (db_markets != null && db_markets.length > 0) {
      // loop through the list of markets in the database
      async.eachSeries(db_markets, function(current_market, market_loop) {
        // check if this market is installed
        if (installed_markets.findIndex(x => x.market.toUpperCase() == current_market.market.toUpperCase() && x.coin_symbol.toUpperCase() == current_market.coin_symbol.toUpperCase() && x.pair_symbol.toUpperCase() == current_market.pair_symbol.toUpperCase()) == -1) {
          // remove this market from the database because it is not installed or active
          Markets.deleteOne({market: current_market.market, coin_symbol: current_market.coin_symbol, pair_symbol: current_market.pair_symbol}).then(() => {
            // move to the next market record
            market_loop();
          }).catch((err) => {
            console.log(err);

            // move to the next market record
            market_loop();
          });
        } else {
          // move to the next market record
          market_loop();
        }
      }, function() {
        // finished removing inactive markets
        return cb();
      });
    } else
      return cb();
  }).catch((err) => {
    console.log(err);
    return cb();
  });
}

function init_heavy(cb) {
  if (settings.blockchain_specific.heavycoin.enabled == true) {
    module.exports.check_heavy(settings.coin.name, function(exists) {
      if (exists == false) {
        console.log(`${settings.localization.creating_initial_entry.replace('{1}', 'heavycoin')}.. ${settings.localization.please_wait}..`);
        module.exports.create_heavy(settings.coin.name, function() {
          return cb();
        });
      } else
        return cb();
    });
  } else
    return cb();
}

function init_claimaddress(coin, cb, deps) {
  const statsModel = (deps && deps.Stats) || Stats;
  const addressModel = (deps && deps.Address) || Address;
  const claimModel = (deps && deps.ClaimAddress) || ClaimAddress;
  const removeFieldFn = (deps && deps.check_remove_db_field) || check_remove_db_field;

  statsModel.findOne({ coin: coin }).then((stats) => {
    const newer_claim_address = Boolean(stats && stats.newer_claim_address === true);
    if (newer_claim_address)
      return cb(true, null);

    addressModel.find({ $and: [{ name: { $ne: '' } }, { name: { $ne: null } }] }).exec().then((addresses) => {
      let firstErr = null;

      async.eachSeries(addresses, function(current_address, address_loop) {
        const normalizedId = security.normalizeAddressQuery(current_address.a_id) || current_address.a_id;
        claimModel.updateOne(
          { a_id: normalizedId },
          { $set: { claim_name: current_address.name } },
          { upsert: true }
        ).then(() => {
          address_loop();
        }).catch((err) => {
          console.log(err);
          if (!firstErr)
            firstErr = err;
          address_loop();
        });
      }, function() {
        if (firstErr) {
          console.error('ClaimAddress migration encountered errors; preserving Address.name for retry:', firstErr);
          return cb(false, firstErr);
        }

        // Only unset Address.name after every ClaimAddress write succeeded
        removeFieldFn(addressModel, 'name', function(_removed, removeErr) {
          if (removeErr) {
            console.error('Failed to remove Address.name after ClaimAddress migration:', removeErr);
            return cb(false, removeErr);
          }

          statsModel.updateOne({ coin: coin }, { $set: { newer_claim_address: true } }).then(() => {
            return cb(true, null);
          }).catch((err) => {
            console.log(err);
            return cb(false, err);
          });
        });
      });
    }).catch((err) => {
      console.log(err);
      return cb(false, err);
    });
  }).catch((err) => {
    console.log(err);
    return cb(false, err);
  });
}

function init_plugins(coin, cb) {
  // check if there are any defined plugins in the settings
  if (settings.plugins.allowed_plugins != null && settings.plugins.allowed_plugins.length > 0) {
    let checkedPlugins = 0;

    // loop through all plugins defined in the settings
    settings.plugins.allowed_plugins.forEach(function (plugin) {
      // check if this plugin is enabled
      if (!plugin.enabled) {
        checkedPlugins++;

        if (checkedPlugins == settings.plugins.allowed_plugins.length)
          return cb();
      } else {
        const pluginName = (plugin.plugin_name == null ? '' : plugin.plugin_name);

        // check if the plugin exists in the plugins directory
        if (!fs.existsSync(`./plugins/${pluginName}`)) {
          console.log(`WARNING: Plugin '${pluginName}' is not installed in the plugins directory`);

          checkedPlugins++;

          if (checkedPlugins == settings.plugins.allowed_plugins.length)
            return cb();
        } else {
          // check if the plugin's server_functions file exists
          if (!fs.existsSync(`./plugins/${pluginName}/lib/server_functions.js`)) {
            console.log(`WARNING: Plugin '${pluginName}' is missing the /lib/server_functions.js file`);

            checkedPlugins++;

            if (checkedPlugins == settings.plugins.allowed_plugins.length)
              return cb();
          } else {
            // load the server_functions.js file from the plugin
            const serverFunctions = require(`../plugins/${pluginName}/lib/server_functions`);

            // check if the plugin_load function exists
            if (typeof serverFunctions.plugin_load !== 'function') {
              console.log(`WARNING: Plugin '${pluginName}' is missing the plugin_load function`);

              checkedPlugins++;

              if (checkedPlugins == settings.plugins.allowed_plugins.length)
                return cb();
            } else {
              // call the plugin_load function to initialize the plugin
              serverFunctions.plugin_load(coin, function() {
                checkedPlugins++;

                if (checkedPlugins == settings.plugins.allowed_plugins.length)
                  return cb();
              });
            }
          }
        }
      }
    });
  } else
    return cb();
}

// find masternode by txid and 
function find_masternode(txhash, addr, cb) {
  Masternode.findOne({ txhash: txhash, addr: addr }).then((masternode) => {
    if (masternode)
      return cb(masternode);
    else
      return cb(null);
  }).catch((err) => {
    console.log(err);
    return cb(null);
  });
}

function after_update_claim_name(hash, claim_name, cb) {
  // update claim name in richlist
  module.exports.update_richlist_claim_name(hash, claim_name, function() {
    // update claim name in masternode list
    module.exports.update_masternode_claim_name(hash, claim_name, function() {
      return cb();
    });
  });
}

function extract_reward_addresses(tx) {
  if (
    tx != null &&
    tx.vout != null &&
    (
      tx.vin == null ||
      tx.vin.length === 0 ||
      (
        tx.vin.length === 1 &&
        tx.vin[0].addresses === 'coinbase' &&
        tx.vin[0].amount != 0
      ) ||
      (tx.tx_type != null && tx.tx_type.indexOf('pos') !== -1)
    )
  ) {
    if (tx.tx_type != null && tx.tx_type.indexOf('pos') !== -1) {
      const dev_fund_address = (settings.blockchain_specific.coinstake != null ? settings.blockchain_specific.coinstake.dev_fund_address : null);
      return tx.vout
        .filter(v => v.addresses != null && v.amount > 0)
        .filter(v => !(dev_fund_address != null && dev_fund_address !== '' && v.addresses === dev_fund_address))
        .map(v => v.addresses);
    }
    return tx.vout.map(v => v.addresses);
  }
  return [];
}

function convertToDecimal128(value, mode) {
  if (value == null)
    return mongoose.Types.Decimal128.fromString('0');

  if (typeof value === 'object' && value._bsontype === 'Decimal128')
    return value;

  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      return mongoose.Types.Decimal128.fromString('0');
    if (mode === 'integer') {
      const dec = new Decimal(value).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
      return mongoose.Types.Decimal128.fromString(dec.toFixed(0));
    }
    // JS Number shortest-round-trip string + toDecimalPlaces(8) strips IEEE-754 tail noise
    // (e.g. 0.30000000000000004 -> 0.3) without truncating 16-digit values like 62543210.12345678
    const clean = new Decimal(value.toString()).toDecimalPlaces(8);
    return mongoose.Types.Decimal128.fromString(clean.toFixed());
  }

  // MongoDB Long / Int32 / numeric string
  const rawStr = (typeof value === 'object' && typeof value.toString === 'function')
    ? value.toString().trim()
    : String(value).trim();
  if (rawStr === '' || rawStr === '[object Object]')
    return mongoose.Types.Decimal128.fromString('0');

  const dec = new Decimal(rawStr);
  if (!dec.isFinite())
    return mongoose.Types.Decimal128.fromString('0');

  if (mode === 'integer')
    return mongoose.Types.Decimal128.fromString(dec.toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed(0));

  return mongoose.Types.Decimal128.fromString(dec.toDecimalPlaces(8).toFixed());
}

function buildNonDecimalFilter(fields) {
  return {
    $or: fields.map((field) => ({
      $expr: { $ne: [{ $type: `$${field}` }, 'decimal'] }
    }))
  };
}

function needs_decimal_migration(cb, deps) {
  const models = [
    { model: (deps && deps.Address) || Address, fields: ['received', 'sent', 'balance'] },
    { model: (deps && deps.AddressTx) || AddressTx, fields: ['amount'] },
    { model: (deps && deps.Tx) || Tx, fields: ['total'] },
    { model: (deps && deps.Stats) || Stats, fields: ['supply', 'last_price', 'last_usd_price'] }
  ];

  let needed = false;
  async.eachSeries(models, function(entry, next) {
    if (needed)
      return next();
    // Mongoose projection is the 2nd argument directly (not nested under { projection: ... })
    entry.model.findOne(buildNonDecimalFilter(entry.fields), { _id: 1 }).then((doc) => {
      if (doc)
        needed = true;
      next();
    }).catch((err) => {
      next(err);
    });
  }, function(err) {
    if (err) {
      console.log(err);
      return cb(err);
    }
    return cb(null, needed);
  });
}

async function migrateCollectionToDecimal128(model, fields, mode, batchSize = 500) {
  const filter = buildNonDecimalFilter(fields);
  const projection = { _id: 1 };
  for (const field of fields)
    projection[field] = 1;

  // Use raw collection reads so Mongoose schema getters/casters do not hide raw BSON double values
  const collection = model.collection || model;
  const cursor = collection.find(filter, { projection });
  let ops = [];

  for await (const doc of cursor) {
    const $set = {};
    let changed = false;
    for (const field of fields) {
      const rawVal = doc[field];
      if (rawVal != null && typeof rawVal === 'object' && rawVal._bsontype === 'Decimal128')
        continue;
      $set[field] = convertToDecimal128(rawVal, mode);
      changed = true;
    }
    if (changed) {
      ops.push({
        updateOne: {
          filter: { _id: doc._id },
          update: { $set }
        }
      });
    }
    if (ops.length >= batchSize) {
      await collection.bulkWrite(ops, { ordered: false });
      ops = [];
    }
  }

  if (ops.length > 0)
    await collection.bulkWrite(ops, { ordered: false });
}

function migrate_numeric_fields_to_decimal128(cb, deps) {
  const tasks = [
    { model: (deps && deps.Address) || Address, fields: ['received', 'sent', 'balance'], mode: 'integer' },
    { model: (deps && deps.AddressTx) || AddressTx, fields: ['amount'], mode: 'integer' },
    { model: (deps && deps.Tx) || Tx, fields: ['total'], mode: 'integer' },
    { model: (deps && deps.Stats) || Stats, fields: ['supply', 'last_price', 'last_usd_price'], mode: 'fractional' }
  ];

  async.eachSeries(tasks, function(task, next) {
    migrateCollectionToDecimal128(task.model, task.fields, task.mode).then(() => next()).catch(next);
  }, function(err) {
    if (err) {
      console.log(err);
      return cb(err);
    }
    return cb(null);
  });
}

function check_number_vs_decimal(cb) {
  needs_decimal_migration(function(err, needed) {
    if (err)
      return cb(err);
    else if (!needed)
      return cb();

    migrate_numeric_fields_to_decimal128(cb);
  });
}

function countDecimals(value) {
  const num = Number(value);
  if (!Number.isFinite(num))
    return 0;
  const text = num.toString();

  if (text.indexOf('e-') > -1) {
    const exp = parseInt(text.split('e-')[1], 10);
    const mantissa = text.split('e-')[0];
    const fracLen = mantissa.indexOf('.') > -1 ? mantissa.split('.')[1].length : 0;
    return exp + fracLen;
  }
  if (Math.floor(num) !== num) {
    const parts = text.split('.');
    return parts.length > 1 ? parts[1].length : 0;
  }
  return 0;
}

function getNetHashUnits() {
  let networkSuffix = '';

  switch (settings.shared_pages.page_header.panels.network_panel.nethash_units) {
    case 'K':
      networkSuffix='(KH/s)';
      break;
    case 'M':
      networkSuffix='(MH/s)';
      break;
    case 'G':
      networkSuffix='(GH/s)';
      break;
    case 'T':
      networkSuffix='(TH/s)';
      break;
    case 'P':
      networkSuffix='(PH/s)';
      break;
    case 'H':
      networkSuffix='(H/s)';
      break;
  }

  return networkSuffix;
}

function formatNetworkChartValue(val, roundDecimals, lbl) {
  let max = 20;

  if (roundDecimals != -1)
    max = roundDecimals;
  else {
    const decimalCount = countDecimals(val || 0);

    if (decimalCount < max)
      max = decimalCount;
  }

  return lib.format_decimal_string(new Decimal((val || 0).toString()), { minFractionDigits: 0, maxFractionDigits: max }) + (lbl == 'Hashrate' ? ' ' + getNetHashUnits() : '');
}

module.exports = {
  // initialize DB
  connect: function(database, cb) {
    mongoose.set('strictQuery', true);
    mongoose.set('updatePipeline', true);

    if (database == null)
      database = 'mongodb://' + encodeURIComponent(settings.dbsettings.user) +
        ':' + encodeURIComponent(settings.dbsettings.password) +
        '@' + settings.dbsettings.address +
        ':' + settings.dbsettings.port +
        '/' + settings.dbsettings.database;

    mongoose.connect(database).then(() => {
      return cb();
    }).catch((err) => {
      console.log('Error: Unable to connect to database: %s', err);
      // POSIX-safe exit code (78 = EX_CONFIG); previously 999 which truncated to 231
      process.exit(78);
    });
  },

  check_show_sync_message: function() {
    const cached = syncMsgCache.get(SYNC_MSG_CACHE_KEY);
    if (cached !== undefined)
      return cached;
    const exists = fs.existsSync('./tmp/show_sync_message.tmp');
    return syncMsgCache.set(SYNC_MSG_CACHE_KEY, exists);
  },

  invalidate_sync_message_cache: function() {
    syncMsgCache.delete(SYNC_MSG_CACHE_KEY);
  },

  update_claim_name: function(hash, claim_name, cb) {
    // check if the address has received coins before by looking up the address in the local database
    module.exports.get_address(hash, false, function(address) {
      // check if the address was found in the local database
      if (address) {
        const canonicalId = address.a_id;
        // check if the claim name is being removed
        if (claim_name == null || claim_name == '') {
          // remove the claim name
          ClaimAddress.findOneAndDelete({a_id: canonicalId}).then(() => {
            // run processes after the claim name has been updated
            after_update_claim_name(canonicalId, claim_name, function() {
              return cb('');
            });
          }).catch((err) => {
            console.log(err);
            return cb(err);
          });
        } else {
          // add or update the claim name
          ClaimAddress.updateOne({a_id: canonicalId}, {
            a_id: canonicalId,
            claim_name: claim_name
          }, {
            upsert: true
          }).then(() => {
            // run processes after the claim name has been updated
            after_update_claim_name(canonicalId, claim_name, function() {
              return cb('');
            });
          }).catch((err) => {
            console.log(err);
            return cb(err);
          });
        }
      } else
        return cb('no_address');
    });
  },

  update_richlist_claim_name: function(hash, claim_name, cb) {
    // check if the richlist is enabled
    if (settings.richlist_page.enabled == true) {
      const normalized = security.normalizeAddressQuery(hash) || hash;
      module.exports.get_richlist(settings.coin.name, function(richlist) {
        if (!richlist)
          return cb('');

        let updated = false;
        const receivedList = Array.isArray(richlist.received) ? richlist.received : [];
        const balanceList = Array.isArray(richlist.balance) ? richlist.balance : [];

        for (let r = 0; r < receivedList.length; r++) {
          if (receivedList[r] && receivedList[r].a_id == normalized) {
            receivedList[r].claim_name = claim_name;
            updated = true;
          }
        }

        for (let b = 0; b < balanceList.length; b++) {
          if (balanceList[b] && balanceList[b].a_id == normalized) {
            balanceList[b].claim_name = claim_name;
            updated = true;
          }
        }

        if (updated) {
          Richlist.updateOne({ coin: settings.coin.name }, {
            $set: {
              received: receivedList,
              balance: balanceList
            }
          }).then(() => cb('')).catch((err) => {
            console.log(err);
            return cb('');
          });
        } else {
          return cb('');
        }
      });
    } else {
      return cb('');
    }
  },

  update_masternode_claim_name: function(hash, claim_name, cb) {
    if (settings.masternodes_page.enabled == true) {
      const normalized = security.normalizeAddressQuery(hash) || hash;
      Masternode.updateMany({ addr: normalized }, {
        $set: { claim_name: claim_name }
      }).then(() => cb('')).catch((err) => {
        console.log(err);
        return cb('');
      });
    } else {
      return cb('');
    }
  },

  check_txes: function(cb) {
    Tx.findOne({}).then((tx) => {
      if (tx) {
        // collection has data
        check_add_db_field(Tx, 'tx_type', null, function(_c1, err1) {
          check_add_db_field(Tx, 'op_return', null, function(_c2, err2) {
            check_add_db_field(Tx, 'algo', null, function(_c3, err3) {
              return cb(true, err1 || err2 || err3 || null);
            });
          });
        });
      } else
        return cb(false, null);
    }).catch((err) => {
      console.log(err);
      return cb(false, err);
    });
  },

  check_stats: function(coin, cb) {
    Stats.findOne({coin: coin}).then((stats) => {
      if (stats) {
        if (typeof stats.schema_version === 'number' && stats.schema_version >= TARGET_SCHEMA_VERSION)
          return cb(true, null);

        // collection has data; add any missing fields without overwriting existing ones
        check_add_db_field(Stats, 'last_usd_price', 0, function(_c1, err1) {
          check_add_db_field(Stats, 'orphan_index', 0, function(_c2, err2) {
            check_add_db_field(Stats, 'orphan_current', 0, function(_c3, err3) {
              check_add_db_field(Stats, 'address_count', 0, function(_c4, err4) {
                check_add_db_field(Stats, 'schema_version', 0, function(_c5, err5) {
                  return cb(true, err1 || err2 || err3 || err4 || err5 || null);
                });
              });
            });
          });
        });
      } else
        return cb(false, null);
    }).catch((err) => {
      console.log(err);
      return cb(false, err);
    });
  },

  get_stats: function(coin, cb) {
    Stats.findOne({coin: coin}).then((stats) => {
      if (stats)
        return cb(stats);
      else
        return cb(null);
    }).catch((err) => {
      console.log(err);
      return cb(null);
    });
  },

  create_stats: function(coin, skip, cb) {
    // check if stats need to be created
    if (!skip) {
      var newStats = new Stats({
        coin: coin,
        last: 0,
        orphan_index: 0,
        orphan_current: 0,
        newer_claim_address: true
      });

      newStats.save().then(() => {
        console.log(`${settings.localization.entry_created_successfully.replace('{1}', 'stats').replace('{2}', coin)}`);
        return cb();
      }).catch((err) => {
        console.log(err);
        return cb();
      });
    } else
      return cb();
  },

  get_address: function(hash, caseSensitive, cb) {
    find_address(hash, caseSensitive, function(address) {
      return cb(address);
    });
  },

  get_claim_name: function(hash, cb) {
    find_claim_name(hash, function(claim_name) {
      return cb(claim_name);
    });
  },

  get_claim_names: function(hash_array, cb) {
    const normalizedList = Array.isArray(hash_array)
      ? Array.from(new Set(hash_array.map((h) => security.normalizeAddressQuery(h)).filter(Boolean)))
      : [];
    if (normalizedList.length === 0)
      return cb([]);

    ClaimAddress.find({ a_id: { $in: normalizedList } }).lean().exec().then((claim_records) => {
      return cb(claim_records);
    }).catch((err) => {
      console.log(err);
      return cb([]);
    });
  },

  get_richlist: function(coin, cb) {
    find_richlist(coin, function(richlist) {
      return cb(richlist);
    });
  },

  // 'list' variable can be either 'received' or 'balance'
  update_richlist: function(list, cb) {
    // number of addresses to lookup
    const total_addresses = 100;

    // clone configured burn addresses so we never mutate the global settings array
    const configuredBurnAddresses = Array.isArray(settings.richlist_page.burned_coins.addresses)
      ? settings.richlist_page.burned_coins.addresses.slice()
      : [];
    const specialExcluded = new Set(['coinbase', 'hidden_address', 'unknown_address']);
    const burn_addresses = configuredBurnAddresses.concat(['coinbase', 'hidden_address', 'unknown_address']);

    if (list == 'received') {
      // update 'received' richlist data
      Address.aggregate([
        { $match: {
          a_id: { $nin: burn_addresses }
        }},
        { $sort: {received: -1} },
        { $limit: total_addresses },
        { $lookup:
          {
            from: "claimaddresses",
            localField: "a_id",
            foreignField: "a_id",
            as: "claim_name"
          }
        },
        { $unwind: { path: "$claim_name", preserveNullAndEmptyArrays: true } },
        {
          $addFields:
          {
            'claim_name': '$claim_name.claim_name'
          }
        },
        {
          $project:
          {
            "_id": 0,
            "__v": 0,
            "sent": 0
          }
        }
      ]).then((addresses) => {
        Richlist.updateOne({coin: settings.coin.name}, {
          received: addresses
        }).then(() => {
          return cb();
        }).catch((err) => {
          console.log(err);
          return cb();
        });
      }).catch((err) => {
        console.log(err);
        return cb();
      });
    } else {
      // update 'balance' richlist data
      // check if burned addresses are in use and if it is necessary to track burned balances
      if (
        settings.richlist_page.burned_coins.addresses == null ||
        settings.richlist_page.burned_coins.addresses.length == 0 ||
        !settings.richlist_page.burned_coins.include_burned_coins_in_distribution
      ) {
        // update 'balance' richlist data by filtering burned coin addresses immidiately
        Address.aggregate([
          { $match: {
            a_id: { $nin: burn_addresses }
          }},
          { $sort: {balance: -1} },
          { $limit: total_addresses },
          { $lookup:
            {
              from: "claimaddresses",
              localField: "a_id",
              foreignField: "a_id",
              as: "claim_name"
            }
          },
          { $unwind: { path: "$claim_name", preserveNullAndEmptyArrays: true } },
          {
            $addFields:
            {
              'claim_name': '$claim_name.claim_name'
            }
          },
          {
            $project:
            {
              "_id": 0,
              "__v": 0,
              "sent": 0
            }
          }
        ]).then((addresses) => {
          Richlist.updateOne({coin: settings.coin.name}, {
            balance: addresses
          }).then(() => {
            return cb();
          }).catch((err) => {
            console.log(err);
            return cb();
          });
        }).catch((err) => {
          console.log(err);
          return cb();
        });
      } else {
        // do not omit burned addresses from database query. instead, increase the limit of returned addresses
        // and manually remove each burned address that made it into the rich list after recording the burned balance
        Address.aggregate([
          { $sort: { balance: -1 } },
          { $limit: total_addresses + burn_addresses.length },
          { $lookup:
            {
              from: "claimaddresses",
              localField: "a_id",
              foreignField: "a_id",
              as: "claim_name"
            }
          },
          { $unwind: { path: "$claim_name", preserveNullAndEmptyArrays: true } },
          {
            $addFields:
            {
              'claim_name': '$claim_name.claim_name'
            }
          },
          {
            $project:
            {
              "_id": 0,
              "__v": 0,
              "sent": 0
            }
          }
        ]).then((addresses) => {
          let return_addresses = [];
          let burned_balance = new Decimal('0');

          // loop through all richlist addresses
          addresses.forEach(function (address) {
            const addrLower = address.a_id ? address.a_id.toLowerCase() : '';
            if (specialExcluded.has(address.a_id)) {
              // exclude pseudo-addresses from both richlist and burned_balance summation
              return;
            }
            if (configuredBurnAddresses.findIndex(p => p.toLowerCase() == addrLower) > -1) {
              // this is a real burned coin address so save the balance, not the address
              burned_balance = burned_balance.add(new Decimal(address.balance.toString()));
            } else if (return_addresses.length < total_addresses) {
              return_addresses.push(address);
            }
          });

          // update the rich list collection
          Richlist.updateOne({coin: settings.coin.name}, {
            balance: return_addresses,
            burned: [ mongoose.Types.Decimal128.fromString(burned_balance.toString()) ]
          }).then(() => {
            return cb();
          }).catch((err) => {
            console.log(err);
            return cb();
          });
        }).catch((err) => {
          console.log(err);
          return cb();
        });
      }
    }
  },

  get_tx: function(txid, cb) {
    find_tx(txid, function(tx) {
      return cb(tx);
    });
  },

  get_txs: function(block, cb) {
    if (!block || !Array.isArray(block.tx) || block.tx.length === 0)
      return cb([]);

    Tx.find({ txid: { $in: block.tx } }).select('-_id -__v').lean().then((docs) => {
      const byTxid = new Map();
      for (const doc of docs) {
        if (doc.total != null && typeof doc.total === 'object' && typeof doc.total.toString === 'function')
          doc.total = doc.total.toString();
        else if (doc.total != null)
          doc.total = String(doc.total);
        byTxid.set(doc.txid, doc);
      }

      const txs = [];
      for (const txid of block.tx) {
        const found = byTxid.get(txid);
        if (found)
          txs.push(found);
      }
      return cb(txs);
    }).catch((err) => {
      console.log(err);
      return cb([]);
    });
  },

  get_last_txs: function(start, length, min, internal, cb) {
    this.get_last_txs_ajax(start, length, min, function(txs, count) {
      const show_extracted_by = (internal ? settings.index_page.show_extracted_by : settings.api_page.public_apis.ext.getlasttxs.show_extracted_by);

      const perTxAddrs = txs.map((tx) => (show_extracted_by == true ? extract_reward_addresses(tx) : []));

      function buildRows(claimMap) {
        const data = [];
        for (let i = 0; i < txs.length; i++) {
          let extracted_by_addresses = perTxAddrs[i];
          if (show_extracted_by == true && internal) {
            extracted_by_addresses = perTxAddrs[i].map((addr) => {
              const norm = security.normalizeAddressQuery(addr);
              return {
                a_id: addr,
                claimname: (norm && claimMap.has(norm)) ? claimMap.get(norm) : ''
              };
            });
          }

          if (internal) {
            let row = [];
            row.push(txs[i].blockindex);
            row.push(txs[i].blockhash);
            row.push(txs[i].txid);
            row.push(txs[i].vout.length);
            row.push(lib.format_decimal_string(new Decimal(txs[i].total.toString()).div(100000000), { minFractionDigits: 2, maxFractionDigits: 8 }));
            row.push(txs[i].timestamp);

            if (settings.block_page.multi_algorithm.show_algo == true)
              row.push('algo:' + (txs[i].algo == null ? '' : txs[i].algo));

            if (show_extracted_by == true)
              row.push('extracted_by:' + JSON.stringify(extracted_by_addresses));

            data.push(row);
          } else {
            let data_entry = {
              blockindex: txs[i].blockindex,
              blockhash: txs[i].blockhash,
              txid: txs[i].txid,
              recipients: txs[i].vout.length,
              amount: new Decimal(txs[i].total.toString()).div(100000000).toString(),
              timestamp: txs[i].timestamp
            };

            if (settings.block_page.multi_algorithm.show_algo == true)
              data_entry.algo = (txs[i].algo == null ? '' : txs[i].algo);

            if (show_extracted_by == true)
              data_entry.extracted_by = extracted_by_addresses;

            data.push(data_entry);
          }
        }
        return cb(data, count);
      }

      if (show_extracted_by == true && internal && settings.claim_address_page.enabled == true) {
        const allAddrs = [];
        for (const list of perTxAddrs) {
          for (const addr of list)
            allAddrs.push(addr);
        }
        if (allAddrs.length === 0)
          return buildRows(new Map());

        // Single batched $in query for all extracted-by claim names across the entire page
        module.exports.get_claim_names(allAddrs, function(claimDocs) {
          const claimMap = new Map();
          if (Array.isArray(claimDocs)) {
            for (const doc of claimDocs) {
              if (doc && doc.a_id && doc.claim_name != null && doc.claim_name !== '')
                claimMap.set(doc.a_id, doc.claim_name);
            }
          }
          return buildRows(claimMap);
        });
      } else {
        return buildRows(new Map());
      }
    });
  },

  get_last_txs_ajax: function(start, length, min, cb) {
    const filter = { total: { $gte: min }, 'vout.0': { $exists: true } };
    if (min > 0) {
      Tx.find(filter).countDocuments().then((count) => {
        Tx.find(filter).sort({ blockindex: -1 }).skip(Number(start)).limit(Number(length)).lean().exec().then((txs) => {
          return cb(txs, count);
        }).catch((err) => {
          return cb([], 0);
        });
      }).catch((err) => {
        return cb([], 0);
      });
    } else {
      Stats.findOne({ coin: settings.coin.name }).select('txes').lean().then((stats) => {
        Tx.find(filter).sort({ blockindex: -1 }).skip(Number(start)).limit(Number(length)).lean().exec().then((txs) => {
          return cb(txs, stats && stats.txes != null ? stats.txes : 0);
        }).catch((err) => {
          return cb([], 0);
        });
      }).catch((err) => {
        return cb([], 0);
      });
    }
  },

  get_address_txs_ajax: function(hash, start, length, cb) {
    const safeStart = Number(start) || 0;
    const safeLength = Number(length) || 0;

    function loadPageWithBalance(totalCount, initialBalance) {
      AddressTx.find({ a_id: hash }).sort({ blockindex: -1 }).skip(safeStart).limit(safeLength).lean().exec().then((address_tx) => {
        if (!Array.isArray(address_tx) || address_tx.length === 0)
          return cb([], totalCount);

        const txids = Array.from(new Set(address_tx.map((item) => item.txid).filter(Boolean)));
        Tx.find({ txid: { $in: txids } }).select('-_id -__v').lean().then((txDocs) => {
          const txById = new Map();
          for (const doc of txDocs) {
            if (doc.total != null && typeof doc.total === 'object' && typeof doc.total.toString === 'function')
              doc.total = doc.total.toString();
            else if (doc.total != null)
              doc.total = String(doc.total);
            txById.set(doc.txid, doc);
          }

          let txs = [];
          let running_balance = initialBalance;
          for (const current_addresstx of address_tx) {
            const tx = txById.get(current_addresstx.txid);
            if (tx) {
              // clone so duplicate txids within one page get distinct running balances
              const txCopy = Object.assign({}, tx, { balance: running_balance });
              txs.push(txCopy);
              running_balance = running_balance.sub(new Decimal(current_addresstx.amount.toString()));
            }
          }
          return cb(txs, totalCount);
        }).catch((err) => {
          return cb(err);
        });
      }).catch((err) => {
        return cb(err);
      });
    }

    AddressTx.find({ a_id: hash }).countDocuments().then((totalCount) => {
      if (safeStart === 0) {
        // Skip full historical AddressTx aggregation for page 1; read canonical Address.balance directly
        Address.findOne({ a_id: hash }).select('balance').lean().then((addrDoc) => {
          const balVal = (addrDoc && addrDoc.balance != null) ? addrDoc.balance.toString() : '0';
          loadPageWithBalance(totalCount, new Decimal(balVal));
        }).catch((err) => {
          return cb(err);
        });
        return;
      }

      AddressTx.aggregate([
        { $match: { a_id: hash } },
        { $sort: { blockindex: -1 } },
        { $skip: safeStart },
        {
          $group: {
            _id: '',
            balance: { $sum: '$amount' }
          }
        },
        {
          $project: {
            _id: 0,
            balance: '$balance'
          }
        }
      ]).then((balance_sum) => {
        const balVal = (balance_sum.length > 0 && balance_sum[0].balance != null) ? balance_sum[0].balance.toString() : '0';
        loadPageWithBalance(totalCount, new Decimal(balVal));
      }).catch((err) => {
        return cb(err);
      });
    }).catch((err) => {
      return cb(err);
    });
  },

  create_market: function(coin_symbol, pair_symbol, market, cb) {
    var newMarkets = new Markets({
      market: market,
      coin_symbol: coin_symbol,
      pair_symbol: pair_symbol
    });

    newMarkets.save().then(() => {
      console.log(`${settings.localization.entry_created_successfully.replace('{1}', 'market').replace('{2}', `${market}[${coin_symbol}/${pair_symbol}]`)}`);
      return cb();
    }).catch((err) => {
      console.log(err);
      return cb();
    });
  },

  // check if market data exists for a given market and trading pair
  check_market: function(market, coin_symbol, pair_symbol, cb) {
    Markets.findOne({market: market, coin_symbol: coin_symbol, pair_symbol: pair_symbol}).lean().then((exists) => {
      return cb(market, exists);
    }).catch((err) => {
      console.log(err);
      return cb(market, false);
    });
  },

  // gets market data for given market and trading pair
  get_market: function(market, coin_symbol, pair_symbol, cb) {
    Markets.findOne({market: market, coin_symbol: coin_symbol, pair_symbol: pair_symbol}).lean().then((data) => {
      if (data)
        return cb(data);
      else
        return cb(null);
    }).catch((err) => {
      console.log(err);
      return cb(null);
    });
  },

  // creates initial richlist entry in database; called on first launch of explorer + after restore or delete database
  create_richlist: function(coin, skip, cb) {
    // check if stats need to be created
    if (!skip) {
      var newRichlist = new Richlist({
        coin: coin
      });

      newRichlist.save().then(() => {
        console.log(`${settings.localization.entry_created_successfully.replace('{1}', 'richlist').replace('{2}', coin)}`);
        return cb();
      }).catch((err) => {
        console.log(err);
        return cb();
      });
    } else
      return cb();
  },

  // drops richlist data for given coin
  delete_richlist: function(coin, cb) {
    Richlist.findOneAndDelete({coin: coin}).then((exists) => {
      if (exists)
        return cb(true);
      else
        return cb(false);
    }).catch((err) => {
      console.log(err);
      return cb(false);
    });
  },

  // checks richlist data exists for given coin
  check_richlist: function(coin, cb) {
    Richlist.findOne({coin: coin}).then((exists) => {
      if (exists)
        return cb(true);
      else
        return cb(false);
    }).catch((err) => {
      console.log(err);
      return cb(false);
    });
  },

  create_heavy: function(coin, cb) {
    var newHeavy = new Heavy({
      coin: coin
    });

    newHeavy.save().then(() => {
      console.log(`${settings.localization.entry_created_successfully.replace('{1}', 'heavycoin').replace('{2}', coin)}`);
      return cb();
    }).catch((err) => {
      console.log(err);
      return cb();
    });
  },

  check_heavy: function(coin, cb) {
    Heavy.findOne({coin: coin}).then((exists) => {
      if (exists)
        return cb(true);
      else
        return cb(false);
    }).catch((err) => {
      console.log(err);
      return cb(false);
    });
  },

  get_heavy: function(coin, cb) {
    Heavy.findOne({coin: coin}).then((heavy) => {
      if (heavy)
        return cb(heavy);
      else
        return cb(null);
    }).catch((err) => {
      console.log(err);
      return cb(null);
    });
  },

  get_distribution: function(richlist, stats, cb) {
    const distribution = {
      supply: new Decimal(stats.supply.toString()),
      t_1_25: {percent: new Decimal('0'), total: new Decimal('0') },
      t_26_50: {percent: new Decimal('0'), total: new Decimal('0') },
      t_51_75: {percent: new Decimal('0'), total: new Decimal('0') },
      t_76_100: {percent: new Decimal('0'), total: new Decimal('0') },
      t_101plus: {percent: new Decimal('0'), total: new Decimal('0') }
    };

    async.timesSeries(richlist.balance.length, function(i, loop) {
      const percentage = new Decimal(richlist.balance[i].balance.toString()).div(100000000).div(stats.supply.toString()).mul(100);

      if ((i + 1) <= 25) {
        distribution.t_1_25.percent = distribution.t_1_25.percent.add(percentage);
        distribution.t_1_25.total = distribution.t_1_25.total.add(new Decimal(richlist.balance[i].balance.toString()).div(100000000));
      }

      if ((i + 1) <= 50 && (i + 1) > 25) {
        distribution.t_26_50.percent = distribution.t_26_50.percent.add(percentage);
        distribution.t_26_50.total = distribution.t_26_50.total.add(new Decimal(richlist.balance[i].balance.toString()).div(100000000));
      }

      if ((i + 1) <= 75 && (i + 1) > 50) {
        distribution.t_51_75.percent = distribution.t_51_75.percent.add(percentage);
        distribution.t_51_75.total = distribution.t_51_75.total.add(new Decimal(richlist.balance[i].balance.toString()).div(100000000));
      }

      if ((i + 1) <= 100 && (i + 1) > 75) {
        distribution.t_76_100.percent = distribution.t_76_100.percent.add(percentage);
        distribution.t_76_100.total = distribution.t_76_100.total.add(new Decimal(richlist.balance[i].balance.toString()).div(100000000));
      }

      loop();
    }, function() {
      distribution.t_1_25.percent = distribution.t_1_25.percent.toFixed(2);
      distribution.t_1_25.total = distribution.t_1_25.total.toFixed(8);
      distribution.t_26_50.percent = distribution.t_26_50.percent.toFixed(2);
      distribution.t_26_50.total = distribution.t_26_50.total.toFixed(8);
      distribution.t_51_75.percent = distribution.t_51_75.percent.toFixed(2);
      distribution.t_51_75.total = distribution.t_51_75.total.toFixed(8);
      distribution.t_76_100.percent = distribution.t_76_100.percent.toFixed(2);
      distribution.t_76_100.total = distribution.t_76_100.total.toFixed(8);

      // calculate the 101+ percentage from the already rounded bucket percentages so the displayed total is exactly 100%
      const burned_total = (settings.richlist_page.burned_coins.include_burned_coins_in_distribution == true && richlist.burned > 0 ? new Decimal(richlist.burned.toString()).div(100000000) : new Decimal('0'));
      const burned_percent = burned_total.div(distribution.supply).mul('100').toFixed(2);

      distribution.t_101plus.percent = new Decimal('100').sub(distribution.t_76_100.percent).sub(distribution.t_51_75.percent).sub(distribution.t_26_50.percent).sub(distribution.t_1_25.percent).sub(burned_percent).toFixed(2);
      distribution.t_101plus.total = distribution.supply.sub(distribution.t_76_100.total).sub(distribution.t_51_75.total).sub(distribution.t_26_50.total).sub(distribution.t_1_25.total).sub(burned_total).toFixed(8);

      return cb(distribution);
    });
  },

  // updates heavycoin stats
  // height: current block height, count: amount of votes to store
  update_heavy: function(coin, height, count, cb) {
    lib.get_maxmoney(function(maxmoney) {
      lib.get_maxvote(function(maxvote) {
        lib.get_vote(function(vote) {
          lib.get_phase(function(phase) {
            lib.get_reward(function(reward) {
              module.exports.get_stats(settings.coin.name, function(stats) {
                lib.get_estnext(function(estnext) {
                  lib.get_nextin(function(nextin) {
                    let newVotes = [];

                    async.timesSeries(count, function(i, loop) {
                      lib.get_blockhash(height - i, function(hash) {
                        lib.get_block(hash, function(block) {
                          newVotes.push({ count: height - i, reward: block.reward, vote: (block && block.vote ? block.vote : 0) });
                          loop();
                        });
                      });
                    }, function() {
                      Heavy.updateOne({coin: coin}, {
                        lvote: (vote ? vote : 0),
                        reward: (reward ? reward : 0),
                        supply: (stats && stats.supply ? stats.supply : 0),
                        cap: (maxmoney ? maxmoney : 0),
                        estnext: (estnext ? estnext : 0),
                        phase: (phase ? phase : 'N/A'),
                        maxvote: (maxvote ? maxvote : 0),
                        nextin: (nextin ? nextin : 'N/A'),
                        votes: newVotes
                      }).then(() => {
                        // update reward_last_updated value
                        module.exports.update_last_updated_stats(settings.coin.name, { reward_last_updated: Math.floor(new Date() / 1000) }, function (update_success) {
                          console.log('Heavycoin update complete');
                          return cb();
                        });
                      }).catch((err) => {
                        console.log(err);
                        return cb();
                      });
                    });
                  });
                });
              });
            });
          });
        });
      });
    });
  },

  // updates network history (nethash and difficulty) data
  // height: current block height
  update_network_history: function(height, cb) {
    // lookup network history data for this block height
    NetworkHistory.findOne({blockindex: height}).then((network_hist) => {
      // check if there is already network history data for this block height
      if (!network_hist) {
        // lookup network hashrate
        lib.get_hashrate(function(hashrate) {
          // lookup network difficulty
          lib.get_difficulty(function(difficulty) {
            // lookup the block hash
            lib.get_blockhash(height, function(blockhash) {
              if (blockhash) {
                // lookup block data
                lib.get_block(blockhash, function(block) {
                  if (block) {
                    var difficultyPOW = 0;
                    var difficultyPOS = 0;

                    if (difficulty && difficulty['proof-of-work']) {
                      if (settings.shared_pages.difficulty == 'Hybrid') {
                        difficultyPOS = difficulty['proof-of-stake'];
                        difficultyPOW = difficulty['proof-of-work'];
                      } else if (settings.shared_pages.difficulty == 'POW')
                        difficultyPOW = difficulty['proof-of-work'];
                      else
                        difficultyPOS = difficulty['proof-of-stake'];
                    } else if (settings.shared_pages.difficulty == 'POW')
                      difficultyPOW = difficulty;
                    else
                      difficultyPOS = difficulty;

                    // create a new network history record
                    var newNetworkHistory = new NetworkHistory({
                      blockindex: height,
                      nethash: (hashrate == null || hashrate == '-' ? 0 : hashrate),
                      difficulty_pow: difficultyPOW,
                      difficulty_pos: difficultyPOS,
                      timestamp: block.time
                    });

                    // save the new network history record
                    newNetworkHistory.save().then(() => {
                      // read maximum allowed records from settings
                      const max_records = settings.network_history.max_saved_records;

                      // check if the max allowed records is set
                      if (max_records == 0) {
                        // read maximum hours from settings
                        const max_hours = settings.network_history.max_hours;

                        // calculate the cutoff timestamp value
                        const timestampThreshold = Math.floor(Date.now() / 1000) - max_hours * 60 * 60;

                        // delete all network history records that are older than the max hours setting
                        NetworkHistory.deleteMany({ timestamp: { $lt: timestampThreshold } }).then(delete_result => {
                          console.log('Network history update complete');
                          return cb();
                        }).catch(err => {
                          console.log(err);
                          return cb();
                        });
                      } else {
                        // prune network history records to keep collection small and quick to access
                        NetworkHistory.find().sort({ blockindex: -1 }).skip(max_records).select('blockindex').exec().then((records) => {
                          // check if any records need to be deleted
                          if (records.length > 0) {
                            // create a list of the oldest network history ids that will be deleted
                            const ids = records.map((doc) => doc.blockindex);

                            // delete old network history records
                            NetworkHistory.deleteMany({blockindex: {$in: ids}}).then(() => {
                              console.log('Network history update complete');
                              return cb();
                            }).catch((err) => {
                              console.log(err);
                              return cb();
                            });
                          } else {
                            // no records need to be deleted
                            console.log('Network history update complete');
                            return cb();
                          }
                        }).catch((err) => {
                          console.log(err);
                          return cb();
                        });
                      }
                    }).catch((err) => {
                      console.log('Error updating network history: ' + err);
                      return cb();
                    });
                  } else {
                    console.log(`Error updating network history: Cannot find block with hash ${blockhash}`);
                    return cb();
                  }
                });
              } else {
                console.log(`Error updating network history: Cannot find block hash with height ${height}`);
                return cb();
              }
            });
          });
        });
      } else {
        // skip saving network history data when the block hasn't moved since saving last time
        return cb();
      }
    }).catch((err) => {
      console.log(err);
      return cb();
    });
  },

  // updates market data for given market; called by sync.js
  update_markets_db: function(market, coin_symbol, pair_symbol, cb) {
    // check if market exists
    if (fs.existsSync('./lib/markets/' + market + '.js')) {
      get_market_data(market, coin_symbol, pair_symbol, function (market_err, obj) {
        // check if there was an error with getting market data
        if (market_err == null) {
          // update the market collection for the current market and trading pair combination
          Markets.updateOne({market: market, coin_symbol: coin_symbol, pair_symbol: pair_symbol}, {
            chartdata: JSON.stringify(obj.chartdata),
            buys: obj.buys,
            sells: obj.sells,
            history: obj.trades,
            summary: obj.stats
          }).then(() => {
            // finished updating market data
            return cb(null, obj.stats.last);
          }).catch((err) => {
            return cb(err, null);
          });
        } else {
          // an error occurred with getting market data so return the error msg
          return cb(market_err, null);
        }
      });
    } else {
      // market does not exist
      return cb('market is not installed', null);
    }
  },

  // updates stats data for given coin; called by sync.js
  update_db: function(coin, cb) {
    lib.get_blockcount(function (count) {
      // Allow genesis height 0; reject null/undefined/negative/non-finite
      if (count == null || typeof count !== 'number' || !Number.isFinite(count) || count < 0) {
        console.log('Error: Unable to connect to explorer API');

        return cb(false);
      }

      lib.get_supply(function (supply) {
        lib.get_connectioncount(function (connections) {
          Stats.findOne({coin: coin}).then((stats) => {
            if (stats) {
              Stats.updateOne({coin: coin}, {
                coin: coin,
                count : count,
                supply: mongoose.Types.Decimal128.fromString((supply ? supply : new Decimal('0')).toString()),
                connections: (connections ? connections : 0)
              }).then(() => {
                return cb({
                  coin: coin,
                  count : count,
                  supply: (supply ? supply : new Decimal('0')),
                  connections: (connections ? connections : 0),
                  last: (stats.last ? stats.last : 0),
                  txes: (stats.txes ? stats.txes : 0),
                  orphan_index: (stats.orphan_index ? stats.orphan_index : 0),
                  orphan_current: (stats.orphan_current ? stats.orphan_current : 0)
                });
              }).catch((err) => {
                console.log("Error during stats update: %s", err);
                return cb(false);
              });
            } else {
              console.log("Error during stats update: Cannot find stats collection");
              return cb(false);
            }
          }).catch((err) => {
            console.log(err);
            return cb(false);
          });
        });
      });
    });
  },

  find_peer: function(address, port, cb) {
    Peers.findOne({address: address, port: port}).then((peer) => {
      if (peer)
        return cb(peer);
      else
        return cb (null)
    }).catch((err) => {
      console.log(err);
      return cb(null);
    });
  },

  get_peers: function(connectionPeersOnly, cb) {
    const conPromise = settings.network_page.connections_table.enabled
      ? Peers.find({ table_type: 'C' })
             .select('-_id -__v')
             .sort({ ipv6: 1, address: 1, protocol: -1, port: 1 })
             .lean()
             .exec()
      : Promise.resolve([]);

    const addPromise = settings.network_page.addnodes_table.enabled && !connectionPeersOnly
      ? Peers.find({ table_type: 'A' })
             .select('-_id -__v')
             .sort({ ipv6: 1, address: 1, protocol: -1, port: 1 })
             .lean()
             .exec()
      : Promise.resolve([]);

    const onePromise = settings.network_page.onetry_table.enabled && !connectionPeersOnly
      ? Peers.find({ table_type: 'O' })
             .select('-_id -__v')
             .sort({ ipv6: 1, address: 1, protocol: -1, port: 1 })
             .lean()
             .exec()
      : Promise.resolve([]);

    Promise.all([conPromise, addPromise, onePromise])
      .then(([connection_peers, addnode_peers, onetry_peers]) => {
        return cb(
          peerUtils.filterPeerList(connection_peers, settings.network_page.connections_table),
          peerUtils.filterPeerList(addnode_peers, settings.network_page.addnodes_table),
          peerUtils.filterPeerList(onetry_peers, settings.network_page.onetry_table)
        );
      })
      .catch(err => {
        console.log(err);
        return cb([], [], []);
      });
  },

  check_peers: function(cb) {
    Peers.findOne({}).then((peer) => {
      if (peer) {
        // collection has data
        // determine if table_type field exists
        check_add_db_field(Peers, 'table_type', 'C', function(table_type_exists, err1) {
          // determine if ipv6 field exists
          check_add_db_field(Peers, 'ipv6', false, function(ipv6_exists, err2) {
            const fieldErr = err1 || err2 || null;

            // check if table_type or ipv6 were just added
            if (table_type_exists || ipv6_exists) {
              const filter = {
                $expr: {
                  $gt: [
                    { $strLenCP: '$address' }, // compute the length of address
                    15                         // compare > 15
                  ]
                }
              };

              // update peer records to set ipv6 properly for existing data
              Peers.updateMany(filter, { $set: { ipv6: true } }).then(() => {
                // ensure that peer indexes are created
                Peers.createIndexes().then(() => {
                  return cb(true, fieldErr);
                }).catch((err) => {
                  console.log(err);
                  return cb(false, err);
                });
              }).catch((err) => {
                console.log(err);
                return cb(false, err);
              });
            } else
              return cb(true, fieldErr);
          });
        });
      } else
        return cb(false, null);
    }).catch((err) => {
      console.log(err);
      return cb(false, err);
    });
  },

  check_masternodes: function(cb) {
    Masternode.findOne({}).then((masternode) => {
      if (masternode) {
        // collection has data
        // determine if ip_address field exists
        check_add_db_field(Masternode, 'ip_address', null, function(_c1, err1) {
          // determine if last_paid_block field exists
          check_add_db_field(Masternode, 'last_paid_block', null, function(_c2, err2) {
            return cb(true, err1 || err2 || null);
          });
        });
      } else
        return cb(false, null);
    }).catch((err) => {
      console.log(err);
      return cb(false, err);
    });
  },

  // determine if masternode exists and save masternode to collection
  save_masternode: function (raw_masternode, object_key, cb) {
    let txhash = raw_masternode.txhash;
    let addr = raw_masternode.addr;

    if (txhash == null) {
      // try to use a different field for the txhash
      txhash = raw_masternode.proTxHash;
    }

    if (addr == null) {
      // try to use a different field for the addr
      addr = raw_masternode.payee;
    }

    // check if the txhash and addr values were found
    if (txhash == null && addr == null) {
      try {
        // attempt to parse out data separated by spaces
        // supported formats:
        // 1) status protocol pubkey lastseen activetime lastpaid lastpaidblock vin
        // 2) status protocol pubkey vin lastseen activetime lastpaid
        const parts = raw_masternode.trim().split(/\s+/);
        const result = {};

        parts.forEach((value, index) => {
          if (index == 0) {
            // always save the 1st value as the status
            result['status'] = value;
          } else if (index == 1) {
            // always save the 2nd value as the version
            result['version'] = parseInt(value);
          } else if (index == 2) {
            // always save the 3rd value as the addr
            result['addr'] = value;
          } else if (index == 3) {
            // determine if this is an ip address or lastseen time
            if (value.indexOf(':') > -1 || value.indexOf('.') > -1) {
              // this is an ip address
              result['address'] = value;
            } else if (Number.isInteger(Number(value))) {
              // this is a lastseen time value
              result['lastseen'] = parseInt(value);
            }
          } else if (index == 4) {
            // check if this is a number value
            if (Number.isInteger(Number(value))) {
              // determine if this is the lastseen or activetime
              if (result['lastseen'] == null) {
                // this must be lastseen since it has not yet been found
                result['lastseen'] = parseInt(value);
              } else {
                // lastseen was already found so this much be the activetime
                result['activetime'] = parseInt(value);
              }
            }
          } else if (index == 5) {
            // check if this is a number value
            if (Number.isInteger(Number(value))) {
              // determine if this is the activetime or lastpaid time
              if (result['activetime'] == null) {
                // this must be activetime since it has not yet been found
                result['activetime'] = parseInt(value);
              } else {
                // activetime was already found so this much be the lastpaid time
                result['lastpaid'] = parseInt(value);
              }
            }
          } else if (index == 6) {
            // check if this is a number value
            if (Number.isInteger(Number(value))) {
              // determine if this is the lastpaid time or lastpaidblock
              if (result['lastpaid'] == null) {
                // this must be lastpaid since it has not yet been found
                result['lastpaid'] = parseInt(value);
              } else {
                // lastpaid was already found so this much be the lastpaidblock
                result['lastpaidblock'] = parseInt(value);
              }
            }
          } else {
            // determine if this is an ip address
            if (value.indexOf(':') > -1 || value.indexOf('.') > -1) {
              // this is an ip address
              result['address'] = value;
            }
          }
        });

        // check if the object_key is set
        if (object_key != null) {
          // try to separate the txhash from the outidx
          const splitHash = object_key.split('-');

          result['txhash'] = splitHash[0];
          result['outidx'] = (splitHash.length > 1 ? parseInt(splitHash[1]) : -1);
        } else {
          result['txhash'] = "";
          result['outidx'] = -1;
        }

        // set the txhash and addr values
        txhash = result['txhash'];
        addr = result['addr'];

        // update the raw_masternode object
        raw_masternode = result;
      } catch {
        // do nothing as the masternode will already fail to be saved below
      }
    } else {
      // try to convert as many alternately named fields as possible so that there is only one set of fields to deal with

      if (raw_masternode.proTxHash != null) {
        raw_masternode.txhash = raw_masternode.proTxHash;
        delete raw_masternode.proTxHash;
      }

      if (raw_masternode.payee != null) {
        raw_masternode.addr = raw_masternode.payee;
        delete raw_masternode.payee;
      }

      if (raw_masternode.lastpaidtime != null) {
        raw_masternode.lastpaid = raw_masternode.lastpaidtime;
        delete raw_masternode.lastpaidtime;
      }

      if (raw_masternode.lastpaidtime != null) {
        raw_masternode.lastpaid = raw_masternode.lastpaidtime;
        delete raw_masternode.lastpaidtime;
      }
    }

    // lookup masternode in local collection
    find_masternode(txhash, addr, function (masternode) {
      // determine if the claim address feature is enabled
      if (settings.claim_address_page.enabled == true) {
        // claim address is enabled so lookup the address claim name
        find_claim_name(addr, function(claim_name) {
          if (claim_name != null && claim_name != '') {
            // save claim name to masternode obejct
            raw_masternode.claim_name = claim_name;
          } else {
            // save blank claim name to masternode obejct
            raw_masternode.claim_name = '';
          }

          // add/update the masternode
          module.exports.add_update_masternode(raw_masternode, (masternode == null), function(success) {
            return cb(success);
          });
        });
      } else {
        // claim address is disabled so add/update the masternode
        module.exports.add_update_masternode(raw_masternode, (masternode == null), function(success) {
          return cb(success);
        });
      }
    });
  },

  // add or update a single masternode
  add_update_masternode(masternode, add, cb) {
    if (masternode.txhash == null) {
      console.log('Masternode update error: Tx Hash is missing');
      return cb(false);
    } else {
      const mappedFields = {
        rank: masternode.rank,
        network: masternode.network,
        txhash: masternode.txhash,
        outidx: masternode.outidx,
        status: masternode.status,
        addr: masternode.addr,
        version: masternode.version,
        lastseen: (masternode.lastseen == null ? Math.floor(Date.now() / 1000) : masternode.lastseen),
        activetime: masternode.activetime,
        lastpaid: masternode.lastpaid,
        last_paid_block: masternode.lastpaidblock,
        ip_address: masternode.address,
        claim_name: (masternode.claim_name == null ? '' : masternode.claim_name)
      };

      if (add) {
        var mn = new Masternode(mappedFields);
        mn.save().then(() => {
          return cb(true);
        }).catch((err) => {
          console.log(err);
          return cb(false);
        });
      } else {
        Masternode.updateOne(
          { txhash: masternode.txhash, addr: masternode.addr, outidx: masternode.outidx },
          { $set: mappedFields }
        ).then(() => {
          return cb(true);
        }).catch((err) => {
          console.log(err);
          return cb(false);
        });
      }
    }
  },

  // remove masternodes older than 24 hours
  remove_old_masternodes: function (cb) {
    Masternode.deleteMany({ lastseen: { $lte: (Math.floor(Date.now() / 1000) - 86400) } }).then(() => {
      return cb();
    }).catch((err) => {
      console.log(err);
      return cb();
    });
  },

  // get the list of masternodes from local collection
  get_masternodes: function (cb) {
    Masternode.find({}).then((masternodes) => {
      return cb(masternodes);
    }).catch((err) => {
      console.log(err);
      return cb([]);
    });
  },

  get_masternode_rewards: function(mnPayees, since, cb) {
    const sinceNum = Number(since);
    if (!Number.isSafeInteger(sinceNum) || sinceNum < 0)
      return cb(null);

    const payee = security.normalizeAddressQuery(mnPayees, { allowSpecial: false });
    if (!payee)
      return cb(null);

    const configuredLimit = settings.api_page &&
      settings.api_page.public_apis &&
      settings.api_page.public_apis.ext &&
      settings.api_page.public_apis.ext.getmasternoderewards &&
      settings.api_page.public_apis.ext.getmasternoderewards.max_items_per_query;
    const maxItems = (Number.isInteger(configuredLimit) && configuredLimit > 0) ? configuredLimit : 500;

    Tx.aggregate([
      { $match: {
        blockindex: { $gt: sinceNum },
        $or: [
          { vin: { $size: 0 } },
          { 'vin.addresses': 'coinbase' }
        ]
      }},
      { $unwind: '$vout' },
      { $match: {
        'vout.addresses': payee
      }},
      { $sort: { blockindex: 1, txid: 1 } },
      { $limit: maxItems + 1 }
    ]).option({ maxTimeMS: 5000 }).then((data) => {
      return cb(data);
    }).catch((err) => {
      console.log(err);
      return cb(null);
    });
  },

  get_masternode_rewards_totals: function(mnPayees, since, cb) {
    const sinceNum = Number(since);
    if (!Number.isSafeInteger(sinceNum) || sinceNum < 0)
      return cb(null);

    const payee = security.normalizeAddressQuery(mnPayees, { allowSpecial: false });
    if (!payee)
      return cb(null);

    Tx.aggregate([
      { $match: {
        blockindex: { $gt: sinceNum },
        $or: [
          { vin: { $size: 0 } },
          { 'vin.addresses': 'coinbase' }
        ]
      }},
      { $unwind: '$vout' },
      { $match: { 'vout.addresses': payee } },
      {
        $group: {
          _id: null,
          total: {
            $sum: {
              $convert: {
                input: '$vout.amount',
                to: 'decimal',
                onError: { $toDecimal: '0' },
                onNull: { $toDecimal: '0' }
              }
            }
          }
        }
      }
    ]).option({ allowDiskUse: true, maxTimeMS: 5000 }).then((data) => {
      return cb(data.length > 0 ? new Decimal(data[0].total.toString()).div(100000000) : new Decimal('0'));
    }).catch((err) => {
      console.log(err);
      return cb(null);
    });
  },

  // updates last_updated stats; called by sync.js
  update_last_updated_stats: function (coin, param, cb) {
    const allowed = [
      'blockchain_last_updated',
      'reward_last_updated',
      'masternodes_last_updated',
      'network_last_updated',
      'richlist_last_updated',
      'markets_last_updated',
    ];
    const key = allowed.find(k => param && param[k]);

    // check if an update key was found
    if (!key) {
      // invalid option
      return cb(false);
    } else {
      // update last updated date
      Stats.updateOne({ coin: coin },
        { $set: { [key]: param[key] } }
      ).then(() => {
        return cb(true);
      }).catch((err) => {
        console.log(err);
        return cb(false);
      });
    }
  },

  populate_claim_address_names: function(tx, cb) {
    if (!tx)
      return cb(tx);

    const addressSet = new Set();
    if (Array.isArray(tx.vin)) {
      for (const vin of tx.vin) {
        if (vin && vin.addresses)
          addressSet.add(vin.addresses);
      }
    }
    if (Array.isArray(tx.vout)) {
      for (const vout of tx.vout) {
        if (vout && vout.addresses)
          addressSet.add(vout.addresses);
      }
    }

    const addresses = Array.from(addressSet);
    if (addresses.length === 0)
      return cb(tx);

    module.exports.get_claim_names(addresses, function(claimDocs) {
      const claimByAddr = new Map();
      if (Array.isArray(claimDocs)) {
        for (const doc of claimDocs) {
          if (doc && doc.a_id && doc.claim_name != null && doc.claim_name !== '')
            claimByAddr.set(doc.a_id, doc.claim_name);
        }
      }

      if (claimByAddr.size > 0) {
        if (Array.isArray(tx.vin)) {
          for (let v = 0; v < tx.vin.length; v++) {
            const key = security.normalizeAddressQuery(tx.vin[v].addresses);
            if (key && claimByAddr.has(key))
              tx.vin[v]['claim_name'] = claimByAddr.get(key);
          }
        }
        if (Array.isArray(tx.vout)) {
          for (let v = 0; v < tx.vout.length; v++) {
            const key = security.normalizeAddressQuery(tx.vout[v].addresses);
            if (key && claimByAddr.has(key))
              tx.vout[v]['claim_name'] = claimByAddr.get(key);
          }
        }
      }

      return cb(tx);
    });
  },

  get_network_chart_data: function(cb) {
    // lookup all network history data for populating network charts
    NetworkHistory.find().sort({blockindex: 1}).lean().exec().then((data) => {
      const roundDecimalsNetHash = settings.shared_pages.page_header.network_charts.nethash_chart.round_decimals || -1;
      const roundDecimalsDifficulty = settings.shared_pages.page_header.network_charts.difficulty_chart.round_decimals || -1;

      data.forEach(function (row) {
        // add fixed values for display
        row['nethashFixed'] = formatNetworkChartValue(row.nethash || 0, roundDecimalsNetHash, 'Hashrate');
        row['difficultyPowFixed'] = formatNetworkChartValue(row.difficulty_pow || 0, roundDecimalsDifficulty, 'Difficulty');
        row['difficultyPosFixed'] = formatNetworkChartValue(row.difficulty_pos || 0, roundDecimalsDifficulty, 'Difficulty');
      });

      return cb(data);
    }).catch((err) => {
      console.log(err);
      return cb(null);
    });
  },

  check_networkhistory: function(cb) {
    NetworkHistory.findOne({}).then((networkhistory) => {
      if (networkhistory) {
        // collection has data
        // determine if the difficulty field exists
        check_rename_db_field(NetworkHistory, 'difficulty', 'difficulty_pow', function(_renamed, err1) {
          // determine if difficulty_pos field exists
          check_add_db_field(NetworkHistory, 'difficulty_pos', 0, function(_c2, err2) {
            // determine if timestamp field exists
            check_add_db_field(NetworkHistory, 'timestamp', 0, function(_c3, err3) {
              return cb(true, err1 || err2 || err3 || null);
            });
          });
        });
      } else
        return cb(false, null);
    }).catch((err) => {
      console.log(err);
      return cb(false, err);
    });
  },

  TARGET_SCHEMA_VERSION: TARGET_SCHEMA_VERSION,
  check_add_db_field: check_add_db_field,
  check_rename_db_field: check_rename_db_field,
  check_remove_db_field: check_remove_db_field,
  convertToDecimal128: convertToDecimal128,
  needs_decimal_migration: needs_decimal_migration,
  migrate_numeric_fields_to_decimal128: migrate_numeric_fields_to_decimal128,
  init_claimaddress: init_claimaddress,

  run_schema_migrations: function(coin, cb, deps) {
    const statsModel = (deps && deps.Stats) || Stats;
    const targetVersion = (deps && typeof deps.targetVersion === 'number') ? deps.targetVersion : TARGET_SCHEMA_VERSION;
    const steps = (deps && deps.steps) || [
      (next) => module.exports.check_stats(coin, (_exists, err) => next(err || null)),
      (next) => module.exports.check_txes((_exists, err) => next(err || null)),
      (next) => module.exports.check_masternodes((_exists, err) => next(err || null)),
      (next) => module.exports.check_networkhistory((_exists, err) => next(err || null)),
      (next) => module.exports.check_peers((_exists, err) => next(err || null)),
      (next) => check_number_vs_decimal((err) => next(err || null))
    ];

    statsModel.findOne({ coin: coin }).then((stats) => {
      if (!stats) {
        const missingErr = new Error(`Stats document not found for coin "${coin}"`);
        console.error(missingErr.message);
        return cb(missingErr, { skipped: false, schema_version: 0 });
      }

      const currentVersion = (typeof stats.schema_version === 'number') ? stats.schema_version : 0;

      if (currentVersion >= targetVersion)
        return cb(null, { skipped: true, schema_version: currentVersion });

      let firstErr = null;

      async.eachSeries(steps, function(stepFn, nextStep) {
        try {
          stepFn(function(stepErr) {
            if (stepErr && !firstErr)
              firstErr = stepErr;
            nextStep();
          });
        } catch (err) {
          if (!firstErr)
            firstErr = err;
          nextStep();
        }
      }, function() {
        if (firstErr) {
          console.error('Schema migration incomplete; schema_version will not be advanced:', firstErr);
          return cb(firstErr, { skipped: false, schema_version: currentVersion });
        }

        statsModel.updateOne(
          { coin: coin },
          { $set: { schema_version: targetVersion } }
        ).then((updateRes) => {
          if (updateRes && typeof updateRes.matchedCount === 'number' && updateRes.matchedCount === 0) {
            const notMatchedErr = new Error(`Stats document not found when updating schema_version for coin "${coin}"`);
            console.error(notMatchedErr.message);
            return cb(notMatchedErr, { skipped: false, schema_version: currentVersion });
          }

          return cb(null, { skipped: false, schema_version: targetVersion });
        }).catch((err) => {
          console.error(err);
          return cb(err, { skipped: false, schema_version: currentVersion });
        });
      });
    }).catch((err) => {
      console.error(err);
      return cb(err, { skipped: false, schema_version: 0 });
    });
  },

  initialize_data_startup: function(cb) {
    console.log(`${settings.localization.initializing_database}.. ${settings.localization.please_wait}..`);

    // check if stats collection is initialized
    module.exports.check_stats(settings.coin.name, function(stats_exists, stats_err) {
      if (stats_err) {
        console.error('Database initialization failed while checking stats:', stats_err);
        return cb(stats_err);
      }

      var skip = true;

      // determine if stats collection already exists
      if (stats_exists == false) {
        console.log(`${settings.localization.creating_initial_entry.replace('{1}', 'stats')}.. ${settings.localization.please_wait}..`);
        skip = false;
      }

      // initialize the stats collection
      module.exports.create_stats(settings.coin.name, skip, function() {
        // check and initialize the markets collection
        init_markets(function(installed_markets) {
          // remove inactive markets from the database collection
          remove_inactive_markets(installed_markets, function() {
            // run schema migrations once per TARGET_SCHEMA_VERSION
            module.exports.run_schema_migrations(settings.coin.name, function(migration_err) {
              if (migration_err) {
                console.error('Database initialization failed during schema migrations:', migration_err);
                return cb(migration_err);
              }

              // check if richlist collection is initialized
              module.exports.check_richlist(settings.coin.name, function(richlist_exists) {
                skip = true;

                // determine if richlist collection already exists
                if (richlist_exists == false) {
                  console.log(`${settings.localization.creating_initial_entry.replace('{1}', 'richlist')}.. ${settings.localization.please_wait}..`);
                  skip = false;
                }

                // initialize the richlist collection
                module.exports.create_richlist(settings.coin.name, skip, function() {
                  // check and initialize the heavycoin collection
                  init_heavy(function() {
                    // check and initialize the claimaddress collection
                    init_claimaddress(settings.coin.name, function() {
                      // initialize all enabled plugins
                      init_plugins(settings.coin.name, function() {
                        // finished initializing startup data
                        console.log('Database initialization complete');
                        return cb(null);
                      });
                    });
                  });
                });
              });
            });
          });
        });
      });
    });
  },

  remove_sync_message: function() {
    var filePath = './tmp/show_sync_message.tmp';
    syncMsgCache.delete(SYNC_MSG_CACHE_KEY);

    // Check if the show sync stub file exists
    if (fs.existsSync(filePath)) {
      // File exists, so delete it now
      try {
        fs.unlinkSync(filePath);
      } catch (err) {
        console.log(err);
      }
    }
  },

  // get the list of orphans from local collection
  get_orphans: function(start, length, cb) {
    // get the count of orphaned blocks
    Orphans.find({}).countDocuments().then((count) => {
      // get the actual orphaned block data
      Orphans.find({}).sort({blockindex: -1}).skip(Number(start)).limit(Number(length)).exec().then((orphans) => {
        return cb(orphans, count);
      }).catch((err) => {
        console.log(err);
        return cb([], count);
      });
    }).catch((err) => {
      console.log(err);
      return cb([], 0);
    });
  },

  get_extracted_by_claim_names: function(extracted_by_addresses, cb) {
    // check if custom claim names are enabled
    if (settings.claim_address_page.enabled == true) {
      const normalizedByOriginal = extracted_by_addresses.map(address => ({
        original: address,
        normalized: security.normalizeAddressQuery(address)
      }));
      const lookupList = normalizedByOriginal.map(entry => entry.normalized).filter(Boolean);

      // lookup the claim names using normalized addresses
      module.exports.get_claim_names(lookupList, function(claim_names) {
        // match returned canonical doc.a_id values against the normalized lookup keys
        const result = normalizedByOriginal.map(entry => {
          const match = entry.normalized ? claim_names.find(doc => doc.a_id === entry.normalized) : null;

          return {
            a_id: entry.original,
            claimname: match ? match.claim_name : ''
          };
        });

        return cb(result);
      });
    } else {
      // create an object array of the extracted addresses
      extracted_by_addresses = extracted_by_addresses.map(address => {
        return {
          a_id: address,
          claimname: ''
        };
      });

      return cb(extracted_by_addresses);
    }
  },

  fs: fs
};