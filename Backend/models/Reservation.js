const mongoose = require('mongoose');
const { canonical } = require('../utils/sellerIds');

const reservationSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  buyerId: { type: String, required: true, index: true },
  customer: { type: String, required: true },
  storeId: { type: String, set: canonical, required: true, index: true },
  store: { type: String, required: true },
  productObjectId: { type: mongoose.Schema.Types.ObjectId, required: true },
  productId: { type: String, required: true },
  name: { type: String, required: true },
  image: String,
  grade: String,
  quantity: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
  unitPrice: { type: Number, required: true, min: 0 },
  amount: { type: Number, required: true, min: 0 },
  status: { type: String, enum: ['Reserved', 'Completed', 'Cancelled', 'Expired'], default: 'Reserved' },
  expiresAt: Date,
  expiredAt: Date,
  requestId: { type: String, required: true },
  fingerprint: { type: String, required: true },
  completedAt: Date,
  cancelledAt: Date
}, { timestamps: true });
reservationSchema.index({ buyerId: 1, requestId: 1 }, { unique: true });
reservationSchema.index({ productObjectId: 1, status: 1 });
// A TTL index would delete the evidence needed to restore inventory.
reservationSchema.index({ status: 1, expiresAt: 1 });
module.exports = mongoose.model('Reservation', reservationSchema);
