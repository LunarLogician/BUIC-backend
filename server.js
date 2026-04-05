const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const admin = require('firebase-admin');

const app = express();

// ─── Middleware: Support both JSON and raw body for webhooks ───
app.use(express.json());
app.use((req, res, next) => {
  if (req.path === '/webhooks/lemonsqueezy') {
    // For webhook verification, we need raw body
    express.raw({ type: 'application/json' })(req, res, next);
  } else {
    next();
  }
});

// Import webhook routes
const webhookRoutes = require('./routes/webhook');

const PORT = process.env.PORT || 3000;

// ── Firebase Admin ─────────────────────────────────────────────────────────
// Set GOOGLE_APPLICATION_CREDENTIALS env var to your service-account JSON path,
// or place serviceAccountKey.json next to server.js.
if (!admin.apps.length) {
  const serviceAccountPath = path.join(__dirname, 'serviceAccountKey.json');
  if (fs.existsSync(serviceAccountPath)) {
    admin.initializeApp({
      credential: admin.credential.cert(require(serviceAccountPath)),
    });
  } else {
    // On Vercel / cloud: use GOOGLE_APPLICATION_CREDENTIALS or ADC
    admin.initializeApp({ credential: admin.credential.applicationDefault() });
  }
}
const db = admin.firestore();

// ── Data file paths (local claim cache) ───────────────────────────────────
const DATA_DIR = path.join(__dirname, 'data');
const CLAIMS_FILE = path.join(DATA_DIR, 'claims.json');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

