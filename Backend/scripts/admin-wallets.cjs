const fs = require('node:fs');
const mongoose = require('mongoose');
const { inspect, reconcile, settleDue } = require('../utils/adminWallets');
require('dotenv').config({ quiet: true });

async function main() {
  const [, , action, file] = process.argv;
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI is required.');
  await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false });
  if (action === '--apply' && file) {
    const { destinations } = JSON.parse(fs.readFileSync(file, 'utf8'));
    console.log('Reconciled buyer/admin pairs:', await reconcile(destinations));
  } else if (action === '--settle-due') {
    console.log(JSON.stringify(await settleDue(), null, 2));
  } else if (!action) {
    console.log(JSON.stringify(await inspect(), null, 2));
  } else throw new Error('Use no arguments for preview or --apply <reviewed.json>.');
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
}).finally(() => mongoose.disconnect());
