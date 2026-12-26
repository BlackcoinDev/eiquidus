const mongoose = require('mongoose');

const D = (val) => mongoose.Types.Decimal128.fromString(String(val));

function createSampleDbDocuments() {
  const block100Hash = '0000000000000000000000000000000000000000000000000000000000000100';
  const block101Hash = '0000000000000000000000000000000000000000000000000000000000000101';
  const tx100Id = '1111111111111111111111111111111111111111111111111111111111111100';
  const tx101Id = '1111111111111111111111111111111111111111111111111111111111111101';

  return {
    stats: {
      coin: 'Blackcoin',
      count: 101,
      last: 101,
      supply: D('62543210.12345678'),
      txes: 2,
      connections: 8,
      last_price: D('0.00000123'),
      last_usd_price: D('0.025'),
      orphan_index: 100,
      orphan_current: 0,
      newer_claim_address: true,
      address_count: 2,
      schema_version: 1
    },
    addresses: [
      {
        a_id: 'B62qre3erTHsQckNu8F7B5p2A1G9vK8z11',
        received: D('5000000000'),
        sent: D('1000000000'),
        balance: D('4000000000')
      },
      {
        a_id: 'blk1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh',
        received: D('1000000000'),
        sent: D('0'),
        balance: D('1000000000')
      }
    ],
    txes: [
      {
        txid: tx100Id,
        vin: [{ addresses: 'coinbase', amount: D('5000000000') }],
        vout: [{ addresses: 'B62qre3erTHsQckNu8F7B5p2A1G9vK8z11', amount: D('5000000000') }],
        total: D('5000000000'),
        timestamp: 1700000100,
        blockhash: block100Hash,
        blockindex: 100,
        tx_type: 'pow',
        op_return: null,
        algo: null
      },
      {
        txid: tx101Id,
        vin: [{ addresses: 'B62qre3erTHsQckNu8F7B5p2A1G9vK8z11', amount: D('1000000000') }],
        vout: [{ addresses: 'blk1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh', amount: D('1000000000') }],
        total: D('1000000000'),
        timestamp: 1700000164,
        blockhash: block101Hash,
        blockindex: 101,
        tx_type: null,
        op_return: null,
        algo: null
      }
    ],
    addresstxes: [
      { a_id: 'B62qre3erTHsQckNu8F7B5p2A1G9vK8z11', blockindex: 100, txid: tx100Id, amount: D('5000000000') },
      { a_id: 'B62qre3erTHsQckNu8F7B5p2A1G9vK8z11', blockindex: 101, txid: tx101Id, amount: D('-1000000000') },
      { a_id: 'blk1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh', blockindex: 101, txid: tx101Id, amount: D('1000000000') }
    ],
    richlists: [
      {
        coin: 'Blackcoin',
        received: [
          { a_id: 'B62qre3erTHsQckNu8F7B5p2A1G9vK8z11', received: D('5000000000'), balance: D('4000000000'), claim_name: '' }
        ],
        balance: [
          { a_id: 'B62qre3erTHsQckNu8F7B5p2A1G9vK8z11', received: D('5000000000'), balance: D('4000000000'), claim_name: '' }
        ],
        burned: [D('0')]
      }
    ]
  };
}

function createMockRpcClient(handlers = {}) {
  const calls = [];

  return {
    rpc: true,
    calls,
    cmd: function(command, cb) {
      const batch = Array.isArray(command) ? command : [command];
      const item = batch[0];
      calls.push(item);

      const handler = handlers[item.method];
      if (!handler)
        return cb(new Error(`Unexpected RPC method: ${item.method}`), null);

      try {
        const result = handler(item.params || [], calls.length);
        if (result && result instanceof Error)
          return cb(result, null);
        return cb(null, result);
      } catch (err) {
        return cb(err, null);
      }
    }
  };
}

module.exports = {
  createSampleDbDocuments,
  createMockRpcClient
};
