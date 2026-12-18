const mongoose = require('mongoose');
const Reservation = require('../models/Reservation');
const Product = require('../models/Product');
const databaseNow = require('./databaseClock');
const cases = require('./reconciliation');
const indexes = require('./expiryIndexes').reservations;
const { inventoryStatus, MAX_STOCK } = require('./productValidation');

const windowMs = 48 * 60 * 60 * 1000;
const deadline = now => new Date(now.getTime() + windowMs);
const conflict = message => Object.assign(new Error(message), { status: 409 });

async function backfillDeadlines() {
  await indexes.assertSafe(mongoose.connection.db);
  return Reservation.updateMany({ status: 'Reserved', expiresAt: null },
    [{ $set: { expiresAt: { $add: ['$$NOW', windowMs] } } }], { updatePipeline: true });
}

async function restore(row, session) {
  const product = await Product.findOne({ _id: row.productObjectId, storeId: row.storeId }).session(session);
  if (!product) throw conflict('The original store no longer holds this product. Ask an admin to review the reservation.');
  if (product.stock + row.quantity > MAX_STOCK) throw conflict('The original store needs to reconcile its inventory before returning this hold.');
  product.stock += row.quantity;
  product.status = inventoryStatus(product.stock, product.status);
  await product.save({ session, validateModifiedOnly: true });
}

// Completing, cancelling and expiring all compete for the same Reserved row.
async function transition(filter, status, session) {
  const expired = status === 'Expired';
  const stamp = expired ? 'expiredAt' : status === 'Cancelled' ? 'cancelledAt' : 'completedAt';
  const row = await Reservation.findOneAndUpdate({
    ...filter, status: 'Reserved', expiresAt: { $type: 'date' },
    $expr: { [expired ? '$lte' : '$gt']: ['$expiresAt', '$$NOW'] }
  }, [{ $set: { status, [stamp]: '$$NOW' } }], { session, updatePipeline: true, returnDocument: 'after' });
  if (row && status !== 'Completed') await restore(row, session);
  if (row && expired) await cases.resolved('reservation', row.id, session);
  return row;
}

async function sweepExpired(filter = {}) {
  const now = await databaseNow();
  const rows = Reservation.find({ ...filter, status: 'Reserved', expiresAt: { $lte: now } }).select('_id id').lean().cursor();
  let count = 0;
  for await (const row of rows) {
    try {
      if (await mongoose.connection.transaction(session => transition({ _id: row._id }, 'Expired', session))) count++;
    } catch (error) {
      console.error('Reservation return failed', row.id, error.message);
      await cases.failed('reservation', row.id);
    }
  }
  return count;
}

async function audit(db, apply = false) {
  return indexes.audit(db, apply, { status: 'Reserved' }, backfillDeadlines);
}

module.exports = { deadline, backfillDeadlines, transition, sweepExpired, audit };
