const mongoose = require('mongoose');
const redemptionSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true },
  buyerId: { type: String, required: true, index: true },
  requestId: { type: String, required: true },
  rewardId: { type: String, required: true },
  title: { type: String, required: true },
  description: String,
  productId: mongoose.Schema.Types.ObjectId,
  store: { type: String, required: true },
  storeId: { type: String, required: true },
  cost: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
  status: { type: String, enum: ['Ready for pickup', 'Collected'], default: 'Ready for pickup' },
  collectedAt: Date,
  collectedBy: String,
  fulfillmentMethod: { type: String, enum: ['qr', 'manual'] },
  date: { type: String, required: true },
  code: { type: String, required: true, unique: true }
}, { timestamps: true });
redemptionSchema.index({ buyerId: 1, requestId: 1 }, { unique: true });
redemptionSchema.index({ storeId: 1, rewardId: 1 });
module.exports = mongoose.model('RewardRedemption', redemptionSchema);
