var onode = require('./node'),
    express = require('express'),
    settings = require('./settings');

function parse_bool_param(value) {
  if (typeof value === 'boolean')
    return value;

  if (typeof value === 'number') {
    if (value === 1)
      return true;
    if (value === 0)
      return false;
    return null;
  }

  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();

    if (normalized === 'true' || normalized === '1')
      return true;
    if (normalized === 'false' || normalized === '0')
      return false;
  }

  return null;
}

function parse_non_negative_int(value) {
  if (typeof value === 'number')
    return (Number.isSafeInteger(value) && value >= 0 ? value : null);

  if (typeof value !== 'string' || !/^\d+$/.test(value))
    return null;

  const parsed = Number(value);

  return (Number.isSafeInteger(parsed) ? parsed : null);
}

function parse_block_ref(value) {
  if (value == null || value === '')
    return null;

  if (typeof value === 'number')
    return (Number.isSafeInteger(value) && value >= 0 ? value : null);

  if (typeof value !== 'string')
    return null;

  if (/^\d+$/.test(value)) {
    const parsed = Number(value);
    return (Number.isSafeInteger(parsed) ? parsed : null);
  }

  if (/^[0-9a-fA-F]{64}$/.test(value))
    return value;

  return null;
}

// Blackcoin More 28.x getblockstats supported fields (feerate_percentiles is omitted as 28.x does not populate it in ret_all)
const VALID_BLOCKSTATS_FIELDS = new Set([
  'avgfee',
  'avgfeerate',
  'avgtxsize',
  'blockhash',
  'height',
  'ins',
  'maxfee',
  'maxfeerate',
  'maxtxsize',
  'medianfee',
  'mediantime',
  'mediantxsize',
  'minfee',
  'minfeerate',
  'mintxsize',
  'outs',
  'subsidy',
  'swtotal_size',
  'swtotal_weight',
  'swtxs',
  'time',
  'total_out',
  'total_size',
  'total_weight',
  'totalfee',
  'txs',
  'utxo_increase',
  'utxo_increase_actual',
  'utxo_size_inc',
  'utxo_size_inc_actual'
]);

function parse_stats_param(value) {
  if (value == null || value === '')
    return [];

  let stats = value;

  if (Array.isArray(stats))
    stats = stats.slice();
  else if (typeof stats === 'string') {
    const trimmed = stats.trim();

    if (trimmed === '')
      return [];

    if (trimmed[0] === '[') {
      try {
        stats = JSON.parse(trimmed);
      } catch (err) {
        return null;
      }
    } else
      stats = trimmed.split(',');
  } else
    return null;

  if (!Array.isArray(stats) || stats.length > 64)
    return null;

  const cleaned = [];

  for (const stat of stats) {
    if (typeof stat !== 'string')
      return null;

    const name = stat.trim();

    if (!VALID_BLOCKSTATS_FIELDS.has(name))
      return null;

    cleaned.push(name);
  }

  return cleaned;
}

function get_max_block_verbose() {
  const configured = settings.api_page &&
    settings.api_page.public_apis &&
    settings.api_page.public_apis.rpc &&
    settings.api_page.public_apis.rpc.getblock &&
    settings.api_page.public_apis.rpc.getblock.max_verbose;

  if (typeof configured === 'number' && Number.isInteger(configured) && configured >= 0 && configured <= 3)
    return configured;

  return 1;
}

