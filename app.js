var express = require('express'),
    path = require('path'),
    nodeapi = require('./lib/nodeapi'),
    favicon = require('serve-favicon'),
    logger = require('morgan'),
    cookieParser = require('cookie-parser'),
    settings = require('./lib/settings'),
    routes = require('./routes/index'),
    lib = require('./lib/explorer'),
    db = require('./lib/database'),
    security = require('./lib/security'),
    ratelimit = require('./lib/ratelimit'),
    package_metadata = require('./package.json');
var app = express();
app.disable('x-powered-by');
app.locals.safeJson = security.safeJson;
app.set('trust proxy', settings.webserver.trust_proxy === undefined ? false : settings.webserver.trust_proxy);
var apiAccessList = [];
var viewPaths = [path.join(__dirname, 'views')]
var pluginRoutes = [];
const { exec } = require('child_process');
const Decimal = require('decimal.js');

function handleTlsRedirect(req, res, next) {
  if (req.secure) {
    next();
    return;
  }

  const allowedHosts = Array.isArray(settings.webserver.tls.allowed_hosts)
    ? settings.webserver.tls.allowed_hosts.filter((h) => typeof h === 'string' && h.trim().length > 0).map((h) => h.trim())
    : [];

  if (allowedHosts.length === 0) {
    res.status(400).end('TLS redirect requires webserver.tls.allowed_hosts to be configured');
    return;
  }

  const rawHost = (typeof req.headers.host === 'string' ? req.headers.host.trim() : '');
  if (!security.isValidHostname(rawHost)) {
    res.status(400).end('Invalid Host header');
    return;
  }

  let hostname = rawHost;
  if (rawHost.startsWith('[')) {
    const closeIdx = rawHost.indexOf(']');
    hostname = rawHost.slice(0, closeIdx + 1);
  } else {
    const colonIdx = rawHost.indexOf(':');
    if (colonIdx > -1)
      hostname = rawHost.slice(0, colonIdx);
  }

  const lowerHost = hostname.toLowerCase();
  const canonicalHost = allowedHosts.find((h) => h.toLowerCase() === lowerHost);
  if (!canonicalHost) {
    res.status(400).end('Disallowed Host header');
    return;
  }

  const tlsPort = settings.webserver.tls.port;
  const targetHost = canonicalHost + (tlsPort != 443 ? ':' + tlsPort.toString() : '');
  const safePath = (typeof req.url === 'string' && req.url.startsWith('/') && !req.url.startsWith('//')) ? req.url : '/';

  res.redirect(301, 'https://' + targetHost + safePath);
}

app._handleTlsRedirect = handleTlsRedirect;
app._validateCaptcha = validate_captcha;

// pass wallet rpc connection info to nodeapi
nodeapi.setWalletDetails(settings.wallet);
// dynamically build the nodeapi cmd access list by adding all non-blockchain-specific api cmds that have a value
Object.keys(settings.api_cmds).forEach(function(key, index, map) {
  if (key != 'use_rpc' && key != 'rpc_concurrent_tasks' && settings.api_cmds[key] != null && settings.api_cmds[key] != '')
    apiAccessList.push(key);
});
// dynamically find and add additional blockchain_specific api cmds
Object.keys(settings.blockchain_specific).forEach(function(key, index, map) {
  // check if this feature is enabled and has api cmds
  if (settings.blockchain_specific[key].enabled == true && Object.keys(settings.blockchain_specific[key]).indexOf('api_cmds') > -1) {
    // add all blockchain specific api cmds that have a value
    Object.keys(settings.blockchain_specific[key]['api_cmds']).forEach(function(key2, index, map) {
      if (settings.blockchain_specific[key]['api_cmds'][key2] != null && settings.blockchain_specific[key]['api_cmds'][key2] != '')
        apiAccessList.push(key2);
    });
  }
});

// whitelist the cmds in the nodeapi access list
nodeapi.setAccess('only', apiAccessList);

// determine if http traffic should be forwarded to https
if (settings.webserver.tls.enabled == true && settings.webserver.tls.always_redirect == true) {
  app.use(handleTlsRedirect);
}

// determine if cors should be enabled
if (settings.webserver.cors.enabled == true) {
  app.use(function(req, res, next) {
    res.header("Access-Control-Allow-Origin", settings.webserver.cors.corsorigin);
    res.header('Access-Control-Allow-Methods', 'DELETE, PUT, GET, POST, OPTIONS');
    res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept");
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });
}

// loop through all plugins defined in the settings
settings.plugins.allowed_plugins.forEach(function (plugin) {
  // check if this plugin is enabled
  if (plugin.enabled) {
    const pluginName = (plugin.plugin_name == null ? '' : plugin.plugin_name);

    // check if the plugin exists in the plugins directory
    if (db.fs.existsSync(`./plugins/${pluginName}`)) {
      // check if the plugin's local_plugin_settings file exists
      if (db.fs.existsSync(`./plugins/${pluginName}/lib/local_plugin_settings.js`)) {
        // load the local_plugin_settings.js file from the plugin
        let localPluginSettings = require(`./plugins/${pluginName}/lib/local_plugin_settings`);

        // loop through all local plugin settings
        Object.keys(localPluginSettings).forEach(function(key, index, map) {
          // check if this is a known setting type that should be brought into the main settings
          if (key.endsWith('_page') && typeof localPluginSettings[key] === 'object' && localPluginSettings[key]['enabled'] == true) {
            // this is a page setting
            // add the page_id to the page setting
            localPluginSettings[key].page_id = key;

            // add the menu item title to the page setting
            localPluginSettings[key].menu_title = localPluginSettings['localization'][`${key}_menu_title`];

            // check if there is already a page for this plugin
            if (plugin.pages == null) {
              // initialize the pages array
              plugin.pages = [];
            }

            // add this page setting to the main plugin data
            plugin['pages'].push(localPluginSettings[key]);
          } else if (key == 'public_apis') {
            // this is a collection of new apis
            // check if there is an ext section
            if (localPluginSettings[key]['ext'] != null) {
              // loop through all ext apis for this plugin
              Object.keys(localPluginSettings[key]['ext']).forEach(function(extKey, extIndex, extMap) {
                // add the name of the api into the object
                localPluginSettings[key]['ext'][extKey]['api_name'] = extKey;

                // loop through all parameters for this api and replace them in the description string if applicable
                for (let p = 0; p < localPluginSettings[key]['ext'][extKey]['api_parameters'].length; p++)
                  localPluginSettings['localization'][`${extKey}_description`] = localPluginSettings['localization'][`${extKey}_description`].replace(new RegExp(`\\{${(p + 1)}}`, 'g'), localPluginSettings[key]['ext'][extKey]['api_parameters'][p]['parameter_name']);

                // add the localized api description into the object
                localPluginSettings[key]['ext'][extKey]['api_desc'] = localPluginSettings['localization'][`${extKey}_description`];
              });
            }

            // copy the entire public_apis section from the plugin into the main settings
            plugin.public_apis = localPluginSettings[key];
          }
        });
      }

      // check if the plugin's routes/index.js file exists
      if (db.fs.existsSync(`./plugins/${pluginName}/routes/index.js`)) {
        // get the plugin routes and save them to an array
        pluginRoutes.push(require(`./plugins/${pluginName}/routes/index`));

        // check if the plugin has a views directory
        if (db.fs.existsSync(`./plugins/${pluginName}/views`)) {
          // get the list of files in the views directory
          const files = db.fs.readdirSync(`./plugins/${pluginName}/views`);

          // filter the list of files to check if any have the .pug extension
          const pugFiles = files.filter(file => path.extname(file) === '.pug');

          // check if the plugin has 1 or more views
          if (pugFiles.length > 0) {
            // add this plugins view path to the list of view paths
            viewPaths.push(path.resolve(`./plugins/${pluginName}/views`));
          }
        }
      }
    }
  }
});

// view engine setup
app.set('views', viewPaths);
app.set('view engine', 'pug');

var default_favicon = '';

// loop through the favicons
Object.keys(settings.shared_pages.favicons).forEach(function(key, index, map) {
  // remove the public directory from the path if exists
  if (settings.shared_pages.favicons[key] != null && settings.shared_pages.favicons[key].indexOf('public/') > -1)
    settings.shared_pages.favicons[key] = settings.shared_pages.favicons[key].replace(/public\//g, '');

  // check if the favicon file exists
  if (!db.fs.existsSync(path.join('./public', settings.shared_pages.favicons[key])))
    settings.shared_pages.favicons[key] = '';
  else if (default_favicon == '')
    default_favicon = settings.shared_pages.favicons[key];
});

if (default_favicon != '')
  app.use(favicon(path.join('./public', default_favicon)));

app.use(logger('dev'));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());
const { createTtlCache } = require('./lib/cache');
const staticAssetHashCache = createTtlCache({ ttlMs: 5000, maxEntries: 8 });

