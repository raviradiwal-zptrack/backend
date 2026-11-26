const { v2: cloudinary } = require('cloudinary');

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

// Images are stored at most 1280px on the longest side and recompressed, so
// a 4 MB phone photo is kept as roughly 100-250 KB. PDFs are stored as-is.
function uploadOptions(isPdf) {
  return {
    folder: process.env.CLOUDINARY_FOLDER || 'zivanta-tracker',   // the test (UAT) copy sets its own folder so test photos never mix with real ones
    resource_type: 'auto',
    ...(isPdf ? {} : { transformation: [{ width: 1280, height: 1280, crop: 'limit', quality: 'auto:good' }] })
  };
}

// https://res.cloudinary.com/<cloud>/image/upload/v123/zivanta-tracker/abc.jpg
//   -> { resourceType: 'image', publicId: 'zivanta-tracker/abc' }
function publicIdFromUrl(url) {
  if (typeof url !== 'string') return null;
  const m = url.match(/^https?:\/\/res\.cloudinary\.com\/[^/]+\/(image|raw|video)\/upload\/([^?#]+)$/);
  if (!m) return null;
  let parts = m[2].split('/');
  const v = parts.findIndex(p => /^v\d+$/.test(p));
  if (v !== -1) parts = parts.slice(v + 1); // everything after the version is the public id
  else while (parts.length > 1 && /^[a-z]{1,4}_[^/]*$/i.test(parts[0])) parts.shift(); // skip e.g. c_limit,w_240
  let id = decodeURIComponent(parts.join('/'));
  if (m[1] !== 'raw') id = id.replace(/\.[A-Za-z0-9]{2,5}$/, '');
  return { resourceType: m[1], publicId: id };
}

// Best effort: used when a record or entry is deleted so its photos do not
// sit in storage forever. A failure here must never block the deletion.
async function destroyByUrls(urls) {
  try {
    const groups = {};
    for (const u of urls || []) {
      const p = publicIdFromUrl(u);
      if (p) (groups[p.resourceType] = groups[p.resourceType] || []).push(p.publicId);
    }
    for (const [resourceType, ids] of Object.entries(groups)) {
      for (let i = 0; i < ids.length; i += 100) {
        await cloudinary.api.delete_resources(ids.slice(i, i + 100), { resource_type: resourceType });
      }
    }
  } catch (err) {
    console.error('Cloudinary cleanup failed (ignored):', err.message || err);
  }
}

module.exports = { cloudinary, uploadOptions, publicIdFromUrl, destroyByUrls };