module.exports = function() {
  function express_app() {
    var app = express();

    app.get('/{*splat}', hasAccess, function(req, res) {
      var method = req.path.substring(1, req.path.length);

      if (Object.prototype.hasOwnProperty.call(requires_passphrase, method)) {
        if (wallet_passphrase && typeof client.walletPassphrase === 'function') {
          client.walletPassphrase(wallet_passphrase, 10);
        } else {
          res.status(403).json({ error: 'A wallet passphrase is needed and has not been set.' });
          return;
        }
      }

      const query_parameters = req.query;
      let params = [];

      Object.keys(query_parameters).forEach(function(parameter) {
        let param = query_parameters[parameter];

        if (!isNaN(param))
          param = parseFloat(param);

        params.push(param);
      });

      var command = [];

      switch (method) {
        case 'getnetworkhashps':
        case 'getmininginfo':
        case 'getdifficulty':
        case 'getconnectioncount':
        case 'getblockcount':
        case 'getblockhash':
        case 'getblock':
        case 'getrawtransaction':
        case 'getsupply':
        case 'getinfo':
        case 'getblockchaininfo':
        case 'getpeerinfo':
        case 'getstakinginfo':
        case 'getmempoolinfo':
        case 'getchaintips':
        case 'getblockheader':
        case 'getblockstats':
        case 'getchaintxstats':
        case 'gettxout':
        case 'gettxoutsetinfo':
        case 'getmaxmoney':
        case 'getmaxvote':
        case 'getvote':
        case 'getphase':
        case 'getreward':
        case 'getnextrewardestimate':
        case 'getnextrewardwhenstr':
        case 'getvotelist':
        case 'getmasternodecount':
        case 'getmasternodelist':
        case 'verifymessage':
        case 'sendmany':
          command = specialApiCase(method, query_parameters);
          break;
        default:
          command = [{
            method: method,
            params: params
          }];

          break;
      }

      if (command != null && command.error != null) {
        res.status(400).json({ error: command.error });
        return;
      }

      client.cmd(command, function(err, response) {
        if (err) {
          console.log(err);
          if (err.code === -8 || err.code === -32602) {
            res.status(400).json({ error: err.message || 'Invalid RPC parameter' });
            return;
          }
          res.status(502).send(`${settings.localization.ex_error}: ${settings.localization.check_console}`);
        } else {
          // hide the explorer node's local/bound addresses from public getpeerinfo results
          if (method == 'getpeerinfo' && Array.isArray(response))
            response = response.map(function(peer) {
              delete peer.addrbind;
              delete peer.addrlocal;
              return peer;
            });

          // hide wallet-specific staking fields from public getstakinginfo results
          if (method == 'getstakinginfo' && response && typeof response === 'object') {
            delete response.enabled;
            delete response.staking;
            delete response['search-interval'];
            delete response.weight;
            delete response.expectedtime;
          }

          // hide internal load status from public getmempoolinfo results
          if (method == 'getmempoolinfo' && response && typeof response === 'object')
            delete response.loaded;

          // only expose the active tip and fully validated valid-fork tips with branchlen > 2
          if (method == 'getchaintips' && Array.isArray(response))
            response = response.filter((tip) => tip && (tip.status == 'active' || (tip.status == 'valid-fork' && typeof tip.branchlen === 'number' && tip.branchlen > 2)));

          if (response == null) {
            res.setHeader('content-type', 'text/plain');
            res.end('');
          } else if (typeof response === 'object') {
            res.json(response);
          } else {
            res.setHeader('content-type', 'text/plain');
            res.end(response.toString());
          }
        }
      });
    });

    function hasAccess(req, res, next) {
      var method = req.path.substring(1, req.path.length);
      var method_enabled = false;

      // check if this is a "normal" api method (own property only)
      if (Object.prototype.hasOwnProperty.call(settings.api_page.public_apis.rpc, method) && settings.api_page.public_apis.rpc[method] != null) {
        method_enabled = settings.api_page.public_apis.rpc[method].enabled;
      } else {
        // look for this method in the list of blockchain specific features
        Object.keys(settings.blockchain_specific).forEach(function(key) {
          if (
            settings.blockchain_specific[key].enabled == true &&
            settings.blockchain_specific[key]['public_apis'] != null &&
            Object.prototype.hasOwnProperty.call(settings.blockchain_specific[key]['public_apis'], method) &&
            settings.blockchain_specific[key]['public_apis'][method] != null
          ) {
            method_enabled = settings.blockchain_specific[key]['public_apis'][method].enabled;
          }
        });
      }

      if (!settings.api_page.enabled || method_enabled !== true) {
        res.status(403).end(settings.localization.method_disabled);
        return;
      }

      if (method == 'getnetworkhashps' && !settings.shared_pages.show_hashrate) {
        // getnetworkhashps requires show_hashrate to be enabled or else hashrate cannot be returned
        res.end('-');
        return;
      }

      if (accesslist.type == 'all')
        return next();

      if (!Object.prototype.hasOwnProperty.call(accesslist, method)) {
        if (accesslist.type == 'only') {
          res.status(403).end('This method is restricted');
          return;
        }
        return next();
      }

      if (accesslist[method] === true)
        return next();

      res.status(403).end('This method is restricted');
    }

    function prepareRpcCommand(cmd, addParams) {
      var method_name = '';
      var params = Array.isArray(addParams) ? addParams.slice() : [];

      // Check for null/blank string
      if (typeof cmd === 'string' && cmd.trim() !== '') {
        // Split cmd on whitespace without pushing empty tokens
        var split = cmd.trim().split(/\s+/);

        for (let i = 0; i < split.length; i++) {
          if (i === 0)
            method_name = split[i];
          else
            params.push(split[i]);
        }
      }

      return { method: method_name, parameters: params };
    }

    function specialApiCase(method_name, query_parameters) {
      var params = [];

      switch (method_name) {
        case 'getnetworkhashps':
        case 'getmininginfo':
        case 'getdifficulty':
        case 'getconnectioncount':
        case 'getblockcount':
        case 'getinfo':
        case 'getblockchaininfo':
        case 'getpeerinfo':
        case 'getstakinginfo':
        case 'getmempoolinfo':
        case 'getchaintips':
        case 'gettxoutsetinfo':
        case 'getvotelist':
        case 'getmasternodecount':
        case 'getmasternodelist':
          var cmd = prepareRpcCommand(settings.api_cmds[method_name]);

          method_name = cmd.method;
          params = cmd.parameters;

          break;
        case 'getblockheader': {
          const hash = query_parameters.hash;

          if (typeof hash !== 'string' || !/^[0-9a-fA-F]{64}$/.test(hash))
            return { error: 'Invalid or missing block hash' };

          params.push(hash);

          if (query_parameters.verbose != null && query_parameters.verbose !== '') {
            const verbose = parse_bool_param(query_parameters.verbose);

            if (verbose === null)
              return { error: 'Invalid verbose parameter' };

            params.push(verbose);
          }

          var cmd = prepareRpcCommand(settings.api_cmds.getblockheader, params);

          method_name = cmd.method;
          params = cmd.parameters;

          break;
        }
        case 'getblockstats': {
          const block_ref = parse_block_ref(query_parameters.hash_or_height);

          if (block_ref == null)
            return { error: 'Invalid or missing hash_or_height parameter' };

          params.push(block_ref);

          const stats = parse_stats_param(query_parameters.stats);

          if (stats === null)
            return { error: 'Invalid stats parameter' };

          if (stats.length > 0)
            params.push(stats);

          var cmd = prepareRpcCommand(settings.api_cmds.getblockstats, params);

          method_name = cmd.method;
          params = cmd.parameters;

          break;
        }
        case 'getchaintxstats': {
          const nblocks_param = query_parameters.nblocks;
          const blockhash = query_parameters.blockhash;

          if (nblocks_param != null && nblocks_param !== '') {
            const nblocks = parse_non_negative_int(nblocks_param);

            if (nblocks === null)
              return { error: 'Invalid nblocks parameter' };

            params.push(nblocks);

            if (blockhash != null && blockhash !== '') {
              if (typeof blockhash !== 'string' || !/^[0-9a-fA-F]{64}$/.test(blockhash))
                return { error: 'Invalid blockhash parameter' };

              params.push(blockhash);
            }
          } else if (blockhash != null && blockhash !== '') {
            if (typeof blockhash !== 'string' || !/^[0-9a-fA-F]{64}$/.test(blockhash))
              return { error: 'Invalid blockhash parameter' };

            // first RPC parameter is optional nblocks; null keeps the RPC default window
            params.push(null, blockhash);
          }

          var cmd = prepareRpcCommand(settings.api_cmds.getchaintxstats, params);

          method_name = cmd.method;
          params = cmd.parameters;

          break;
        }
        case 'gettxout': {
          const txid = query_parameters.txid;

          if (typeof txid !== 'string' || !/^[0-9a-fA-F]{64}$/.test(txid))
            return { error: 'Invalid or missing txid parameter' };

          const n = parse_non_negative_int(query_parameters.n);

          if (n === null)
            return { error: 'Invalid or missing n parameter' };

          params.push(txid, n);

          if (query_parameters.include_mempool != null && query_parameters.include_mempool !== '') {
            const include_mempool = parse_bool_param(query_parameters.include_mempool);

            if (include_mempool === null)
              return { error: 'Invalid include_mempool parameter' };

            params.push(include_mempool);
          }

          var cmd = prepareRpcCommand(settings.api_cmds.gettxout, params);

          method_name = cmd.method;
          params = cmd.parameters;

          break;
        }
        case 'getmaxmoney':
        case 'getmaxvote':
        case 'getvote':
        case 'getphase':
        case 'getreward':
        case 'getnextrewardestimate':
        case 'getnextrewardwhenstr':
        case 'getsupply':
          var cmd = prepareRpcCommand(settings.blockchain_specific.heavycoin.api_cmds[method_name]);

          method_name = cmd.method;
          params = cmd.parameters;

          break;
        case 'getblockhash': {
          const heightRaw = (query_parameters.height !== undefined) ? query_parameters.height : query_parameters.index;
          const height = parse_non_negative_int(heightRaw);

          if (height === null)
            return { error: 'Invalid or missing height parameter' };

          params.push(height);

          const cmd = prepareRpcCommand(settings.api_cmds.getblockhash, params);

          method_name = cmd.method;
          params = cmd.parameters;

          break;
        }
        case 'getblock': {
          const hash = query_parameters.hash;

          if (typeof hash !== 'string' || !/^[0-9a-fA-F]{64}$/.test(hash))
            return { error: 'Invalid or missing block hash' };

          params.push(hash);

          const max_verbose = get_max_block_verbose();

          if (query_parameters.verbose != null && query_parameters.verbose !== '') {
            // verbose sets the getblock RPC verbosity level (0 = raw hex, 1 = block info, 2 = block with tx details, 3 = block with tx details and prevouts)
            const verbose = parse_non_negative_int(query_parameters.verbose);

            if (verbose === null || verbose > 3)
              return { error: 'Invalid verbose parameter' };

            if (verbose > max_verbose)
              return { error: `Requested verbose level exceeds maximum allowed (${max_verbose})` };

            params.push(verbose);
          } else if (query_parameters.decrypt != null && query_parameters.decrypt !== '') {
            // decrypt matches getrawtransaction behavior (0 = raw hex, non-zero = decoded block info)
            const decrypt_bool = parse_bool_param(query_parameters.decrypt);
            const decrypt_int = parse_non_negative_int(query_parameters.decrypt);

            if (decrypt_bool === null && decrypt_int === null)
              return { error: 'Invalid decrypt parameter' };

            const decoded = (decrypt_bool !== null ? decrypt_bool : decrypt_int !== 0);
            const verbosity = (decoded ? 1 : 0);

            if (verbosity > max_verbose)
              return { error: `Requested verbose level exceeds maximum allowed (${max_verbose})` };

            params.push(verbosity);
          } else if (max_verbose === 0) {
            params.push(0);
          }

          const configuredCmd = prepareRpcCommand(settings.api_cmds.getblock);

          if (configuredCmd.parameters.length > 0)
            return { error: 'Fixed RPC parameters are not allowed for public getblock' };

          method_name = configuredCmd.method;

          break;
        }
        case 'getrawtransaction': {
          const txid = query_parameters.txid;

          if (typeof txid !== 'string' || !/^[0-9a-fA-F]{64}$/.test(txid))
            return { error: 'Invalid or missing txid parameter' };

          params.push(txid);

          if (query_parameters.decrypt != null && query_parameters.decrypt !== '') {
            // Blackcoin More 28.x verbosity: 0 = hex, 1 = decoded, 2 = decoded with prevout/fee
            const decryptBool = parse_bool_param(query_parameters.decrypt);
            const decryptInt = parse_non_negative_int(query_parameters.decrypt);

            if (decryptInt !== null) {
              if (decryptInt > 2)
                return { error: 'Invalid decrypt parameter' };
              params.push(decryptInt);
            } else if (decryptBool !== null) {
              params.push(decryptBool ? 1 : 0);
            } else
              return { error: 'Invalid decrypt parameter' };
          }

          const cmd = prepareRpcCommand(settings.api_cmds.getrawtransaction, params);

          method_name = cmd.method;
          params = cmd.parameters;

          break;
        }
        case 'verifymessage': {
          const address = query_parameters.address;
          const signature = query_parameters.signature;
          const message = query_parameters.message;

          if (typeof address !== 'string' || address.trim().length === 0 || address.length > 128)
            return { error: 'Invalid or missing address parameter' };

          if (typeof signature !== 'string' || signature.trim().length === 0 || signature.length > 256)
            return { error: 'Invalid or missing signature parameter' };

          if (typeof message !== 'string' || message.length > 4096)
            return { error: 'Invalid or missing message parameter' };

          // Express already decodes req.query values once; only restore spaces turned from '+'
          const normalizedSig = signature.replace(/ /g, '+');
          params.push(address, normalizedSig, message);

          const cmd = prepareRpcCommand(settings.api_cmds.verifymessage, params);

          method_name = cmd.method;
          params = cmd.parameters;

          break;
        }
        case 'sendmany': {
          const address_info = Object.create(null);
          let account = null;
          let minconf = null;
          let comment = null;
          let comment_to = null;

          if (query_parameters.account != null) {
            if (typeof query_parameters.account !== 'string')
              return { error: 'Invalid account parameter' };
            account = query_parameters.account;
          }
          if (query_parameters.minconf != null && query_parameters.minconf !== '') {
            minconf = parse_non_negative_int(query_parameters.minconf);
            if (minconf === null)
              return { error: 'Invalid minconf parameter' };
          }
          if (query_parameters.comment != null) {
            if (typeof query_parameters.comment !== 'string')
              return { error: 'Invalid comment parameter' };
            comment = query_parameters.comment;
          }
          if (query_parameters.comment_to != null) {
            if (typeof query_parameters.comment_to !== 'string')
              return { error: 'Invalid comment_to parameter' };
            comment_to = query_parameters.comment_to;
          }

          const known_params = new Set(['account', 'minconf', 'comment', 'comment_to']);
          const forbidden_keys = new Set(['__proto__', 'constructor', 'prototype']);
          const queryKeys = Object.keys(query_parameters);

          for (let i = 0; i < queryKeys.length; i++) {
            const parameter = queryKeys[i];
            if (known_params.has(parameter) || forbidden_keys.has(parameter))
              continue;
            const rawAmount = query_parameters[parameter];
            if (typeof rawAmount !== 'string' && typeof rawAmount !== 'number')
              return { error: `Invalid amount for ${parameter}` };
            const num = Number(rawAmount);
            if (!Number.isFinite(num) || num <= 0)
              return { error: `Invalid amount for ${parameter}` };
            address_info[parameter] = num;
          }

          // Build params in correct order: account, address_info, minconf, comment, comment_to
          if (account != null)
            params.push(account);
          params.push(address_info);
          if (minconf != null)
            params.push(minconf);
          if (comment != null)
            params.push(comment);
          if (comment_to != null)
            params.push(comment_to);

          const cmd = prepareRpcCommand(settings.api_cmds.sendmany, params);

          method_name = cmd.method || method_name;
          params = cmd.parameters;

          break;
        }
      }

      return [{
        method: method_name,
        params: params
      }];
    }

    return app;
  };

  var accesslist = {};
  var client = {};
  var wallet_passphrase = null;
  var requires_passphrase = {
    'dumpprivkey': true,
    'importprivkey': true,
    'keypoolrefill': true,
    'sendfrom': true,
    'sendmany': true,
    'sendtoaddress': true,
    'signmessage': true,
    'signrawtransaction': true
  };

  accesslist.type = 'all';

  function setAccess(type, access_list) {
    // reset
    accesslist = {};
    accesslist.type = type;

    if (type == "only") {
      for (let i = 0; i < access_list.length; i++)
        accesslist[access_list[i]] = true;
    }

    if (type == "restrict") {
      for (let i = 0; i < access_list.length; i++)
        accesslist[access_list[i]] = false;
    }

    // default is for security reasons. Prevents accidental theft of coins/attack
    if (type == 'default-safe') {
      var restrict_list = ['dumpprivkey', 'walletpassphrasechange', 'stop'];

      accesslist.type = 'restrict';

      for (let i = 0; i < restrict_list.length; i++)
        accesslist[restrict_list[i]] = false;
    }

    if (type == 'read-only') {
      var restrict_list = ['addmultisigaddress', 'addnode', 'backupwallet', 'createmultisig', 'createrawtransaction', 'encryptwallet', 'importprivkey', 'keypoolrefill', 'lockunspent', 'move', 'sendfrom', 'sendmany', 'sendrawtransaction', 'sendtoaddress', 'setaccount', 'setgenerate', 'settxfee', 'signmessage', 'signrawtransaction', 'stop', 'submitblock', 'walletlock', 'walletpassphrasechange'];

      accesslist.type = 'restrict';

      for (let i = 0; i < restrict_list.length; i++)
        accesslist[restrict_list[i]] = false;
    }
  };

  function setWalletDetails(details) {
    if ('undefined' == typeof details.rpc)
      client = new onode.Client(details);
    else
      client = details;
  };

  function setWalletPassphrase(passphrase) {
    wallet_passphrase = passphrase;
  };

  return {
    app: express_app(),
    setAccess: setAccess,
    setWalletDetails: setWalletDetails,
    setWalletPassphrase: setWalletPassphrase
  }
}();