function getFileMtimeSeconds(filePath) {
  const cached = staticAssetHashCache.get(filePath);
  if (cached !== undefined)
    return cached;
  const ts = db.fs.existsSync(filePath) ? parseInt(db.fs.statSync(filePath).mtimeMs / 1000, 10) : null;
  return staticAssetHashCache.set(filePath, ts);
}

app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: function(res, filePath) {
    const queryHash = (res.req && res.req.query && typeof res.req.query.h === 'string') ? res.req.query.h : null;
    if (queryHash && /^\d+$/.test(queryHash)) {
      const expected = getFileMtimeSeconds(filePath);
      if (expected != null && queryHash === String(expected)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        return;
      }
    }
    res.setHeader('Cache-Control', 'public, max-age=3600');
  }
}));

// Ensure rendered HTML pages revalidate after deploys and always have customJsHash for /js/custom.js?h=<mtime>
app.use(function(req, res, next) {
  res.locals.customJsHash = getFileMtimeSeconds(path.join(__dirname, 'public', 'js', 'custom.js'));
  const origRender = res.render.bind(res);
  res.render = function(view, options, callback) {
    if (!res.headersSent && !res.getHeader('Cache-Control'))
      res.setHeader('Cache-Control', 'no-cache');
    return origRender(view, options, callback);
  };
  next();
});

// per-worker sliding-window rate limiting for public /api/* and expensive /ext/* routes
if (settings.webserver.rate_limit && settings.webserver.rate_limit.enabled === true) {
  const apiRateLimiter = ratelimit.createSlidingWindowMiddleware({
    windowMs: settings.webserver.rate_limit.window_ms,
    maxRequests: settings.webserver.rate_limit.max_requests
  });
  app.use('/api', apiRateLimiter);
  app.use([
    '/ext/getmasternoderewards',
    '/ext/getmasternoderewardstotal',
    '/ext/getlasttxs',
    '/ext/getaddresstxs',
    '/ext/getdistribution',
    '/ext/getorphanlist'
  ], apiRateLimiter);
}

// routes
app.use('/api', nodeapi.app);
app.use('/', routes);

// loop through all plugin routes and add them to the app
pluginRoutes.forEach(function (r) {
  app.use('/', r);
});

// post method to claim an address using verifymessage functionality
app.post('/claim', function(req, res) {
  if (settings.claim_address_page.enabled !== true) {
    res.status(403).json({'status': 'failed', 'error': true, 'message': 'Address claiming is disabled'});
    return;
  }

  const body = (req.body && typeof req.body === 'object') ? req.body : {};
  const normalizedAddress = security.normalizeAddressQuery(body.address, { allowSpecial: false });
  if (!normalizedAddress) {
    res.status(400).json({'status': 'failed', 'error': true, 'message': 'Wallet address is missing or invalid'});
    return;
  }

  if (typeof body.signature !== 'string' || body.signature.trim().length === 0 || body.signature.length > 256) {
    res.status(400).json({'status': 'failed', 'error': true, 'message': 'Signature is missing or invalid'});
    return;
  }

  const rawMessage = (body.message == null ? '' : body.message);
  if (typeof rawMessage !== 'string' || rawMessage.length > 50 || /[\x00-\x1F\x7F]/.test(rawMessage)) {
    res.status(400).json({'status': 'failed', 'error': true, 'message': 'Display name is invalid or exceeds maximum length (50)'});
    return;
  }

  // validate captcha if applicable
  validate_captcha(settings.claim_address_page.enable_captcha, body, function(captcha_error) {
    if (captcha_error) {
      res.json({'status': 'failed', 'error': true, 'message': 'The captcha validation failed'});
    } else {
      filter_bad_words(rawMessage, function(claim_error, message) {
        if (claim_error != null) {
          res.json({'status': 'failed', 'error': true, 'message': 'Error loading the bad-words filter: ' + claim_error});
        } else if (message == rawMessage) {
          lib.verify_message(normalizedAddress, body.signature, rawMessage, function(verified) {
            if (verified == false)
              res.json({'status': 'failed', 'error': true, 'message': 'Invalid signature'});
            else if (verified == true) {
              db.update_claim_name(normalizedAddress, rawMessage, function(val) {
                if (val == '')
                  res.json({'status': 'success'});
                else if (val == 'no_address')
                  res.json({'status': 'failed', 'error': true, 'message': 'Wallet address ' + normalizedAddress + ' is not valid or does not have any transactions'});
                else
                  res.json({'status': 'failed', 'error': true, 'message': 'Wallet address or signature is invalid'});
              });
            } else
              res.json({'status': 'failed', 'error': true, 'message': 'Wallet address or signature is invalid'});
          });
        } else {
          res.json({'status': 'failed', 'error': true, 'message': 'Display name contains bad words and cannot be saved'});
        }
      });
    }
  });
});

function validate_captcha(captcha_enabled, data, cb) {
  if (captcha_enabled == true) {
    const safeData = (data && typeof data === 'object') ? data : {};
    const request = require('postman-request');

    if (settings.captcha.google_recaptcha3.enabled == true) {
      if (typeof safeData.google_recaptcha3 === 'string' && safeData.google_recaptcha3.length > 0) {
        request.post({
          uri: 'https://www.google.com/recaptcha/api/siteverify',
          form: {
            secret: settings.captcha.google_recaptcha3.secret_key,
            response: safeData.google_recaptcha3
          },
          json: true,
          timeout: 10000
        }, function (error, response, body) {
          if (error || body == null || typeof body !== 'object')
            return cb(true);
          if (body.success !== true)
            return cb(true);
          if (body.action !== 'submit')
            return cb(true);
          const expectedHost = (typeof settings.captcha.google_recaptcha3.expected_hostname === 'string')
            ? settings.captcha.google_recaptcha3.expected_hostname.trim().toLowerCase()
            : '';
          if (expectedHost && (typeof body.hostname !== 'string' || body.hostname.toLowerCase() !== expectedHost))
            return cb(true);
          if (typeof body.score !== 'number' || !Number.isFinite(body.score) || body.score < settings.captcha.google_recaptcha3.pass_score)
            return cb(true);
          return cb(false);
        });
      } else {
        return cb(true);
      }
    } else if (settings.captcha.google_recaptcha2.enabled == true) {
      if (typeof safeData.google_recaptcha2 === 'string' && safeData.google_recaptcha2.length > 0) {
        request.post({
          uri: 'https://www.google.com/recaptcha/api/siteverify',
          form: {
            secret: settings.captcha.google_recaptcha2.secret_key,
            response: safeData.google_recaptcha2
          },
          json: true,
          timeout: 10000
        }, function (error, response, body) {
          if (error || body == null || typeof body !== 'object')
            return cb(true);
          if (body.success !== true)
            return cb(true);
          return cb(false);
        });
      } else {
        return cb(true);
      }
    } else if (settings.captcha.hcaptcha.enabled == true) {
      if (typeof safeData.hcaptcha === 'string' && safeData.hcaptcha.length > 0) {
        request.post({
          uri: 'https://hcaptcha.com/siteverify',
          form: {
            secret: settings.captcha.hcaptcha.secret_key,
            response: safeData.hcaptcha
          },
          json: true,
          timeout: 10000
        }, function (error, response, body) {
          if (error || body == null || typeof body !== 'object')
            return cb(true);
          if (body.success !== true)
            return cb(true);
          return cb(false);
        });
      } else {
        return cb(true);
      }
    } else {
      return cb(false);
    }
  } else {
    return cb(false);
  }
}

const summaryCache = createTtlCache({ ttlMs: 10000, maxEntries: 8 });
const networkChartCache = createTtlCache({ ttlMs: 15000, maxEntries: 2 });
let badWordFilterPromise = null;

function filter_bad_words(msg, cb) {
  // check if the bad-words filter is enabled
  if (settings.claim_address_page.enable_bad_word_filter == true) {
    // Load and instantiate bad-words Filter once and reuse across requests
    if (!badWordFilterPromise) {
      badWordFilterPromise = import('bad-words').then(function(module) {
        const FilterClass = module.Filter;
        return new FilterClass();
      }).catch(function(err) {
        badWordFilterPromise = null;
        throw err;
      });
    }
    badWordFilterPromise
      .then((filter) => cb(null, filter.clean(msg)))
      .catch((err) => cb(err, null));
  } else {
    // return the msg without filtering for bad words
    return cb(null, msg);
  }
}

