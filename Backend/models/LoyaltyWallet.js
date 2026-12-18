const mongoose = require('mongoose');
const { canonical } = require('../utils/sellerIds');
const { assertTotals } = require('../utils/walletAccounting');
const walletSchema = new mongoose.Schema({
  buyerId: { type: String, required: true },
  storeId: { type: String, set: canonical, required: true },
  store: { type: String, required: true },
  balance: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
  lifetimeEarned: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
  lifetimeSpent: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger }
}, { timestamps: true });
walletSchema.index({ buyerId: 1, storeId: 1 }, { unique: true });
walletSchema.pre('validate', function () { assertTotals(this); });
// Every commerce update returns the full post-write wallet inside a transaction.
walletSchema.post('findOneAndUpdate', function (wallet) { assertTotals(wallet); });
// Keep the original buyer-only unique index and balances intact for migration.
module.exports = mongoose.model('LoyaltyWallet', walletSchema, 'storeloyaltywallets');
