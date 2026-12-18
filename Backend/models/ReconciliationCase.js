const mongoose = require('mongoose');

// Stable IDs deduplicate retries across API requests, workers and server restarts.
const schema = new mongoose.Schema({
  _id: String,
  kind: { type: String, enum: ['refund', 'inventory', 'reservation'], required: true },
  reference: { type: String, required: true },
  reason: String,
  attempts: Number,
  firstSeenAt: Date,
  lastSeenAt: Date,
  resolvedAt: Date,
  resolvedBy: String,
  lastRetryBy: String,
  note: String
}, { versionKey: false });
// Retry timestamps change on every sweep. Keep the oldest cases reachable.
schema.index({ resolvedAt: 1, firstSeenAt: 1, _id: 1 });
module.exports = mongoose.model('ReconciliationCase', schema);