// post method to receive data from a plugin
app.post('/plugin-request', function(req, res) {
  const configuredSecret = settings.plugins && settings.plugins.plugin_secret_code;
  if (typeof configuredSecret !== 'string' || configuredSecret.length === 0) {
    res.status(403).json({'status': 'failed', 'error': true, 'message': 'Plugin requests are disabled'});
    return;
  }

  let dataObject = null;
  try {
    if (req.body && typeof req.body.data === 'string')
      dataObject = JSON.parse(req.body.data);
  } catch {
    dataObject = null;
  }

  if (dataObject == null || typeof dataObject !== 'object' || Object.keys(dataObject).length === 0) {
    res.status(400).json({'status': 'failed', 'error': true, 'message': 'POST data is missing or not in the correct format'});
    return;
  }

  const providedSecret = (dataObject.plugin_data && typeof dataObject.plugin_data.secret_code === 'string') ? dataObject.plugin_data.secret_code : '';
  if (!security.timingSafeEqualStr(configuredSecret, providedSecret)) {
    res.status(403).json({'status': 'failed', 'error': true, 'message': 'Secret code is missing or incorrect'});
    return;
  }

  if (dataObject.plugin_data.coin_name == null || dataObject.plugin_data.coin_name === '') {
    res.status(400).json({'status': 'failed', 'error': true, 'message': 'Coin name is missing'});
    return;
  }

  const tableData = dataObject.table_data;
  if (tableData == null || !Array.isArray(tableData)) {
    res.status(400).json({'status': 'failed', 'error': true, 'message': 'table_data from POST data is missing or empty'});
    return;
  }

  const pluginName = (typeof dataObject.plugin_data.plugin_name === 'string' ? dataObject.plugin_data.plugin_name : '');
  if (!/^[a-zA-Z0-9_-]+$/.test(pluginName)) {
    res.status(400).json({'status': 'failed', 'error': true, 'message': 'Invalid plugin name'});
    return;
  }

  const pluginObj = settings.plugins.allowed_plugins.find(item => item.plugin_name === pluginName);
  if (pluginObj == null) {
    res.status(403).json({'status': 'failed', 'error': true, 'message': `Plugin '${pluginName}' is not defined in settings`});
    return;
  }

  if (!pluginObj.enabled) {
    res.status(403).json({'status': 'failed', 'error': true, 'message': `Plugin '${pluginName}' is not enabled`});
    return;
  }

  if (!db.fs.existsSync(`./plugins/${pluginName}`)) {
    res.status(404).json({'status': 'failed', 'error': true, 'message': `Plugin '${pluginName}' is not installed in the plugins directory`});
    return;
  }

  if (!db.fs.existsSync(`./plugins/${pluginName}/lib/server_functions.js`)) {
    res.status(500).json({'status': 'failed', 'error': true, 'message': `Plugin '${pluginName}' is missing the /lib/server_functions.js file`});
    return;
  }

  const pluginLockName = 'plugin';
  if (lib.is_locked([pluginLockName], true) == true) {
    res.status(409).json({'status': 'failed', 'error': true, 'message': 'Another plugin request is already running..'});
    return;
  }

  if (!lib.create_lock(pluginLockName)) {
    res.status(409).json({'status': 'failed', 'error': true, 'message': 'Another plugin request is already running..'});
    return;
  }

  let lockReleased = false;
  function releaseLock() {
    if (!lockReleased) {
      lockReleased = true;
      lib.remove_lock(pluginLockName);
    }
  }

  try {
    if (lib.is_locked(['backup', 'restore', 'delete'], true) == true) {
      releaseLock();
      res.status(409).json({'status': 'failed', 'error': true, 'message': 'Another script has locked the database..'});
      return;
    }

    const serverFunctions = require(`./plugins/${pluginName}/lib/server_functions`);
    if (typeof serverFunctions.process_plugin_request !== 'function') {
      releaseLock();
      res.status(500).json({'status': 'failed', 'error': true, 'message': `Plugin '${pluginName}' is missing the process_plugin_request function`});
      return;
    }

    serverFunctions.process_plugin_request(dataObject.plugin_data.coin_name, tableData, settings.sync.update_timeout, function(response) {
      releaseLock();
      res.json(response);
    });
  } catch (err) {
    releaseLock();
    console.error(err);
    res.status(500).json({'status': 'failed', 'error': true, 'message': 'Error processing plugin request'});
  }
});

// extended apis
app.use('/ext/getmoneysupply', function(req, res) {
  // check if the getmoneysupply api is enabled
  if (settings.api_page.enabled == true && settings.api_page.public_apis.ext.getmoneysupply.enabled == true) {
    // lookup stats
    db.get_stats(settings.coin.name, function (stats) {
      res.setHeader('content-type', 'text/plain');
      res.end((stats && stats.supply ? stats.supply.toString() : '0'));
    });
  } else
    res.end(settings.localization.method_disabled);
});

app.use('/ext/getaddress/:hash', function(req, res) {
  // check if the getaddress api is enabled
  if (settings.api_page.enabled == true && settings.api_page.public_apis.ext.getaddress.enabled == true) {
    db.get_address(req.params.hash, false, function(address) {
      if (address) {
        db.get_address_txs_ajax(address.a_id, 0, settings.api_page.public_apis.ext.getaddresstxs.max_items_per_query, function(txs, count) {
          let last_txs = [];

          for (let i = 0; i < txs.length; i++) {
            if (typeof txs[i].txid !== "undefined") {
              let out = new Decimal('0');
              let vin = new Decimal('0');
              let tx_type = 'vout';
              let row = {};

              txs[i].vout.forEach(function (r) {
                if (r.addresses == address.a_id)
                  out = out.add(new Decimal(r.amount.toString()).toString());
              });

              txs[i].vin.forEach(function (s) {
                if (s.addresses == address.a_id)
                  vin = vin.add(new Decimal(s.amount.toString()).toString());
              });

              if (vin.gt(out))
                tx_type = 'vin';

              row['addresses'] = txs[i].txid;
              row['type'] = tx_type;

              last_txs.push(row);
            }
          }

          const a_ext = {
            address: address.a_id,
            sent: new Decimal(address.sent.toString()).div(100000000).toString(),
            received: new Decimal(address.received.toString()).div(100000000).toString(),
            balance: new Decimal(address.balance.toString()).div(100000000).toString().replace(/(^-+)/mg, ''),
            last_txs: last_txs
          };

          res.send(a_ext);
        });
      } else
        res.send({ error: 'address not found.', hash: req.params.hash});
    });
  } else
    res.end(settings.localization.method_disabled);
});

app.use('/ext/gettx/:txid', function(req, res) {
  // check if the gettx api is enabled
  if (settings.api_page.enabled == true && settings.api_page.public_apis.ext.gettx.enabled == true) {
    var txid = req.params.txid;

    db.get_tx(txid, function(tx) {
      if (tx) {
        lib.get_blockcount(function(blockcount) {
          res.send({ active: 'tx', tx: tx, confirmations: (blockcount - tx.blockindex + 1), blockcount: (blockcount ? blockcount : 0)});
        });
      } else {
        lib.get_rawtransaction(txid, function(rtx) {
          if (rtx && rtx.txid) {
            lib.prepare_vin(rtx, function(vin, tx_type_vin, vinErr) {
              if (vinErr) {
                console.error('Failed to resolve transaction inputs for /ext/gettx:', vinErr.message || vinErr);
                res.status(502).json({ error: 'Transaction inputs unavailable', hash: txid });
                return;
              }
              lib.prepare_vout(rtx.vout, rtx.txid, vin, ((typeof rtx.vjoinsplit === 'undefined' || rtx.vjoinsplit == null) ? [] : rtx.vjoinsplit), function(rvout, rvin, tx_type_vout) {
                const total = lib.calculate_total(rvout);

                if (Number(rtx.confirmations || 0) <= 0) {
                  var utx = {
                    txid: rtx.txid,
                    vin: rvin,
                    vout: rvout,
                    total: total.toFixed(8),
                    timestamp: rtx.time,
                    blockhash: '-',
                    blockindex: -1
                  };

                  res.send({ active: 'tx', tx: utx, confirmations: Number(rtx.confirmations || 0), blockcount: -1 });
                } else {
                  var utx = {
                    txid: rtx.txid,
                    vin: rvin,
                    vout: rvout,
                    total: total.toFixed(8),
                    timestamp: rtx.time,
                    blockhash: rtx.blockhash,
                    blockindex: rtx.blockheight
                  };

                  lib.get_blockcount(function(blockcount) {
                    res.send({ active: 'tx', tx: utx, confirmations: rtx.confirmations, blockcount: (blockcount ? blockcount : 0)});
                  });
                }
              });
            });
          } else
            res.send({ error: 'tx not found.', hash: txid});
        });
      }
    });
  } else
    res.end(settings.localization.method_disabled);
});

