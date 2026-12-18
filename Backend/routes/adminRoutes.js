const router = require('express').Router();
const auth = require('../middleware/auth');
const catalogOwner = require('../middleware/catalogOwner');
const Product = require('../models/Product');
const User = require('../models/User');
const { catalogScope } = require('../controllers/productController');
const storeRewards = require('../utils/storeRewards');
const reconciliation = require('../utils/reconciliation');

const verifiedAdmin = [auth, catalogOwner, (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (req.catalogOwner.role !== 'admin' || !req.catalogOwner.isVerified) {
    return res.status(403).json({ message: 'A verified administrator is required.' });
  }
  next();
}];

router.get('/database', verifiedAdmin, async (req, res) => {
  const page = req.query.page ?? '1';
  if (typeof page !== 'string' || !/^[1-9]\d{0,6}$/.test(page)) {
    return res.status(400).json({ message: 'Invalid page number.' });
  }
  res.json(await reconciliation.health(Number(page)));
});

router.post('/reconciliation/:id/retry', verifiedAdmin, async (req, res) => {
  const resolved = await reconciliation.retry(req.params.id, String(req.catalogOwner._id));
  res.status(resolved ? 200 : 409).json({ resolved, message: resolved ? 'Resolved.' : 'Refresh checks and review the underlying issue.' });
});

router.post('/reconciliation/:id/resolve', verifiedAdmin, async (req, res, next) => {
  const note = typeof req.body?.note === 'string' ? req.body.note.trim() : '';
  if (note.length < 10 || note.length > 500) {
    return res.status(400).json({ message: 'Provide a review note of 10 to 500 characters.' });
  }
  try {
    const resolved = await reconciliation.review(req.params.id, String(req.catalogOwner._id), note);
    res.status(resolved ? 200 : 409).json({ resolved, message: resolved ? 'Review saved.' : 'No open inventory review found.' });
  } catch (error) {
    if (error.status === 409) return res.status(409).json({ message: error.message });
    next(error);
  }
});

router.get('/stock', auth, catalogOwner, async (req, res, next) => {
  try {
    const owner = req.catalogOwner;
    const includeRewards = req.query.rewards === '1' && owner.role === 'seller' && owner.isVerified;
    const [products, rewardVersions] = await Promise.all([
      Product.find(catalogScope(owner)).select('_id id name grade skill price stock status storeId updatedAt __v').lean(),
      includeRewards ? storeRewards.versions(String(owner._id)) : undefined
    ]);
    res.set('Cache-Control', 'no-store').json({ products, rewardVersions, checkedAt: new Date().toISOString() });
  } catch (error) { next(error); }
});

router.get('/dashboard', auth, catalogOwner, async (req, res, next) => {
  try {
    const user = req.catalogOwner;
    const [products, owners, totalUsers] = await Promise.all([
      Product.find(catalogScope(user)).sort({ createdAt: -1, _id: -1 }).lean(),
      user.role === 'admin' ? User.find({ role: 'seller', isVerified: true }).select('username storeName').lean() : [user],
      user.role === 'admin' ? User.countDocuments({}) : Promise.resolve(null)
    ]);
    res.set('Cache-Control', 'no-store').json({
      user: { id: String(user._id), username: user.username, role: user.role, storeName: user.storeName, storeLocation: user.storeLocation },
      stores: owners.map((owner) => ({ id: String(owner._id), name: owner.storeName || `${owner.username}'s catalog` })),
      products,
      stats: {
        totalUsers,
        totalProducts: products.length,
        totalStock: products.reduce((sum, p) => sum + p.stock, 0),
        lowStock: products.filter((p) => p.stock <= 5).length,
        inventoryValue: products.reduce((sum, p) => sum + p.price * p.stock, 0)
      }
    });
  } catch (error) { next(error); }
});

module.exports = router;