function readJSON(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeJSON(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

// ── Write premium_paid = true to Firestore for an enrollment ──────────────
async function markEnrollmentPaidInFirestore(enrollment) {
  await db.collection('students').doc(enrollment).set(
    { premium_paid: true, premiumSince: admin.firestore.FieldValue.serverTimestamp() },
    { merge: true }
  );
}

// ── Receipt upload ─────────────────────────────────────────────────────────
const upload = multer({ dest: path.join(__dirname, 'uploads') });

app.post('/api/receipt-email', upload.single('receipt'), (req, res) => {
  const orderId = req.body.orderId || '';
  const file = req.file;
  if (!file) return res.status(400).json({ error: 'No receipt file provided' });
  console.log(`Receipt uploaded: ${file.originalname}, orderId: ${orderId}`);
  res.json({ success: true, message: 'Receipt received' });
});

// ── Payment claim ──────────────────────────────────────────────────────────
// App submits: { enrollment, deviceId, phone, transactionId }
// Claims are now keyed by enrollment so any device with same enrollment
// can be approved together.
app.post('/api/payment-claim', (req, res) => {
  const { enrollment, deviceId, phone, transactionId } = req.body;
  if (!enrollment || !phone || !transactionId) {
    return res.status(400).json({ error: 'enrollment, phone, and transactionId are required' });
  }

  const claims = readJSON(CLAIMS_FILE);
  const existing = claims.find(c => c.enrollment === enrollment);
  if (existing) {
    existing.phone = phone;
    existing.transactionId = transactionId;
    existing.deviceId = deviceId || existing.deviceId;
    existing.updatedAt = new Date().toISOString();
  } else {
    claims.push({
      enrollment,
      deviceId: deviceId || '',
      phone,
      transactionId,
      approved: false,
      createdAt: new Date().toISOString(),
    });
  }

  writeJSON(CLAIMS_FILE, claims);
  console.log(`Payment claim: enrollment=${enrollment}, phone=${phone}, txn=${transactionId}`);
  res.json({ success: true, message: 'Payment claim submitted. Awaiting approval.' });
});

// ── Approve payment ────────────────────────────────────────────────────────
// POST /api/approve-payment { enrollment: "01-131232-025" }
// or by phone: { phone: "03xxxxxxxxx" }
// Writes premium_paid=true to Firestore so ALL devices with this enrollment
// are instantly unlocked on next verification.
//
// MANUAL ACTIVATION (no claim needed):
//   curl -X POST https://<your-server>/api/set-paid \
//        -H "Content-Type: application/json" \
//        -d '{"enrollment":"01-131232-025","secret":"ADMIN_SECRET"}'

app.post('/api/approve-payment', async (req, res) => {
  const { enrollment, phone } = req.body;
  if (!enrollment && !phone) {
    return res.status(400).json({ error: 'Provide enrollment or phone to approve' });
  }

  const claims = readJSON(CLAIMS_FILE);
  const claim = claims.find(c =>
    (enrollment && c.enrollment === enrollment) ||
    (phone && c.phone === phone)
  );

  if (!claim) {
    return res.status(404).json({ error: 'No payment claim found for this enrollment/phone' });
  }

  claim.approved = true;
  claim.approvedAt = new Date().toISOString();
  writeJSON(CLAIMS_FILE, claims);

  // Write to Firestore — this is the source of truth the app checks
  try {
    await markEnrollmentPaidInFirestore(claim.enrollment);
    console.log(`Payment approved & Firestore updated: enrollment=${claim.enrollment}`);
    res.json({ success: true, message: `Premium unlocked for enrollment ${claim.enrollment}` });
  } catch (err) {
    console.error('Firestore write failed:', err);
    res.status(500).json({ error: 'Approved locally but Firestore write failed', detail: err.message });
  }
});

// ── Keenu webhook ──────────────────────────────────────────────────────────
// Keenu POSTs here on successful payment.
// Set the merchant reference to the student's enrollment number during checkout.
app.post('/api/keenu-webhook', async (req, res) => {
  const payload = req.body;
  console.log('Keenu webhook received:', JSON.stringify(payload));

  // TODO: Verify webhook signature from Keenu before trusting payload
  // const sig = req.headers['x-keenu-signature'];
  // if (!verifyKeenuSignature(sig, payload)) return res.status(401).end();

  // The merchant_reference / order_id should be set to the enrollment number
  const enrollment = payload.merchant_reference || payload.reference || payload.order_id;
  const transactionId = payload.transaction_id || payload.txn_id || '';

  if (!enrollment) {
    console.error('Keenu webhook: no enrollment reference found in payload');
    return res.status(400).json({ error: 'Missing reference (enrollment)' });
  }

  try {
    await markEnrollmentPaidInFirestore(enrollment);
    console.log(`Keenu webhook: premium_paid set for enrollment=${enrollment}`);
    res.json({ success: true });
  } catch (err) {
    console.error('Firestore write failed:', err);
    res.status(500).json({ error: 'Firestore write failed' });
  }
});

// ── Simple manual activation: set paid_status = true ───────────────────────
// POST /api/set-paid { enrollment: "01-131232-025" }
// No prior claim needed — use this for manual admin activation or testing.
app.post('/api/set-paid', async (req, res) => {
  const { enrollment } = req.body;
  if (!enrollment) {
    return res.status(400).json({ error: 'enrollment is required' });
  }
  try {
    await markEnrollmentPaidInFirestore(enrollment);
    console.log(`paid_status set to true for enrollment=${enrollment}`);
    res.json({ success: true, message: `LMS access activated for ${enrollment}` });
  } catch (err) {
    console.error('Firestore write failed:', err);
    res.status(500).json({ error: 'Firestore write failed', detail: err.message });
  }
});

// ── Simple manual deactivation: set paid_status = false ────────────────────
// POST /api/revoke-paid { enrollment: "01-131232-025" }
app.post('/api/revoke-paid', async (req, res) => {
  const { enrollment } = req.body;
  if (!enrollment) {
    return res.status(400).json({ error: 'enrollment is required' });
  }
  try {
    await db.collection('students').doc(enrollment).set(
      { premium_paid: false },
      { merge: true }
    );
    console.log(`paid_status set to false for enrollment=${enrollment}`);
    res.json({ success: true, message: `LMS access revoked for ${enrollment}` });
  } catch (err) {
    console.error('Firestore write failed:', err);
    res.status(500).json({ error: 'Firestore write failed', detail: err.message });
  }
});


app.get('/api/admin/claims', (req, res) => {
  res.json(readJSON(CLAIMS_FILE));
});

// ── Admin: list paid enrollments from Firestore ────────────────────────────
app.get('/api/admin/payments', async (req, res) => {
  try {
    const snap = await db.collection('students').where('premium_paid', '==', true).get();
    const results = snap.docs.map(d => ({ enrollment: d.id, ...d.data() }));
    res.json(results);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── APK Download Endpoint ────────────────────────────────────────────────
// Serve APK files from the apks/ directory
app.get('/apks/:filename', (req, res) => {
  const filename = req.params.filename;
  
  // Security: prevent path traversal
  if (filename.includes('..') || filename.includes('/')) {
    return res.status(400).json({ error: 'Invalid filename' });
  }
  
  const filepath = path.join(__dirname, 'apks', filename);
  
  if (!fs.existsSync(filepath)) {
    return res.status(404).json({ error: 'APK not found' });
  }
  
  res.download(filepath, filename, (err) => {
    if (err) console.error('Download error:', err);
  });
});

// ─── Mount webhook routes ─────────────────────────────────────────────────
app.use('/', webhookRoutes);

// ─── Health check ────────────────────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

app.listen(PORT, () => {
  console.log(`BUIC backend running on port ${PORT}`);
  console.log(`Webhook endpoint: POST /webhooks/lemonsqueezy`);
  console.log(`Download endpoint: GET /apks/:filename`);
});