app.use('/ext/getbalance/:hash', function(req, res) {
  // check if the getbalance api is enabled
  if (settings.api_page.enabled == true && settings.api_page.public_apis.ext.getbalance.enabled == true) {
    db.get_address(req.params.hash, false, function(address) {
      if (address) {
        res.setHeader('content-type', 'text/plain');
        res.end(new Decimal(address.balance.toString()).div(100000000).toString().replace(/(^-+)/mg, ''));
      } else
        res.send({ error: 'address not found.', hash: req.params.hash });
    });
  } else
    res.end(settings.localization.method_disabled);
});

app.use('/ext/getdistribution', function(req, res) {
  // check if the getdistribution api is enabled
  if (settings.api_page.enabled == true && settings.api_page.public_apis.ext.getdistribution.enabled == true) {
    db.get_richlist(settings.coin.name, function(richlist) {
      db.get_stats(settings.coin.name, function(stats) {
        if (!richlist || !stats) {
          res.status(503).json({ error: 'distribution data unavailable' });
          return;
        }
        db.get_distribution(richlist, stats, function(dist) {
          res.send(dist);
        });
      });
    });
  } else
    res.status(403).end(settings.localization.method_disabled);
});

app.use('/ext/getcurrentprice', function(req, res) {
  // check if the getcurrentprice api is enabled
  if (settings.api_page.enabled == true && settings.api_page.public_apis.ext.getcurrentprice.enabled == true) {
    db.get_stats(settings.coin.name, function (stats) {
      const currency = lib.get_market_currency_code();
      const priceKey = 'last_price_' + currency.toLowerCase();
      const p_ext = {
        [priceKey]: new Decimal(stats && stats.last_price != null ? stats.last_price.toString() : '0').toFixed(),
        last_price_usd: new Decimal(stats && stats.last_usd_price != null ? stats.last_usd_price.toString() : '0').toFixed()
      };
      res.send(p_ext);
    });
  } else
    res.status(403).end(settings.localization.method_disabled);
});

app.use('/ext/getbasicstats', function(req, res) {
  // check if the getbasicstats api is enabled
  if (settings.api_page.enabled == true && settings.api_page.public_apis.ext.getbasicstats.enabled == true) {
    db.get_stats(settings.coin.name, function (stats) {
      const currency = lib.get_market_currency_code();
      const priceKey = 'last_price_' + currency.toLowerCase();
      const baseStats = {
        block_count: (stats && stats.count ? stats.count : 0),
        money_supply: new Decimal(stats == null || stats.supply == null ? '0' : stats.supply.toString()).toFixed(),
        [priceKey]: new Decimal(stats == null || stats.last_price == null ? '0' : stats.last_price.toString()).toFixed(),
        last_price_usd: new Decimal(stats == null || stats.last_usd_price == null ? '0' : stats.last_usd_price.toString()).toFixed()
      };

      if (settings.api_page.public_apis.rpc.getmasternodecount.enabled == true && settings.api_cmds['getmasternodecount'] != null && settings.api_cmds['getmasternodecount'] != '') {
        lib.get_masternodecount(function(masternodestotal) {
          res.send(Object.assign({}, baseStats, {
            masternode_count: (masternodestotal == null ? 0 : masternodestotal.total)
          }));
        });
      } else {
        res.send(baseStats);
      }
    });
  } else
    res.status(403).end(settings.localization.method_disabled);
});

app.use('/ext/getlasttxs/:min', function(req, res) {
  const apiEnabled = (settings.api_page.enabled == true && settings.api_page.public_apis.ext.getlasttxs.enabled == true);
  var min = req.params.min, start, length, internal = false;
  var split = req.path.split('/').filter(function(v) { return v; });
  switch (split.length) {
    case 2:
      start = split[0];
      length = split[1];
      break;
    default:
      if (split.length == 1) {
        start = split[0];
      } else if (split.length >= 2) {
        start = split[0];
        length = split[1];
        if (split.length > 2 && split[2] == 'internal')
          internal = true;
      }
      break;
  }

  const minNum = (typeof min === 'undefined' || isNaN(min) || Number(min) < 0) ? 0 : Number(min);
  const movementMin = (settings.movement_page && settings.movement_page.movement_table) ? Number(settings.movement_page.movement_table.min_amount) : NaN;
  const uiAllowedForMin = (minNum === 0) || (settings.movement_page.enabled == true && minNum === movementMin);

  // Note: eIquidus is a public explorer with no user sessions. As documented in
  // settings.json.template, disabling public API flags hides the public JSON API
  // routes (/ext/getlasttxs without /internal), while the /internal DataTable
  // variant remains intentionally reachable for enabled public pages:
  //   - min === 0 mirrors the public / (index) transaction table
  //   - min === movement_table.min_amount requires movement_page.enabled === true
  if (internal) {
    if (!uiAllowedForMin) {
      res.status(403).end(settings.localization.method_disabled);
      return;
    }
  } else if (!apiEnabled) {
    res.status(403).end(settings.localization.method_disabled);
    return;
  }

  const maxItems = settings.api_page.public_apis.ext.getlasttxs.max_items_per_query;
  const parsedLength = parseInt(length, 10);
  length = (!Number.isFinite(parsedLength) || parsedLength < 1 || parsedLength > maxItems) ? maxItems : parsedLength;
  const parsedStart = parseInt(start, 10);
  start = (!Number.isFinite(parsedStart) || parsedStart < 0) ? 0 : parsedStart;
  min = minNum * 100000000;

  db.get_last_txs(start, length, min, internal, function(data, count) {
    if (internal) {
      res.json({"data": data, "recordsTotal": count, "recordsFiltered": count});
    } else {
      res.json(data);
    }
  });
});

app.use('/ext/getaddresstxs/:address/:start/:length', function(req, res) {
  const apiEnabled = (settings.api_page.enabled == true && settings.api_page.public_apis.ext.getaddresstxs.enabled == true);
  const split = req.path.split('/').filter(function(v) { return v; });
  const internal = (split.length > 0 && split[0] == 'internal');

  // Intentionally public UI endpoint mirroring the /address/:hash page table
  // (capped by max_items_per_query and normalized via normalizeAddressQuery).
  // The public JSON API variant (without /internal) strictly requires
  // api_page.enabled && public_apis.ext.getaddresstxs.enabled.
  if (!internal && !apiEnabled) {
    res.status(403).end(settings.localization.method_disabled);
    return;
  }

  const normalizedAddr = security.normalizeAddressQuery(req.params.address);
  if (!normalizedAddr) {
    res.json(internal ? { data: [], recordsTotal: 0, recordsFiltered: 0 } : []);
    return;
  }

  const maxItems = settings.api_page.public_apis.ext.getaddresstxs.max_items_per_query;
  const parsedLength = parseInt(req.params.length, 10);
  const safeLength = (!Number.isFinite(parsedLength) || parsedLength < 1 || parsedLength > maxItems) ? maxItems : parsedLength;
  const parsedStart = parseInt(req.params.start, 10);
  const safeStart = (!Number.isFinite(parsedStart) || parsedStart < 0) ? 0 : parsedStart;

  db.get_address_txs_ajax(normalizedAddr, safeStart, safeLength, function(txs, count) {
    let data = [];

    for (let i = 0; i < txs.length; i++) {
      if (typeof txs[i].txid !== "undefined") {
        const balance = new Decimal(txs[i].balance.toString());
        let out = new Decimal('0');
        let vin = new Decimal('0');

        txs[i].vout.forEach(function(r) {
          if (r.addresses == normalizedAddr)
            out = out.add(new Decimal(r.amount.toString()));
        });

        txs[i].vin.forEach(function(s) {
          if (s.addresses == normalizedAddr)
            vin = vin.add(new Decimal(s.amount.toString()));
        });

        if (internal) {
          let row = [];
          let updown = '';
          let amount = new Decimal('0');
          let amountString = '';
          let rowclass = 'table-info';

          if (out.gt(0) && vin.gt(0)) {
            amount = out.sub(vin);

            if (amount.lt(0)) {
              amountString = lib.format_decimal_string(amount.mul(-1).div(100000000), { minFractionDigits: 2, maxFractionDigits: 8 });
              updown = '-';
            } else if (amount.gt(0)) {
              amountString = lib.format_decimal_string(amount.div(100000000), { minFractionDigits: 2, maxFractionDigits: 8 });
              updown = '+';
            } else
              amountString = lib.format_decimal_string(amount.div(100000000), { minFractionDigits: 2, maxFractionDigits: 8 });
          } else if (out.gt(0)) {
            amountString = lib.format_decimal_string(out.div(100000000), { minFractionDigits: 2, maxFractionDigits: 8 });
            updown = '+';
            rowclass = 'table-success';
          } else {
            amountString = lib.format_decimal_string(vin.div(100000000), { minFractionDigits: 2, maxFractionDigits: 8 });
            updown = '-';
            rowclass = 'table-danger';
          }

          row.push(txs[i].timestamp);
          row.push(txs[i].txid);
          row.push(lib.format_decimal_string(balance.div(100000000), { minFractionDigits: 2, maxFractionDigits: 8 }));
          row.push(amountString);
          row.push(updown);
          row.push(rowclass);

          data.push(row);
        } else {
          data.push({
            timestamp: txs[i].timestamp,
            txid: txs[i].txid,
            sent: vin.div(100000000).toString(),
            received: out.div(100000000).toString(),
            balance: balance.div(100000000).toString()
          });
        }
      }
    }

    if (internal) {
      res.json({"data": data, "recordsTotal": count, "recordsFiltered": count});
    } else {
      res.json(data);
    }
  });
});

