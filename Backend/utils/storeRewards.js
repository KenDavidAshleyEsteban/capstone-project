const { randomUUID } = require('node:crypto');
const StoreReward = require('../models/StoreReward');
const RewardRedemption = require('../models/RewardRedemption');
const Product = require('../models/Product');
const User = require('../models/User');
const templates = require('./rewardCatalog');
const deductStock = require('./deductStock');
const { MAX_STOCK } = require('./productValidation');

const fail = (status, message) => Object.assign(new Error(message), { status });
const templateFor = id => templates.find(item => item.id === id);
// Zero belongs to a starter template that has never been saved. Mongoose
// starts persisted versions at zero, so expose them to editors starting at one.
const editorVersion = row => row ? row.version + 1 : 0;
const productFields = 'id name stock status storeId';
const unavailable = () => fail(404, 'This reward is unavailable at the selected store.');
const stale = () => fail(409, 'This reward or its stock changed. Refresh rewards before editing again.');

async function versions(storeId) {
  const rows = await StoreReward.find({ storeId, archived: false }).select('id version -_id').lean();
  return rows.map(row => ({ id: row.id, version: editorVersion(row) }));
}

// Copy only the seller's opt-ins. Re-running after an interrupted upgrade never
// overwrites a changed price, stock count or paused offer.
async function importEnabledTemplates() {
  const owners = User.find({ role: 'seller', 'rewardIds.0': { $exists: true } }).select('rewardIds').lean().cursor();
  for await (const owner of owners) {
    const storeId = String(owner._id);
    for (const item of templates.filter(t => owner.rewardIds.includes(t.id))) {
      await StoreReward.updateOne({ storeId, id: item.id }, {
        $setOnInsert: { ...item, storeId, enabled: true, version: 0 }
      }, { upsert: true });
    }
    await User.updateOne({ _id: owner._id, rewardIds: owner.rewardIds }, { $unset: { rewardIds: 1 } });
  }
}

// Support clients that only toggle the original starter rewards. Never replace
// customized terms, inventory, or any custom rewards with template defaults.
async function setTemplates(storeId, ids, session) {
  if (!Array.isArray(ids) || ids.length > templates.length ||
      new Set(ids).size !== ids.length || ids.some(id => !templateFor(id))) {
    throw fail(400, 'Choose each available reward at most once.');
  }
  for (const item of templates) {
    const enabled = ids.includes(item.id);
    const old = await StoreReward.findOne({ storeId, id: item.id }).session(session);
    if (old && old.enabled !== enabled) {
      if (old.revision) throw stale();
      old.enabled = enabled;
      await old.save({ session });
    } else if (!old && enabled) {
      await StoreReward.create([{ ...item, storeId, enabled }], { session });
    }
  }
}

function stockOf(reward, products) {
  if (!reward.productId) return reward.stock;
  const item = products.get(String(reward.productId));
  if (!item || item.storeId !== reward.storeId || !['Available', 'Low Stock'].includes(item.status)) return 0;
  return item.stock;
}

async function settings(storeId) {
  const [saved, products, totals] = await Promise.all([
    StoreReward.find({ storeId, archived: false }).sort({ createdAt: -1 }).lean(),
    Product.find({ storeId }).select(productFields).sort({ name: 1 }).lean(),
    RewardRedemption.aggregate([
      { $match: { storeId, status: { $ne: 'Expired' } } }, { $group: { _id: '$rewardId', count: { $sum: 1 } } }
    ])
  ]);
  const redeemed = new Map(totals.map(row => [row._id, row.count]));
  const byId = new Map(products.map(p => [String(p._id), p]));
  const byReward = new Map(saved.map(r => [r.id, r]));
  const rows = [
    ...saved.filter(r => !templateFor(r.id)),
    ...templates.map(t => byReward.get(t.id) || { ...t, enabled: false, revision: 0, stock: null })
  ];
  return {
    rewards: rows.map(r => ({
      id: r.id, title: r.title, description: r.description, cost: r.cost, enabled: r.enabled,
      version: editorVersion(byReward.get(r.id)), revision: r.revision, template: Boolean(templateFor(r.id)),
      stock: stockOf(r, byId), productId: r.productId || null, redeemed: redeemed.get(r.id) || 0
    })),
    products: products.map(p => ({ id: p._id, sku: p.id, name: p.name, stock: p.stock, status: p.status }))
  };
}

