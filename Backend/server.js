const mongoose = require('mongoose');
const path = require('path');
const dotenv = require('dotenv');

dotenv.config({ path: path.join(process.cwd(), '.env') });
dotenv.config({ path: path.join(__dirname, '.env') });

try {
  require('./config/environment').validateEnvironment();
} catch (error) {
  console.error(`Startup configuration error: ${error.message}`);
  console.error('Copy Backend/.env.example to Backend/.env and set the required values before starting the server.');
  process.exit(1);
}

const app = require('./app');
const PORT = process.env.PORT || 5000;

// Inspect existing deployments before Mongoose can build indexes or write data.
mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false })
  .then(async () => {
    const db = mongoose.connection.db;
    const { verifyEarlier, audits } = require('./utils/databaseStages');
    const existing = await db.listCollections({ name: { $in: [
      'storeloyaltywallets', 'loyaltywallets', 'rewardredemptions', 'buyerreceipts', 'reservations', 'products', 'sales', 'storerewards'
    ] } }).hasNext();
    // A new installation has no historical data to migrate.
    if (!existing) await audits['2'](db, true);
    else await verifyEarlier(db).catch(error => {
      console.error(error.message);
      throw error;
    });
    await Promise.all(Object.values(mongoose.models).map(model => model.createIndexes()));
    await require('./utils/initializeEvents')();
    await require('./utils/storeRewards').importEnabledTemplates();
    const expiry = require('./utils/rewardExpiry');
    const holds = require('./utils/reservationExpiry');
    console.log(`Connected to MongoDB database: ${mongoose.connection.name}`);
    const server = app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
    const { monitor } = require('./utils/reconciliation');
    server.once('close', expiry.startExpiryWorker(() => monitor('rewards', expiry.sweepExpired)));
    server.once('close', expiry.startExpiryWorker(() => monitor('reservations', holds.sweepExpired)));
  })
  .catch(async (err) => {
    console.error('Database connection failure:', err.name);
    await mongoose.disconnect();
    process.exitCode = 1;
  });
