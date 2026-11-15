const { InputError } = require('./productValidation');

const stringLimits = {
  name: 120, location: 300, city: 100, barangay: 100, description: 1000,
  contactPhone: 40, contactEmail: 254, website: 500, hours: 300
};
const editableFields = [...Object.keys(stringLimits), 'specialties', 'coordinates'];

function validateRevision(body) {
  if (!Number.isSafeInteger(body?.expectedRevision) || body.expectedRevision < 0) {
    throw new InputError('Reload the stores before saving or deleting this entry.', 'expectedRevision');
  }
  return body.expectedRevision;
}

function validateStore(body, updating = false) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new InputError('Enter your store details.');
  const allowed = [...editableFields, ...(updating ? ['expectedRevision'] : [])];
  if (Object.keys(body).some((key) => !allowed.includes(key))) throw new InputError('Unsupported store field.');
  if (updating) validateRevision(body);
  const data = {};
  for (const [field, limit] of Object.entries(stringLimits)) {
    const value = body[field] ?? '';
    if (typeof value !== 'string' || value.length > limit || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) {
      throw new InputError(`Check the store ${field}.`, field);
    }
    data[field] = value.trim();
  }
  for (const field of ['name', 'location', 'city']) {
    if (!data[field]) throw new InputError(`Store ${field === 'location' ? 'address' : field} is required.`, field);
  }
  const specialties = body.specialties ?? [];
  if (!Array.isArray(specialties) || specialties.length > 10
    || specialties.some((item) => typeof item !== 'string' || item.length > 40 || /[\u0000-\u001f\u007f]/.test(item))) {
    throw new InputError('Enter up to 10 specialties, each no longer than 40 characters.', 'specialties');
  }
  data.specialties = [...new Set(specialties.map((item) => item.trim()).filter(Boolean))];
  if (data.contactEmail && !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(data.contactEmail)) {
    throw new InputError('Enter a valid store email address.', 'contactEmail');
  }
  if (data.contactPhone && (!/^\+?[\d ()-]+$/.test(data.contactPhone) || data.contactPhone.replace(/\D/g, '').length < 7)) {
    throw new InputError('Enter a valid store phone number.', 'contactPhone');
  }
  if (data.website) {
    let url;
    try { url = new URL(data.website); } catch { throw new InputError('Enter a complete HTTP or HTTPS website URL.', 'website'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new InputError('Use an HTTP or HTTPS website URL without login details.', 'website');
    }
    data.website = url.href;
    if (data.website.length > stringLimits.website) throw new InputError('The store website URL is too long.', 'website');
  }
  data.coordinates = body.coordinates ?? null;
  if (data.coordinates !== null && (!Array.isArray(data.coordinates) || data.coordinates.length !== 2
    || !data.coordinates.every((value) => typeof value === 'number' && Number.isFinite(value))
    || Math.abs(data.coordinates[0]) > 90 || Math.abs(data.coordinates[1]) > 180)) {
    throw new InputError('Enter both latitude (-90 to 90) and longitude (-180 to 180), or leave both blank.', 'coordinates');
  }
  return data;
}

function publicStore(store) {
  return {
    id: store.id, ownerId: String(store.ownerId),
    ...Object.fromEntries(editableFields.map((field) => [field, store[field]])),
    revision: store.revision
  };
}

module.exports = { validateStore, validateRevision, publicStore };