function get_connection_and_block_counts(get_data, cb) {
  if (get_data) {
    lib.get_connectioncount(function(connections) {
      lib.get_blockcount(function(blockcount) {
        return cb(connections, blockcount);
      });
    });
  } else
    return cb(null, null);
}

function safeDecimal(value) {
  if (value == null || value === '' || value === '-' || Array.isArray(value))
    return new Decimal('0');
  if (typeof value === 'object') {
    const isDecimal128 = value._bsontype === 'Decimal128';
    const isDecimalJs = typeof Decimal.isDecimal === 'function' && Decimal.isDecimal(value);
    if (!isDecimal128 && !isDecimalJs && (typeof value.toString !== 'function' || value.toString === Object.prototype.toString))
      return new Decimal('0');
  }
  try {
    const str = value.toString().trim();
    if (str === '' || str === '-' || str === '[object Object]')
      return new Decimal('0');
    const dec = new Decimal(str);
    return dec.isFinite() ? dec : new Decimal('0');
  } catch {
    return new Decimal('0');
  }
}

app.use('/ext/getsummary', function(req, res) {
  const split = req.path.split('/').filter(function(v) { return v; });
  const isInternal = (split.length > 0 && split[0] == 'internal');
  const apiEnabled = (settings.api_page.enabled == true && settings.api_page.public_apis.ext.getsummary.enabled == true);

  // Public /ext/getsummary strictly requires api_page + getsummary enabled.
  // /ext/getsummary/internal is intentionally public (no user sessions in eIquidus)
  // because it feeds the header panels and footer displayed on every explorer page,
  // matching the documented settings.json.template contract.
  if (apiEnabled || isInternal) {
    // check if this is a footer-only method that should only return the connection count and block count
    if (req.headers['footer-only'] != null && req.headers['footer-only'] == 'true') {
      const cachedFooter = summaryCache.get('footer');
      if (cachedFooter !== undefined) {
        res.send(cachedFooter);
        return;
      }
      // only return the connection count and block count
      get_connection_and_block_counts(true, function(connections, blockcount) {
        const payload = {
          connections: (connections ? connections : '-'),
          blockcount: (blockcount ? blockcount : '-')
        };
        summaryCache.set('footer', payload);
        res.send(payload);
      });
    } else {
      const cacheKey = isInternal ? 'internal' : 'public';
      const cachedSummary = summaryCache.get(cacheKey);
      if (cachedSummary !== undefined) {
        res.send(cachedSummary);
        return;
      }
      // Always include connection and block counts so panel pages can update the footer in a single poll
      get_connection_and_block_counts(true, function(connections, blockcount) {
        lib.get_hashrate(function(hashrate) {
          db.get_stats(settings.coin.name, function (stats) {
            lib.get_masternodecount(function(masternodestotal) {
              lib.get_difficulty(function(difficulty) {
                let difficultyHybrid = '';

                if (difficulty && typeof difficulty === 'object') {
                  const powDec = safeDecimal(difficulty['proof-of-work']);
                  const posDec = safeDecimal(difficulty['proof-of-stake']);
                  if (settings.shared_pages.difficulty == 'Hybrid' && difficulty['proof-of-work'] != null) {
                    difficultyHybrid = 'POS: ' + (isInternal ? lib.format_decimal_string(posDec, { minFractionDigits: 2, maxFractionDigits: 8 }) : posDec.toString());
                    difficulty = 'POW: ' + (isInternal ? lib.format_decimal_string(powDec, { minFractionDigits: 2, maxFractionDigits: 8 }) : powDec.toString());
                  } else if (settings.shared_pages.difficulty == 'POW' && difficulty['proof-of-work'] != null) {
                    difficulty = (isInternal ? lib.format_decimal_string(powDec, { minFractionDigits: 2, maxFractionDigits: 8 }) : powDec.toString());
                  } else {
                    difficulty = (isInternal ? lib.format_decimal_string(posDec, { minFractionDigits: 2, maxFractionDigits: 8 }) : posDec.toString());
                  }
                } else if (difficulty != null && difficulty !== '' && difficulty !== '-') {
                  const diffDec = safeDecimal(difficulty);
                  difficulty = (isInternal ? lib.format_decimal_string(diffDec, { minFractionDigits: 2, maxFractionDigits: 8 }) : diffDec.toString());
                } else {
                  difficulty = 0;
                }

                if (hashrate == `${settings.localization.ex_error}: ${settings.localization.check_console}` || hashrate === '-' || hashrate == null || hashrate === '')
                  hashrate = 0;

                const hashrateDec = safeDecimal(hashrate);
                const supplyDec = safeDecimal(stats && stats.supply);
                const lastPriceDec = safeDecimal(stats && stats.last_price);
                const lastUsdPriceDec = safeDecimal(stats && stats.last_usd_price);

                let mn_total = 0;
                let mn_enabled = 0;

                // check if the masternode count api is enabled
                if (settings.api_page.public_apis.rpc.getmasternodecount.enabled == true && settings.api_cmds['getmasternodecount'] != null && settings.api_cmds['getmasternodecount'] != '') {
                  // masternode count api is available
                  if (masternodestotal) {
                    if (masternodestotal.total)
                      mn_total = masternodestotal.total;

                    if (masternodestotal.enabled)
                      mn_enabled = masternodestotal.enabled;
                  }
                }

                let send_data = {
                  difficulty: (difficulty == null || difficulty == '' ? '-' : difficulty),
                  difficultyHybrid: difficultyHybrid,
                  supply: supplyDec.toFixed(),
                  hashrate: hashrateDec.toFixed(),
                  lastPrice: lastPriceDec.toFixed(),
                  lastUSDPrice: lastUsdPriceDec.toFixed(),
                  connections: (connections ? connections : '-'),
                  blockcount: (blockcount ? blockcount : '-'),
                  masternodeCountOnline: (masternodestotal && mn_enabled != 0 ? mn_enabled : '-'),
                  masternodeCountOffline: (masternodestotal && mn_total != 0 ? Math.floor(mn_total - mn_enabled) : '-')
                };

                if (isInternal) {
                  send_data.marketcap = lib.format_decimal_string(new Decimal(lastPriceDec.toFixed(8)).mul(supplyDec), { minFractionDigits: 2, maxFractionDigits: 8 });
                  send_data.usdMarketcap = lib.format_decimal_string(new Decimal(lastUsdPriceDec.toFixed(8)).mul(supplyDec), { minFractionDigits: 2, maxFractionDigits: 8 });
                  send_data.lastPrice = lib.format_decimal_string(lastPriceDec, { minFractionDigits: 2, maxFractionDigits: 8 });
                  send_data.lastUSDPrice = lib.format_decimal_string(lastUsdPriceDec, { minFractionDigits: 2, maxFractionDigits: 8 });
                  send_data.supply = lib.format_decimal_string(new Decimal(supplyDec.toFixed(0)), { minFractionDigits: 0, maxFractionDigits: 0 });
                  send_data.hashrate = lib.format_decimal_string(hashrateDec, { minFractionDigits: 2, maxFractionDigits: 8 });
                }

                summaryCache.set(cacheKey, send_data);
                res.send(send_data);
              });
            });
          });
        });
      });
    }
  } else
    res.status(403).end(settings.localization.method_disabled);
});

