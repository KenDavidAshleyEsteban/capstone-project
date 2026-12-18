const mongoose = require('mongoose');
const { canonical } = require('../utils/sellerIds');

const rewardSchema = new mongoose.Schema({
  storeId: { type: String, set: canonical, required: true },
  id: { type: String, required: true },
  title: { type: String, required: true, trim: true, maxlength: 100 },
  description: { type: String, required: true, trim: true, maxlength: 500 },
  cost: { type: Number, required: true, min: 1, max: 1000000, validate: Number.isSafeInteger },
  enabled: { type: Boolean, required: true, default: false },
  archived: { type: Boolean, default: false },
  // Without a linked product, null is unlimited and zero is sold out.
  productId: { type: mongoose.Schema.Types.ObjectId, default: null },
  stock: { type: Number, min: 0, max: 1000000, default: null, validate: n => n === null || Number.isSafeInteger(n) },
  // Seller edits invalidate buyer quotes. Redemptions only advance the editor version.
  revision: { type: Number, default: 0, min: 0 }
}, { timestamps: true, optimisticConcurrency: true, versionKey: 'version' });

rewardSchema.index({ storeId: 1, id: 1 }, { unique: true });
rewardSchema.index({ enabled: 1, archived: 1 });
module.exports = mongoose.model('StoreReward', rewardSchema);
