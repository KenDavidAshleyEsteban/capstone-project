const Product = require('../models/Product');
const Reservation = require('../models/Reservation');
const User = require('../models/User');
const mongoose = require('mongoose');
const { validateProduct, InputError } = require('../utils/productValidation');

const catalogScope = (user) => user.role === 'admin' ? {} : { storeId: String(user._id) };

async function getProducts(req, res, next) {
  try {
    res.json(await Product.find({}).sort({ createdAt: -1, _id: -1 }));
  } catch (error) { next(error); }
}

async function validateStore(storeId, user, existing) {
  if (user.role !== 'admin') {
    if (storeId !== String(user._id)) throw new InputError('Products must belong to your store.', 'storeId');
    return;
  }
  // Preserve legacy store slugs on existing products. New assignments use account IDs.
  if (existing && storeId === existing.storeId) return;
  const owner = mongoose.isObjectIdOrHexString(storeId)
    ? await User.findOne({ _id: storeId, role: { $in: ['seller', 'admin'] } }) : null;
  if (!owner) throw new InputError('Choose an existing store owner.', 'storeId');
}

async function addProduct(req, res, next) {
  try {
    const user = req.catalogOwner;
    const body = { ...req.body };
    if (user.role === 'seller') {
      if (body.storeId && body.storeId !== String(user._id)) throw new InputError('Products must belong to your store.', 'storeId');
      body.storeId = String(user._id);
    } else body.storeId ??= String(user._id);
    const data = validateProduct(body);
    await validateStore(data.storeId, user);
    const product = await Product.create(data);
    res.status(201).json(product);
  } catch (error) { next(error); }
}

async function updateProduct(req, res, next) {
  try {
    const id = req.params.id;
    const identity = mongoose.isObjectIdOrHexString(id) ? { $or: [{ _id: id }, { id }] } : { id };
    const product = await Product.findOne({ ...identity, ...catalogScope(req.catalogOwner) });
    if (!product) return res.status(404).json({ message: 'Product not found in your catalog.' });
    const { expectedVersion, ...body } = req.body || {};
    if (expectedVersion !== undefined) {
      if (!Number.isInteger(expectedVersion) || expectedVersion < 0) return res.status(400).json({ message: 'Invalid product version. Refresh your catalog.' });
      if (expectedVersion !== product.__v) return res.status(409).json({ message: 'This product changed while you were editing. Refresh its stock before saving again.', field: 'stock' });
    }
    const data = validateProduct(body, product);
    await validateStore(data.storeId, req.catalogOwner, product);
    if (data.storeId !== product.storeId) {
      // A reservation deducts stock and increments this product's version in
      // one transaction. Optimistic save rejects a hold made after this check.
      const pending = await Reservation.exists({ productObjectId: product._id, status: 'Reserved' });
      if (pending) {
        return res.status(409).json({
          field: 'storeId',
          message: 'Complete or cancel all pending reservations for this product before changing its store owner.'
        });
      }
    }
    // Older products can lack a version. Guard their first edit as well.
    if (product.__v == null) product.$where = { __v: { $exists: false } };
    Object.assign(product, data);
    res.json(await product.save());
  } catch (error) { next(error); }
}

module.exports = { getProducts, addProduct, updateProduct, catalogScope };
