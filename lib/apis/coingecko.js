const request = require('postman-request');
const base_url = 'https://api.coingecko.com/api/v3/';
const Decimal = require('decimal.js');
const DEFAULT_TIMEOUT_MS = 10000;

function get_coin_list(api_key, cb) {
  request({
    uri: base_url + 'coins/list?include_platform=false' + (api_key == null || api_key == '' ? '' : '&x_cg_demo_api_key=' + encodeURIComponent(api_key)),
    json: true,
    timeout: DEFAULT_TIMEOUT_MS
  }, function (error, response, body) {
    if (error)
      return cb(error, []);
    if (response && response.statusCode && response.statusCode !== 200)
      return cb(`HTTP ${response.statusCode} from CoinGecko API`, []);
    if (body == null || body == '' || typeof body !== 'object')
      return cb('No data returned', []);
    if (body['status'] != null && body['status']['error_message'] != null && body['status']['error_message'] != '')
      return cb(body['status']['error_message'], []);
    return cb(null, body);
  });
}

function get_simple_price(id, currency, market_array, api_key, cb) {
  const safeId = encodeURIComponent(String(id || '').toLowerCase());
  const safeCur = (currency == null || currency === '') ? '' : encodeURIComponent(String(currency).toLowerCase());
  const uri = base_url + `simple/price?ids=${safeId}&vs_currencies=usd${safeCur ? ',' + safeCur : ''}` + (api_key == null || api_key === '' ? '' : '&x_cg_demo_api_key=' + encodeURIComponent(api_key));

  request({ uri, json: true, timeout: DEFAULT_TIMEOUT_MS }, function (error, response, body) {
    if (error)
      return cb(error, new Decimal('0'), new Decimal('0'));
    if (response && response.statusCode && response.statusCode !== 200)
      return cb(`HTTP ${response.statusCode} from CoinGecko API`, new Decimal('0'), new Decimal('0'));
    if (body == null || body == '' || typeof body !== 'object')
      return cb('No data returned', new Decimal('0'), new Decimal('0'));
    if (body['status'] != null && body['status']['error_message'] != null && body['status']['error_message'] != '')
      return cb(body['status']['error_message'], new Decimal('0'), new Decimal('0'));

    try {
      if (market_array != null) {
        let last_price = new Decimal('0');
        let last_usd_price = new Decimal('0');
        let priceCounter = 0;
        let usdCounter = 0;
        let api_market = null;

        if (currency != null && currency != '') {
          const base_index = market_array.findIndex((p) => p.currency.toLowerCase() == currency.toLowerCase());
          if (base_index > -1 && market_array[base_index].coingecko_id)
            api_market = body[market_array[base_index].coingecko_id.toLowerCase()];
        }

        Object.keys(body).forEach(function(key) {
          const market_index = market_array.findIndex((p) => p.coingecko_id && p.coingecko_id.toLowerCase() == key.toLowerCase());
          if (market_index === -1 || !body[key])
            return;

          const usdVal = body[key]['usd'];
          const usdDec = (usdVal != null && Number.isFinite(Number(usdVal)) && Number(usdVal) > 0) ? new Decimal(usdVal.toString()) : null;
          const mktPrice = new Decimal(market_array[market_index].last_price.toString());

          if (currency != null && currency != '' && body[key][currency.toLowerCase()] != null) {
            const curDec = new Decimal(body[key][currency.toLowerCase()].toString());
            if (curDec.isFinite() && curDec.gt(0)) {
              last_price = last_price.add(mktPrice.mul(curDec));
              priceCounter++;
            }
          } else if (api_market != null && api_market['usd'] != null && usdDec != null) {
            const apiUsdDec = new Decimal(api_market['usd'].toString());
            if (apiUsdDec.isFinite() && apiUsdDec.gt(0)) {
              const ratio = apiUsdDec.div(usdDec);
              if (ratio.gt(0)) {
                last_price = last_price.add(mktPrice.div(ratio));
                priceCounter++;
              }
            }
          }

          if (usdDec != null) {
            last_usd_price = last_usd_price.add(mktPrice.mul(usdDec));
            usdCounter++;
          }
        });

        if (priceCounter > 0)
          last_price = last_price.div(priceCounter.toString());
        if (usdCounter > 0)
          last_usd_price = last_usd_price.div(usdCounter.toString());

        return cb(null, last_price, last_usd_price);
      }

      const idKey = String(id || '').toLowerCase();
      const row = body[idKey];
      if (!row || row['usd'] == null)
        return cb('Received unexpected API data response', new Decimal('0'), new Decimal('0'));
      const curPrice = (currency == null || currency === '' || row[currency.toLowerCase()] == null)
        ? new Decimal('0')
        : new Decimal(row[currency.toLowerCase()].toString());
      return cb(null, curPrice, new Decimal(row['usd'].toString()));
    } catch (err) {
      return cb('Received unexpected API data response', new Decimal('0'), new Decimal('0'));
    }
  });
}

module.exports = {
  get_coin_data: function (api_key, cb) {
    get_coin_list(api_key, function (err, coin_list) {
      return cb(err, coin_list);
    });
  },
  get_market_prices: function (id, currency, api_key, cb) {
    get_simple_price(id, currency, null, api_key, function (err, last_price, last_usd) {
      if (last_price == null)
        console.log(`Error: "${currency}" is not a valid coingecko api currency`);

      return cb(err, last_price, last_usd);
    });
  },
  get_avg_market_prices: function (id, currency, market_array, api_key, cb) {
    get_simple_price(id, currency, market_array, api_key, function (err, last_price, last_usd) {
      if (last_price == null)
        console.log(`Error: "${currency}" is not a valid coingecko api currency`);

      return cb(err, last_price, last_usd);
    });
  }
};