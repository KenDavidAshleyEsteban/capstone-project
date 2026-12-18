const mongoose = require('mongoose');
const { canonical } = require('../utils/sellerIds');
const debitSchema = new mongoose.Schema({
  walletId: { type: mongoose.Schema.Types.ObjectId, required: true },
  points: { type: Number, required: true, min: 1, validate: Number.isSafeInteger }
}, { _id: false });

const redemptionSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  buyerId: { type: String, required: true, index: true },
  requestId: { type: String, required: true },
  rewardId: { type: String, required: true },
  title: { type: String, required: true },
  description: String,
  productId: mongoose.Schema.Types.ObjectId,
  store: { type: String, required: true },
  storeId: { type: String, set: canonical, required: true },
  cost: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
  // Written only by the transaction that charges this pickup. Older rows lack this evidence.
  debit: { type: debitSchema, immutable: true },
  status: { type: String, enum: ['Ready for pickup', 'Collected', 'Expired'], default: 'Ready for pickup' },
  collectBy: Date,
  refundedAt: Date,
  // Seller edits must not change which stock was deducted at redemption.
  inventorySource: { type: String, enum: ['product', 'reward', 'unlimited', 'legacy'] },
  inventoryReview: Boolean,
  collectedAt: Date,
  collectedBy: String,
  fulfillmentMethod: { type: String, enum: ['qr', 'manual'] },
  date: { type: String, required: true },
  code: { type: String, required: true, unique: true }
}, { timestamps: true });
redemptionSchema.index({ buyerId: 1, requestId: 1 }, { unique: true });
redemptionSchema.index({ storeId: 1, rewardId: 1 });
redemptionSchema.index({ status: 1, collectBy: 1 });
redemptionSchema.index({ productId: 1, status: 1 }, { partialFilterExpression: { productId: { $type: 'objectId' } } });
module.exports = mongoose.model('RewardRedemption', redemptionSchema);
