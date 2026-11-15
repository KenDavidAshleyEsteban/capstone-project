const mongoose = require('mongoose');
const { randomUUID } = require('node:crypto');

const storeSchema = new mongoose.Schema({
  id: { type: String, required: true, unique: true, default: () => `store-${randomUUID()}` },
  ownerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  location: { type: String, required: true, trim: true, maxlength: 300 },
  city: { type: String, required: true, trim: true, maxlength: 100 },
  barangay: { type: String, default: '', maxlength: 100 },
  description: { type: String, default: '', maxlength: 1000 },
  specialties: { type: [String], default: [] },
  contactPhone: { type: String, default: '', maxlength: 40 },
  contactEmail: { type: String, default: '', maxlength: 254 },
  website: { type: String, default: '', maxlength: 500 },
  hours: { type: String, default: '', maxlength: 300 },
  coordinates: { type: [Number], default: null },
  revision: { type: Number, default: 0 }
}, { timestamps: true });

module.exports = mongoose.model('Store', storeSchema);
