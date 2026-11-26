const express = require('express');
const multer = require('multer');
const { requireAuth } = require('../middleware/auth');
const { cloudinary, uploadOptions } = require('../utils/cloudinary');

const router = express.Router();
router.use(requireAuth);

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });

// POST /api/upload  (multipart/form-data, field name "photo")
// Returns { url, type } — type is 'image' or 'pdf'. Images are shrunk to at
// most 1280px / recompressed before they are stored (see utils/cloudinary.js),
// so storage stays small even if a client sends a full-size phone photo.
router.post('/', upload.single('photo'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  const isPdf = req.file.mimetype === 'application/pdf';
  try {
    const uploadResult = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(uploadOptions(isPdf), (err, result) => (err ? reject(err) : resolve(result)));
      stream.end(req.file.buffer);
    });
    res.status(201).json({ url: uploadResult.secure_url, type: isPdf ? 'pdf' : 'image' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Upload failed' });
  }
});

module.exports = router;
