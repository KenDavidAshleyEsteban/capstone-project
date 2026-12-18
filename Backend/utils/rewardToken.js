const { createHmac, timingSafeEqual } = require('node:crypto');

const lifetimeMs = 5 * 60 * 1000;
const fail = (status, message) => Object.assign(new Error(message), { status });

// Keep pickup tokens separate from receipt claims. The permanent fallback code
// is never encoded, so a saved QR cannot be converted into a manual pickup.
function signature(payload) {
  const secret = process.env.RECEIPT_QR_SECRET || process.env.JWT_SECRET;
  if (!secret) throw fail(503, 'Reward verification is not configured.');
  return createHmac('sha256', secret).update('gunpla-reward-pickup:').update(payload).digest('base64url');
}

function rewardToken(id, expiresAt) {
  const payload = `ghr1.${id}.${expiresAt}`;
  return `${payload}.${signature(payload)}`;
}

function readRewardToken(token, now) {
  const match = typeof token === 'string' && /^(ghr1\.([\w-]{1,80})\.(\d{13}))\.([\w-]{43})$/.exec(token);
  if (!match || !timingSafeEqual(Buffer.from(match[4]), Buffer.from(signature(match[1])))) {
    throw fail(400, 'Scan a valid Gunpla Hub reward QR code.');
  }
  const expiresAt = new Date(Number(match[3]));
  if (expiresAt <= now) throw fail(410, 'This QR has expired. Ask the buyer to refresh it only if the pickup deadline has not passed.');
  return { id: match[2], expiresAt };
}

module.exports = { lifetimeMs, rewardToken, readRewardToken };
