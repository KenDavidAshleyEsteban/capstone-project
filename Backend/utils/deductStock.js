const Product = require('../models/Product');

// Keep the inventory change and its reservation/sale in the same transaction.
async function deductStock(product, quantity, session, { forPickup = false } = {}) {
  if (!Number.isSafeInteger(quantity) || quantity < 1) throw new TypeError('Stock deduction requires a positive whole quantity.');
  if (!session?.inTransaction()) throw new Error('Stock deduction requires an active transaction.');

  const filter = { _id: product._id, storeId: product.storeId, stock: { $gte: quantity } };
  if (forPickup) filter.status = { $nin: ['Pre-order', 'Restock Soon'] };

  // The predicate and pipeline execute as one atomic write. A competing request
  // cannot deduct the last item once stock reaches zero. Pipeline stages derive
  // availability from the new stock and advance the catalog editor's version.
  return Product.findOneAndUpdate(filter, [
    { $set: {
      stock: { $subtract: ['$stock', quantity] },
      __v: { $add: [{ $ifNull: ['$__v', 0] }, 1] }
    } },
    { $set: { status: { $cond: [
      { $in: ['$status', ['Pre-order', 'Restock Soon']] }, '$status',
      { $switch: {
        branches: [
          { case: { $eq: ['$stock', 0] }, then: 'Out of Stock' },
          { case: { $lte: ['$stock', 5] }, then: 'Low Stock' }
        ],
        default: 'Available'
      } }
    ] } } }
  ], { session, returnDocument: 'after', updatePipeline: true });
}

module.exports = deductStock;
