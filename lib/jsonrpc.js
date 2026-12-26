var http = require('http'),
    https = require('https');

var defaultHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 64 });
var defaultHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64 });

var Client = function(opts) {
  this.opts = opts || {};
  this.http = this.opts.ssl ? https : http;
  this.agent = this.opts.agent !== undefined
    ? this.opts.agent
    : (this.opts.ssl ? defaultHttpsAgent : defaultHttpAgent);
};

Client.prototype.call = function(method, params, callback, errback, path) {
  var time = Date.now();
  var isBatch = Array.isArray(method);
  var isSingleUnwrapped = !isBatch || method.length === 1;
  var requestPayload;

  if (isBatch) {
    // multiple rpc batch call
    requestPayload = [];

    method.forEach(function(batchCall, i) {
      requestPayload.push({
        id: time + '-' + i,
        method: batchCall.method,
        params: batchCall.params
      });
    });
  } else {
    // single rpc call
    requestPayload = {
      id: time,
      method: method,
      params: params
    };
  }

  // encode request into JSON
  var requestJSON = JSON.stringify(requestPayload);
  var contentLength = Buffer.byteLength(requestJSON, 'utf8');

  // prepare request options
  var requestOptions = {
    host: this.opts.host,
    port: this.opts.port,
    method: 'POST',
    path: path || '/',
    headers: {
      'Host': this.opts.host,
      'Content-Type': 'application/json',
      'Content-Length': contentLength
    },
    agent: this.agent,
    rejectUnauthorized: this.opts.ssl && this.opts.sslStrict !== false
  };

  if (this.opts.ssl && this.opts.sslCa) {
    requestOptions.ca = this.opts.sslCa;
  }

  // use HTTP auth if user and password set
  if (this.opts.username && this.opts.password)
    requestOptions.auth = this.opts.username + ':' + this.opts.password;

  var cbCalled = false;
  var reqTimeout = null;
  var timeoutMs = this.opts.timeout || 30000;
  var safeErrback = (typeof errback === 'function') ? errback : function() {};
  var safeCallback = (typeof callback === 'function') ? callback : function() {};

  function clearReqTimeout() {
    if (reqTimeout != null) {
      clearTimeout(reqTimeout);
      reqTimeout = null;
    }
  }

  function fail(err) {
    if (cbCalled)
      return;
    cbCalled = true;
    clearReqTimeout();
    safeErrback(err);
  }

  function succeed(result, headers) {
    if (cbCalled)
      return;
    cbCalled = true;
    clearReqTimeout();
    safeCallback(result, headers);
  }

  var request = this.http.request(requestOptions);

  // overall request timeout covering connect, headers, and full response body
  reqTimeout = setTimeout(function() {
    if (cbCalled)
      return;
    var err = new Error('ETIMEDOUT');
    err.code = 'ETIMEDOUT';
    fail(err);
    request.destroy();
  }, timeoutMs);

  // socket inactivity timeout
  request.setTimeout(timeoutMs, function() {
    if (cbCalled)
      return;
    var err = new Error('ESOCKETTIMEDOUT');
    err.code = 'ESOCKETTIMEDOUT';
    fail(err);
    request.destroy();
  });

  request.on('error', function(err) {
    fail(err);
  });

  request.on('response', function(response) {
    var chunks = [];

    response.on('data', function(chunk) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });

    response.on('error', function(err) {
      fail(err);
    });

    response.on('aborted', function() {
      var err = new Error('Response aborted before completion');
      err.code = 'ECONNRESET';
      fail(err);
    });

    response.on('close', function() {
      if (!response.complete && !cbCalled) {
        var err = new Error('Response closed prematurely');
        err.code = 'ECONNRESET';
        fail(err);
      }
    });

    response.on('end', function() {
      if (cbCalled)
        return;

      var body = Buffer.concat(chunks).toString('utf8');
      var decoded;
      var err;

      try {
        decoded = JSON.parse(body);
      } catch (e) {
        if (response.statusCode !== 200) {
          err = new Error('Invalid params, response status code: ' + response.statusCode);
          err.code = -32602;
        } else {
          err = new Error('Problem parsing JSON response from server');
          err.code = -32603;
        }
        fail(err);
        return;
      }

      if (decoded == null || typeof decoded !== 'object') {
        err = new Error('Invalid JSON-RPC response payload');
        err.code = -32603;
        fail(err);
        return;
      }

      if (!isSingleUnwrapped) {
        if (!Array.isArray(decoded)) {
          err = new Error('Expected array response for batch JSON-RPC call');
          err.code = -32603;
          fail(err);
          return;
        }
        succeed(decoded, response.headers);
        return;
      }

      var decodedResponse = Array.isArray(decoded) ? decoded[0] : decoded;
      if (decodedResponse == null || typeof decodedResponse !== 'object') {
        err = new Error('Empty or invalid JSON-RPC response item');
        err.code = -32603;
        fail(err);
        return;
      }

      if (Object.prototype.hasOwnProperty.call(decodedResponse, 'error') && decodedResponse.error != null) {
        var rpcErrObj = (typeof decodedResponse.error === 'object') ? decodedResponse.error : { message: String(decodedResponse.error) };
        err = new Error(rpcErrObj.message || 'RPC error');
        if (rpcErrObj.code != null)
          err.code = rpcErrObj.code;
        fail(err);
      } else if (Object.prototype.hasOwnProperty.call(decodedResponse, 'result')) {
        succeed(decodedResponse.result, response.headers);
      } else {
        err = new Error('Malformed JSON-RPC response: missing result and error');
        err.code = -32603;
        fail(err);
      }
    });
  });

  request.end(requestJSON);
};

module.exports.Client = Client;
module.exports.defaultHttpAgent = defaultHttpAgent;
module.exports.defaultHttpsAgent = defaultHttpsAgent;