const router = require('express').Router();
const mongoose = require('mongoose');
const auth = require('../middleware/auth');
const User = require('../models/User');
const Store = require('../models/Store');
const { validateStore, validateRevision, publicStore } = require('../utils/storeValidation');

router.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
router.param('id', (req, res, next, id) => /^store-[\w-]{1,80}$/.test(id) ? next() : res.status(404).json({ message: 'Store not found.' }));

async function account(req, res, next) {
  try {
    if (!mongoose.isObjectIdOrHexString(req.user?.id)) return res.status(401).json({ message: 'Sign in again to manage store details.' });
    const user = await User.findById(req.user.id).select('role isVerified');
    if (!user) return res.status(401).json({ message: 'Your account is no longer available. Sign in again.' });
    if (!user.isVerified) return res.status(403).json({ message: 'Verify your email before adding or changing store details.' });
    if (!['buyer', 'seller', 'admin'].includes(user.role)) return res.status(403).json({ message: 'This account cannot manage store details.' });
    req.storeAccount = user;
    next();
  } catch (error) { next(error); }
}

const canAddStore = (req) => req.user.role === 'seller' && req.storeAccount.role === 'seller';

router.get('/permissions', auth, account, (req, res) => {
  res.json({ canAdd: canAddStore(req), canManageAll: req.storeAccount.role === 'admin' });
});

router.get('/mine', auth, account, async (req, res, next) => {
  if (req.storeAccount.role !== 'seller') return res.status(403).json({ message: 'Only sellers can view their store listings here.' });
  try {
    const stores = await Store.find({ ownerId: req.storeAccount._id }).sort({ createdAt: -1, id: 1 }).lean();
    res.json(stores.map(publicStore));
  } catch (error) { next(error); }
});

router.get('/', async (req, res, next) => {
  try { res.json((await Store.find().sort({ createdAt: -1, id: 1 }).lean()).map(publicStore)); }
  catch (error) { next(error); }
});

router.post('/', auth, account, async (req, res, next) => {
  if (!canAddStore(req)) {
    return res.status(403).json({ message: 'Only sellers can add stores. Sign in again if your role changed.' });
  }
  try {
    const store = await Store.create({ ...validateStore(req.body), ownerId: req.storeAccount._id });
    res.status(201).json(publicStore(store));
  } catch (error) { next(error); }
});

async function ownedStore(req, res, next) {
  try {
    const store = await Store.findOne({ id: req.params.id }).lean();
    if (!store) return res.status(404).json({ message: 'Store not found.' });
    if (String(store.ownerId) !== String(req.storeAccount._id) && req.storeAccount.role !== 'admin') {
      return res.status(403).json({ message: 'You can only change store entries you added.' });
    }
    req.directoryStore = store;
    next();
  } catch (error) { next(error); }
}

const conflict = (res) => res.status(409).json({ message: 'This store changed while you were editing. Reload stores and try again.' });

router.put('/:id', auth, account, ownedStore, async (req, res, next) => {
  try {
    const data = validateStore(req.body, true);
    const store = await Store.findOneAndUpdate({ _id: req.directoryStore._id, revision: req.body.expectedRevision },
      { $set: data, $inc: { revision: 1 } }, { returnDocument: 'after', runValidators: true });
    if (!store) return conflict(res);
    res.json(publicStore(store));
  } catch (error) { next(error); }
});

router.delete('/:id', auth, account, ownedStore, async (req, res, next) => {
  try {
    const revision = validateRevision(req.body);
    if (Object.keys(req.body).some((key) => key !== 'expectedRevision')) {
      return res.status(400).json({ message: 'Only the current store revision is needed to delete an entry.' });
    }
    const result = await Store.deleteOne({ _id: req.directoryStore._id, revision });
    if (!result.deletedCount) return conflict(res);
    res.json({ id: req.params.id, deleted: true });
  } catch (error) { next(error); }
});

router.use((error, req, res, next) => {
  if (error.name === 'ValidationError') return res.status(400).json({ message: 'Check your store details and try again.' });
  if (error.code === 11000) return res.status(409).json({ message: 'This store entry already exists. Reload stores and try again.' });
  next(error);
});

module.exports = router;
