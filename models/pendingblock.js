const mongoose = require('mongoose');
const Schema = mongoose.Schema;

const PendingBlockSchema = new Schema({
  blockindex: { type: Number, required: true, index: true },
  blockhash: { type: String, required: true, lowercase: true },
  direction: { type: String, enum: ['apply', 'rollback'], required: true },
  state: { type: String, enum: ['staged', 'applying_addresses', 'reverting_addresses'], required: true },
  tx_docs: { type: Array, default: [] },
  txids: { type: [String], default: [] },
  address_tx_ops: { type: Array, default: [] },
  address_deltas: { type: Array, default: [] },
  affected_addresses: { type: [String], default: [] },
  coinbase_before_sent: { type: String, default: '0' },
  coinbase_delta: { type: String, default: '0' },
  advance_stats_last: { type: Boolean, default: false },
  created_at: { type: Date, default: Date.now }
}, { id: false });

PendingBlockSchema.index({ blockindex: 1, blockhash: 1, direction: 1 }, { unique: true });

module.exports = mongoose.model('PendingBlock', PendingBlockSchema);
