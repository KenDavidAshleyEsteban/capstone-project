const mongoose = require('mongoose');
const walletSchema = new mongoose.Schema({
  buyerId: { type: String, required: true },
  storeId: { type: String, required: true },
  store: { type: String, required: true },
  balance: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
  lifetimeEarned: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
  lifetimeSpent: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger }
}, { timestamps: true });
walletSchema.index({ buyerId: 1, storeId: 1 }, { unique: true });
// Keep the original buyer-only unique index and balances intact for migration.
module.exports = mongoose.model('LoyaltyWallet', walletSchema, 'storeloyaltywallets');