async function catalog() {
  const active = await StoreReward.find({ enabled: true, archived: false }).sort({ cost: 1, id: 1 }).lean();
  const storeIds = [...new Set(active.map(r => r.storeId))];
  const productIds = active.filter(r => r.productId).map(r => r.productId);
  const [owners, products] = await Promise.all([
    User.find({ _id: { $in: storeIds }, role: 'seller', isVerified: true }).select('storeName username').lean(),
    productIds.length ? Product.find({ _id: { $in: productIds } }).select(productFields).lean() : []
  ]);
  const names = new Map(owners.map(o => [String(o._id), o.storeName || `${o.username}'s store`]));
  const byId = new Map(products.map(p => [String(p._id), p]));
  return active.filter(r => names.has(r.storeId)).map(r => ({
    storeId: r.storeId, store: names.get(r.storeId), id: r.id, title: r.title, description: r.description,
    cost: r.cost, revision: r.revision, stock: stockOf(r, byId)
  }));
}

function validate(input) {
  const { title, description, cost, enabled, stock, productId } = input;
  if (typeof title !== 'string' || !title.trim() || title.trim().length > 100) throw fail(400, 'Enter a reward title up to 100 characters.');
  if (typeof description !== 'string' || !description.trim() || description.trim().length > 500) throw fail(400, 'Enter a description up to 500 characters.');
  if (!Number.isSafeInteger(cost) || cost < 1 || cost > 1000000) throw fail(400, 'Enter a whole point cost from 1 to 1,000,000.');
  if (typeof enabled !== 'boolean') throw fail(400, 'Choose whether the reward is enabled.');
  if (stock !== null && (!Number.isSafeInteger(stock) || stock < 0 || stock > MAX_STOCK)) throw fail(400, 'Enter whole stock from 0 to 1,000,000 or choose unlimited.');
  if (productId !== null && (typeof productId !== 'string' || !/^[a-f0-9]{24}$/.test(productId) || stock !== null)) {
    throw fail(400, 'Linked rewards use the selected product’s stock.');
  }
  return { title: title.trim(), description: description.trim(), cost, enabled, stock, productId };
}

async function save(storeId, id, input, archive, session) {
  let old;
  if (id) {
    if (!Number.isSafeInteger(input.version) || input.version < 0) throw fail(400, 'A valid reward version is required.');
    old = await StoreReward.findOne({ storeId, id, archived: false }).session(session);
    if (!old && !templateFor(id)) throw unavailable();
    if (editorVersion(old) !== input.version) throw stale();
  }
  if (archive) {
    if (templateFor(id)) throw fail(400, 'Pause a starter reward instead of archiving it.');
    old.archived = true;
    old.enabled = false;
  } else {
    const base = old ? { ...old.toObject(), productId: old.productId ? String(old.productId) : null } : templateFor(id);
    const data = validate({ stock: null, productId: null, enabled: false, ...base, ...input });
    if (data.productId && (data.enabled || data.productId !== base?.productId) &&
        !await Product.exists({ _id: data.productId, storeId }).session(session)) {
      throw fail(404, 'Choose a product from your own store.');
    }
    if (!old) {
      await StoreReward.create([{ ...data, id: id || `reward-${randomUUID()}`, storeId, revision: 1 }], { session });
      return;
    }
    if (old.stock !== null && old.stock !== data.stock) {
      const held = await RewardRedemption.countDocuments({
        storeId, rewardId: id, status: 'Ready for pickup', inventorySource: 'reward'
      }).session(session);
      if (held && data.stock === null) throw fail(409, 'Keep limited stock until outstanding pickups are collected or refunded.');
      if (data.stock > MAX_STOCK - held) throw fail(409, `Enter at most ${MAX_STOCK - held} available units to leave room for outstanding pickups.`);
    }
    old.set(data);
  }
  old.revision++;
  await old.save({ session });
}

// Used only inside the same transaction as the wallet debit and pickup record.
async function takeOne(storeId, id, revision, session) {
  const reward = await StoreReward.findOne({ storeId, id, enabled: true, archived: false }).session(session).lean();
  if (!reward) throw unavailable();
  if (reward.revision !== revision) throw fail(409, 'The store changed this reward. Refresh to review the new terms.');
  const soldOut = () => fail(409, 'This reward is sold out. No points were spent.');
  if (reward.productId) {
    const item = await Product.findOne({ _id: reward.productId, storeId }).select(productFields).session(session);
    if (!item || !['Available', 'Low Stock'].includes(item.status) ||
        !await deductStock(item, 1, session, { forPickup: true })) throw soldOut();
  }
  const filter = { _id: reward._id, storeId, enabled: true, archived: false, version: reward.version };
  const changes = { version: 1 };
  if (reward.stock !== null) {
    filter.stock = { $gt: 0 };
    changes.stock = -1;
  }
  const result = await StoreReward.updateOne(filter, { $inc: changes }, { session });
  if (!result.matchedCount) throw soldOut();
  return reward;
}

module.exports = { importEnabledTemplates, setTemplates, settings, versions, catalog, save, takeOne };