app.use('/ext/getnetworkpeers', function(req, res) {
  const apiEnabled = (settings.api_page.enabled == true && settings.api_page.public_apis.ext.getnetworkpeers.enabled == true);
  const pageEnabled = (settings.network_page.enabled == true);
  const split = req.path.split('/').filter(function(v) { return v; });
  const wantPageFormat = (split.length > 0 && split[0] == 'internal');

  if (wantPageFormat) {
    if (!pageEnabled) {
      res.status(403).end(settings.localization.method_disabled);
      return;
    }
  } else if (!apiEnabled) {
    res.status(403).end(settings.localization.method_disabled);
    return;
  }

  db.get_peers(!wantPageFormat, function(connection_peers, addnode_peers, onetry_peers) {
    if (wantPageFormat) {
      res.json({
        connection_peers: settings.network_page.connections_table.enabled ? connection_peers : [],
        addnode_peers: settings.network_page.addnodes_table.enabled ? addnode_peers : [],
        onetry_peers: settings.network_page.onetry_table.enabled ? onetry_peers : []
      });
    } else {
      connection_peers.forEach(function (peer) {
        delete peer.ipv6;
        delete peer.table_type;
      });
      res.json(connection_peers);
    }
  });
});

// get the list of masternodes from local collection
app.use('/ext/getmasternodelist', function(req, res) {
  const apiEnabled = (settings.api_page.enabled == true && settings.api_page.public_apis.ext.getmasternodelist.enabled == true);
  const pageEnabled = (settings.masternodes_page.enabled == true);

  if (apiEnabled || pageEnabled) {
    db.get_masternodes(function(masternodes) {
      for (let i = 0; i < masternodes.length; i++) {
        delete masternodes[i]['_doc']['_id'];
        delete masternodes[i]['_doc']['__v'];
      }
      res.send(masternodes);
    });
  } else
    res.status(403).end(settings.localization.method_disabled);
});

// returns a list of masternode reward txs for a single masternode address from a specific block height
app.use('/ext/getmasternoderewards/:hash/:since', function(req, res) {
  // check if the getmasternoderewards api is enabled
  if (settings.api_page.enabled == true && settings.api_page.public_apis.ext.getmasternoderewards.enabled == true) {
    const normalizedHash = security.normalizeAddressQuery(req.params.hash, { allowSpecial: false });
    const sinceStr = String(req.params.since || '');
    const sinceNum = /^\d+$/.test(sinceStr) ? Number(sinceStr) : NaN;
    if (!normalizedHash || !Number.isSafeInteger(sinceNum) || sinceNum < 0) {
      res.status(400).json({ error: 'Invalid hash or since parameter' });
      return;
    }

    const maxItems = (settings.api_page.public_apis.ext.getmasternoderewards && Number.isInteger(settings.api_page.public_apis.ext.getmasternoderewards.max_items_per_query) && settings.api_page.public_apis.ext.getmasternoderewards.max_items_per_query > 0)
      ? settings.api_page.public_apis.ext.getmasternoderewards.max_items_per_query
      : 500;

    db.get_masternode_rewards(normalizedHash, sinceNum, function(rewards) {
      if (rewards != null) {
        // db layer fetches maxItems + 1 so exact-cap results are distinguishable from real truncation
        const truncated = rewards.length > maxItems;
        if (truncated)
          rewards = rewards.slice(0, maxItems);

        // loop through the tx list to fix vout values and remove unnecessary data such as the always empty vin array and the mongo _id and __v keys
        for (let i = 0; i < rewards.length; i++) {
          // remove unnecessary data keys
          delete rewards[i]['vin'];
          delete rewards[i]['_id'];
          delete rewards[i]['__v'];
          // convert amounts from satoshis
          rewards[i]['total'] = new Decimal(rewards[i]['total'].toString()).div(100000000).toString();
          rewards[i]['vout']['amount'] = new Decimal(rewards[i]['vout']['amount'].toString()).div(100000000).toString();
        }

        res.setHeader('X-Result-Limit', String(maxItems));
        if (truncated)
          res.setHeader('X-Result-Truncated', 'true');

        // return list of masternode rewards
        res.json(rewards);
      } else
        res.status(500).send({error: "failed to retrieve masternode rewards", hash: normalizedHash, since: sinceNum});
    });
  } else
    res.status(403).end(settings.localization.method_disabled);
});

// returns the total masternode rewards received for a single masternode address from a specific block height
app.use('/ext/getmasternoderewardstotal/:hash/:since', function(req, res) {
  // check if the getmasternoderewardstotal api is enabled
  if (settings.api_page.enabled == true && settings.api_page.public_apis.ext.getmasternoderewardstotal.enabled == true) {
    const normalizedHash = security.normalizeAddressQuery(req.params.hash, { allowSpecial: false });
    const sinceStr = String(req.params.since || '');
    const sinceNum = /^\d+$/.test(sinceStr) ? Number(sinceStr) : NaN;
    if (!normalizedHash || !Number.isSafeInteger(sinceNum) || sinceNum < 0) {
      res.status(400).json({ error: 'Invalid hash or since parameter' });
      return;
    }

    db.get_masternode_rewards_totals(normalizedHash, sinceNum, function(total_rewards) {
      if (total_rewards != null) {
        // return the total of masternode rewards
        res.setHeader('content-type', 'text/plain');
        res.end(total_rewards.toFixed(8));
      } else
        res.status(500).send({error: "failed to retrieve masternode rewards", hash: normalizedHash, since: sinceNum});
    });
  } else
    res.status(403).end(settings.localization.method_disabled);
});

// get the list of orphans from local collection
app.use('/ext/getorphanlist/:start/:length', function(req, res) {
  if (settings.orphans_page.enabled == true) {
    const parsedStart = parseInt(req.params.start, 10);
    const safeStart = (!Number.isFinite(parsedStart) || parsedStart < 0) ? 0 : parsedStart;
    const parsedLength = parseInt(req.params.length, 10);
    const safeLength = (!Number.isFinite(parsedLength) || parsedLength < 1) ? 10 : Math.min(parsedLength, 100);

    db.get_orphans(safeStart, safeLength, function(orphans, count) {
      var data = [];

      for (let i = 0; i < orphans.length; i++) {
        data.push([
          orphans[i].blockindex,
          orphans[i].orphan_blockhash,
          orphans[i].good_blockhash,
          orphans[i].prev_blockhash,
          orphans[i].next_blockhash
        ]);
      }

      res.json({"data": data, "recordsTotal": count, "recordsFiltered": count});
    });
  } else
    res.status(403).end(settings.localization.method_disabled);
});

// get the last updated date for a particular section
app.use('/ext/getlastupdated/:section', function(req, res) {
  const section = (req.params.section == null ? '' : String(req.params.section).toLowerCase());

  switch (section) {
    case 'blockchain':
    case 'movement':
      if (section === 'movement' && settings.movement_page.enabled !== true) {
        res.status(403).end(settings.localization.method_disabled);
        return;
      }
      db.get_stats(settings.coin.name, function (stats) {
        res.json({'last_updated_date': (stats && stats.blockchain_last_updated != null ? stats.blockchain_last_updated : 0)});
      });
      break;
    default:
      res.status(400).json({error: 'Cannot find last updated date'});
  }
});

app.use('/ext/getnetworkchartdata', function(req, res) {
  const cached = networkChartCache.get('chart');
  if (cached !== undefined) {
    res.send(cached);
    return;
  }
  db.get_network_chart_data(function(data) {
    if (data) {
      networkChartCache.set('chart', data);
      res.send(data);
    } else
      res.send();
  });
});

