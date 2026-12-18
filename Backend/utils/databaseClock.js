const mongoose = require('mongoose');

// Read the primary's wall clock even if no rows exist. The writes themselves
// also compare and stamp $$NOW so a request cannot cross a deadline in transit.
async function databaseNow(session) {
  const row = await mongoose.connection.db.aggregate([
    { $documents: [{}] }, { $project: { now: '$$NOW' } }
  ], { session }).next();
  return row.now;
}

module.exports = databaseNow;