app.use('/system/restartexplorer', function(req, res, next) {
  const configuredToken = (settings.webserver && typeof settings.webserver.restart_token === 'string') ? settings.webserver.restart_token : '';
  const providedToken = (typeof req.headers['x-restart-token'] === 'string') ? req.headers['x-restart-token'] : '';
  const remoteAddr = (req.socket && typeof req.socket.remoteAddress === 'string') ? req.socket.remoteAddress : '';
  const isLoopback = (remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1');

  if (configuredToken.length > 0 && isLoopback && security.timingSafeEqualStr(configuredToken, providedToken)) {
    if (typeof process.send !== 'function') {
      res.status(501).json({ error: 'Cluster restart IPC is unavailable in standalone mode' });
      return;
    }
    process.send('restart');
    res.end();
  } else {
    var err = new Error(settings.localization.error_not_found);
    err.status = 404;
    next(err);
  }
});

var market_data = [];
var market_count = 0;

// check if markets are enabled
if (settings.markets_page.enabled == true) {
  // dynamically populate market data
  Object.keys(settings.markets_page.exchanges).forEach(function (key) {
    // check if market is enabled via settings
    if (settings.markets_page.exchanges[key].enabled == true) {
      // check if market is installed/supported
      if (db.fs.existsSync('./lib/markets/' + key + '.js')) {
        // load market file
        var exMarket = require('./lib/markets/' + key);
        // save market_name and market_logo from market file to settings
        market_data.push({
          id: key,
          name: (exMarket.market_name == null ? '' : exMarket.market_name),
          alt_name: (exMarket.market_name_alt == null ? '' : exMarket.market_name_alt),
          logo: (exMarket.market_logo == null ? '' : exMarket.market_logo),
          alt_logo: (exMarket.market_logo_alt == null ? '' : exMarket.market_logo_alt),
          trading_pairs: []
        });
        // loop through all trading pairs for this market
        for (var i = 0; i < settings.markets_page.exchanges[key].trading_pairs.length; i++) {
          var isAlt = false;
          var pair = settings.markets_page.exchanges[key].trading_pairs[i].toUpperCase(); // ensure trading pair setting is always uppercase
          var coin_symbol = pair.split('/')[0];
          var pair_symbol = pair.split('/')[1];

          // determine if using the alt name + logo
          if (exMarket.market_url_template != null && exMarket.market_url_template != '') {
            switch ((exMarket.market_url_case == null || exMarket.market_url_case == '' ? 'l' : exMarket.market_url_case.toLowerCase())) {
              case 'l':
              case 'lower':
                isAlt = (exMarket.isAlt != null ? exMarket.isAlt({coin: coin_symbol.toLowerCase(), exchange: pair_symbol.toLowerCase()}) : false);
                break;
              case 'u':
              case 'upper':
                isAlt = (exMarket.isAlt != null ? exMarket.isAlt({coin: coin_symbol.toUpperCase(), exchange: pair_symbol.toUpperCase()}) : false);
                break;
              default:
            }
          }

          // add trading pair to market_data
          market_data[market_data.length - 1].trading_pairs.push({
            pair: pair,
            isAlt: isAlt
          });

          // increment the market count
          market_count++;
        }

        // sort trading pairs by alt status
        market_data[market_data.length - 1].trading_pairs.sort(function(a, b) {
          if (a.isAlt < b.isAlt)
            return -1;
          else if (a.isAlt > b.isAlt)
            return 1;
          else
            return 0;
        });
      }
    }
  });

  // sort market data by market name
  market_data.sort(function(a, b) {
    var name1 = a.name.toLowerCase();
    var name2 = b.name.toLowerCase();

    if (name1 < name2)
      return -1;
    else if (name1 > name2)
      return 1;
    else
      return 0;
  });

  // fix default exchange name case
  if (settings.markets_page.default_exchange.exchange_name != null)
    settings.markets_page.default_exchange.exchange_name = settings.markets_page.default_exchange.exchange_name.toLowerCase();
  else
    settings.markets_page.default_exchange.exchange_name = '';

  // fix default exchange trading pair case
  if (settings.markets_page.default_exchange.trading_pair != null)
    settings.markets_page.default_exchange.trading_pair = settings.markets_page.default_exchange.trading_pair.toUpperCase();
  else
    settings.markets_page.default_exchange.trading_pair = '';

  var ex = settings.markets_page.exchanges;
  var ex_name = settings.markets_page.default_exchange.exchange_name;
  var ex_pair = settings.markets_page.default_exchange.trading_pair;
  var ex_keys = Object.keys(ex);
  var ex_error = '';

  // check to ensure default market and trading pair exist and are enabled
  if (ex[ex_name] == null) {
    // exchange name does not exist in exchanges list
    ex_error = 'Default exchange name is not valid' + ': ' + ex_name;
  } else if (!ex[ex_name].enabled) {
    // exchange is not enabled
    ex_error = 'Default exchange is disabled in settings' + ': ' + ex_name;
  } else if (ex[ex_name].trading_pairs.findIndex(p => p.toUpperCase() == ex_pair.toUpperCase()) == -1) {
    // invalid default exchange trading pair
    ex_error = 'Default exchange trading pair is not valid' + ': ' + ex_pair;
  }

  // check if there was an error msg
  if (ex_error != '') {
    // there was an error, so find the next available market from settings.json
    var new_default_index = -1;

    // find the first enabled exchange with at least one trading pair
    for (var i = 0; i < ex_keys.length; i++) {
      if (ex[ex_keys[i]]['enabled'] === true && ex[ex_keys[i]]['trading_pairs'].length > 0) {
        // found a match so save the index
        new_default_index = i;
        // stop looking for more matches
        break;
      }
    }

    // check if a valid and enabled market was found
    if (new_default_index == -1) {
      // no valid markets found
      console.log('WARNING: ' + ex_error + '. ' + 'No valid or enabled markets found in settings.json. The markets feature will be temporarily disabled. To restore markets functionality, please enable at least 1 market and ensure at least 1 valid trading pair is added. Finally, restart the explorer to resolve the problem');
      // disable the markets feature for this session
      settings.markets_page.enabled = false;
    } else {
      // a valid and enabled market was found to replace the default
      console.log('WARNING: ' + ex_error + '. ' + 'Default exchange will be set to' + ': ' + ex_keys[new_default_index] + '[' + ex[ex_keys[new_default_index]].trading_pairs[0].toUpperCase() + ']');
      // set new default exchange data
      settings.markets_page.default_exchange.exchange_name = ex_keys[new_default_index];
      settings.markets_page.default_exchange.trading_pair = ex[ex_keys[new_default_index]].trading_pairs[0].toUpperCase();
    }
  }
}

// check if home_link_logo file exists
if (!db.fs.existsSync(path.join('./public', settings.shared_pages.page_header.home_link_logo)))
  settings.shared_pages.page_header.home_link_logo = '';

// always disable the rpc masternode list cmd from public apis
settings.api_page.public_apis.rpc.getmasternodelist = { "enabled": false };

// locals
app.set('explorer_version', package_metadata.version);
app.set('localization', settings.localization);
app.set('coin', settings.coin);
app.set('network_history', settings.network_history);
app.set('shared_pages', settings.shared_pages);
app.set('index_page', settings.index_page);
app.set('block_page', settings.block_page);
app.set('transaction_page', settings.transaction_page);
app.set('address_page', settings.address_page);
app.set('error_page', settings.error_page);
app.set('masternodes_page', settings.masternodes_page);
app.set('movement_page', settings.movement_page);
app.set('network_page', settings.network_page);
app.set('richlist_page', settings.richlist_page);
app.set('markets_page', settings.markets_page);
app.set('api_page', settings.api_page);
app.set('claim_address_page', settings.claim_address_page);
app.set('orphans_page', settings.orphans_page);
app.set('captcha', settings.captcha);
app.set('labels', settings.labels);
app.set('default_coingecko_ids', settings.default_coingecko_ids);
app.set('api_cmds', settings.api_cmds);
app.set('blockchain_specific', settings.blockchain_specific);
app.set('plugins', settings.plugins);

// determine panel offset based on which panels are enabled
var paneltotal = 5;
var panelcount = (settings.shared_pages.page_header.panels.network_panel.enabled == true && settings.shared_pages.page_header.panels.network_panel.display_order > 0 ? 1 : 0) +
  (settings.shared_pages.page_header.panels.difficulty_panel.enabled == true && settings.shared_pages.page_header.panels.difficulty_panel.display_order > 0 ? 1 : 0) +
  (settings.shared_pages.page_header.panels.masternodes_panel.enabled == true && settings.shared_pages.page_header.panels.masternodes_panel.display_order > 0 ? 1 : 0) +
  (settings.shared_pages.page_header.panels.coin_supply_panel.enabled == true && settings.shared_pages.page_header.panels.coin_supply_panel.display_order > 0 ? 1 : 0) +
  (settings.shared_pages.page_header.panels.price_panel.enabled == true && settings.shared_pages.page_header.panels.price_panel.display_order > 0 ? 1 : 0) +
  (settings.shared_pages.page_header.panels.usd_price_panel.enabled == true && settings.shared_pages.page_header.panels.usd_price_panel.display_order > 0 ? 1 : 0) +
  (settings.shared_pages.page_header.panels.market_cap_panel.enabled == true && settings.shared_pages.page_header.panels.market_cap_panel.display_order > 0 ? 1 : 0) +
  (settings.shared_pages.page_header.panels.usd_market_cap_panel.enabled == true && settings.shared_pages.page_header.panels.usd_market_cap_panel.display_order > 0 ? 1 : 0) +
  (settings.shared_pages.page_header.panels.logo_panel.enabled == true && settings.shared_pages.page_header.panels.logo_panel.display_order > 0 ? 1 : 0) +
  (settings.shared_pages.page_header.panels.spacer_panel_1.enabled == true && settings.shared_pages.page_header.panels.spacer_panel_1.display_order > 0 ? 1 : 0) +
  (settings.shared_pages.page_header.panels.spacer_panel_2.enabled == true && settings.shared_pages.page_header.panels.spacer_panel_2.display_order > 0 ? 1 : 0) +
  (settings.shared_pages.page_header.panels.spacer_panel_3.enabled == true && settings.shared_pages.page_header.panels.spacer_panel_3.display_order > 0 ? 1 : 0);
app.set('paneloffset', paneltotal + 1 - panelcount);

// determine panel order
var panel_order = new Array();

if (settings.shared_pages.page_header.panels.network_panel.enabled == true && settings.shared_pages.page_header.panels.network_panel.display_order > 0) panel_order.push({name: 'network_panel', val: settings.shared_pages.page_header.panels.network_panel.display_order});
if (settings.shared_pages.page_header.panels.difficulty_panel.enabled == true && settings.shared_pages.page_header.panels.difficulty_panel.display_order > 0) panel_order.push({name: 'difficulty_panel', val: settings.shared_pages.page_header.panels.difficulty_panel.display_order});
if (settings.shared_pages.page_header.panels.masternodes_panel.enabled == true && settings.shared_pages.page_header.panels.masternodes_panel.display_order > 0) panel_order.push({name: 'masternodes_panel', val: settings.shared_pages.page_header.panels.masternodes_panel.display_order});
if (settings.shared_pages.page_header.panels.coin_supply_panel.enabled == true && settings.shared_pages.page_header.panels.coin_supply_panel.display_order > 0) panel_order.push({name: 'coin_supply_panel', val: settings.shared_pages.page_header.panels.coin_supply_panel.display_order});
if (settings.shared_pages.page_header.panels.price_panel.enabled == true && settings.shared_pages.page_header.panels.price_panel.display_order > 0) panel_order.push({name: 'price_panel', val: settings.shared_pages.page_header.panels.price_panel.display_order});
if (settings.shared_pages.page_header.panels.usd_price_panel.enabled == true && settings.shared_pages.page_header.panels.usd_price_panel.display_order > 0) panel_order.push({name: 'usd_price_panel', val: settings.shared_pages.page_header.panels.usd_price_panel.display_order});
if (settings.shared_pages.page_header.panels.market_cap_panel.enabled == true && settings.shared_pages.page_header.panels.market_cap_panel.display_order > 0) panel_order.push({name: 'market_cap_panel', val: settings.shared_pages.page_header.panels.market_cap_panel.display_order});
if (settings.shared_pages.page_header.panels.usd_market_cap_panel.enabled == true && settings.shared_pages.page_header.panels.usd_market_cap_panel.display_order > 0) panel_order.push({name: 'usd_market_cap_panel', val: settings.shared_pages.page_header.panels.usd_market_cap_panel.display_order});
if (settings.shared_pages.page_header.panels.logo_panel.enabled == true && settings.shared_pages.page_header.panels.logo_panel.display_order > 0) panel_order.push({name: 'logo_panel', val: settings.shared_pages.page_header.panels.logo_panel.display_order});
if (settings.shared_pages.page_header.panels.spacer_panel_1.enabled == true && settings.shared_pages.page_header.panels.spacer_panel_1.display_order > 0) panel_order.push({name: 'spacer_panel_1', val: settings.shared_pages.page_header.panels.spacer_panel_1.display_order});
if (settings.shared_pages.page_header.panels.spacer_panel_2.enabled == true && settings.shared_pages.page_header.panels.spacer_panel_2.display_order > 0) panel_order.push({name: 'spacer_panel_2', val: settings.shared_pages.page_header.panels.spacer_panel_2.display_order});
if (settings.shared_pages.page_header.panels.spacer_panel_3.enabled == true && settings.shared_pages.page_header.panels.spacer_panel_3.display_order > 0) panel_order.push({name: 'spacer_panel_3', val: settings.shared_pages.page_header.panels.spacer_panel_3.display_order});

panel_order.sort(function(a,b) { return a.val - b.val; });

for (var i = 1; i < 6; i++)
  app.set('panel'+i.toString(), ((panel_order.length >= i) ? panel_order[i-1].name : ''));

app.set('market_data', market_data);
app.set('market_count', market_count);

// catch 404 and forward to error handler
app.use(function(req, res, next) {
    var err = new Error('Not Found');
    err.status = 404;
    next(err);
});

// error handler - will print stacktrace when in development mode, otherwise no stacktraces or internal error details are leaked
app.use(function(err, req, res, next) {
  if (res.headersSent)
    return next(err);

  const status = (err && Number.isInteger(err.status)) ? err.status : 500;
  const isDev = (app.get('env') === 'development');
  res.status(status);
  res.render('error', {
    message: (isDev || status < 500) ? (err && err.message ? err.message : 'Error') : 'Internal Server Error',
    error: isDev ? err : {}
  });
});

let tlsServer = null;
let tlsWatcher = null;
let tlsRefreshTimer = null;

function readCertsSync() {
  try {
    const key = db.fs.readFileSync(settings.webserver.tls.key_file);
    const cert = db.fs.readFileSync(settings.webserver.tls.cert_file);
    const ca = settings.webserver.tls.chain_file
      ? db.fs.readFileSync(settings.webserver.tls.chain_file)
      : undefined;
    return ca ? { key, cert, ca } : { key, cert };
  } catch (e) {
    console.warn('There was a problem reading tls certificates. Check that the certificate, chain and key paths are correct:', e && e.message ? e.message : e);
    return null;
  }
}

function reloadTlsContext(server, certReader) {
  const reader = (typeof certReader === 'function') ? certReader : readCertsSync;
  const nextCerts = reader();
  if (!nextCerts)
    return false;
  try {
    server.setSecureContext(nextCerts);
    return true;
  } catch (err) {
    console.warn('Failed to reload TLS secure context; keeping previous context:', err && err.message ? err.message : err);
    return false;
  }
}

function startTlsServer() {
  if (settings.webserver.tls.enabled !== true || tlsServer != null)
    return tlsServer;

  const initialCerts = readCertsSync();
  if (!initialCerts) {
    console.warn('TLS server not started because certificates could not be read.');
    return null;
  }

  const https = require('https');
  tlsServer = https.createServer(initialCerts, app);
  tlsServer.on('error', (err) => {
    console.error('HTTPS server error:', err);
  });
  tlsServer.listen(settings.webserver.tls.port);

  try {
    tlsWatcher = db.fs.watch(path.dirname(settings.webserver.tls.key_file), () => {
      clearTimeout(tlsRefreshTimer);
      tlsRefreshTimer = setTimeout(() => {
        if (tlsServer)
          reloadTlsContext(tlsServer);
      }, 1000);
    });
    tlsWatcher.on('error', (err) => {
      console.warn('TLS certificate watcher error:', err && err.message ? err.message : err);
    });
  } catch (e) {
    console.warn('There was a problem watching tls certificates:', e && e.message ? e.message : e);
  }

  return tlsServer;
}

function closeTlsResources() {
  clearTimeout(tlsRefreshTimer);
  tlsRefreshTimer = null;
  if (tlsWatcher) {
    try {
      tlsWatcher.close();
    } catch {
      // ignore watcher close errors
    }
    tlsWatcher = null;
  }
  if (tlsServer) {
    const serverToClose = tlsServer;
    tlsServer = null;
    try {
      if (typeof serverToClose.closeIdleConnections === 'function')
        serverToClose.closeIdleConnections();
      serverToClose.close();
    } catch {
      // ignore close errors
    }
  }
}

app._startTlsServer = startTlsServer;
app._closeTlsResources = closeTlsResources;
app._reloadTlsContext = reloadTlsContext;
app._clearResponseCaches = function() {
  summaryCache.clear();
  networkChartCache.clear();
};

// get the latest git commit id (if exists)
exec('git rev-parse HEAD', (err, stdout, stderr) => {
  // check if the commit id was returned
  if (stdout != null && stdout != '') {
    // set the explorer revision code based on the git commit id
    app.set('revision', stdout.substring(0, 7));
  }
});

module.exports = app;