import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { db, publicItem } from './db.js';
import { scoreItems, matchStatus, generateQuestions } from './matcher.js';

if (!db.prepare('SELECT id FROM users WHERE email=?').get('admin@findit.ai')) {
  db.prepare('INSERT INTO users (name,email,password_hash,role) VALUES (?,?,?,?)').run(
    'Demo Administrator', 'admin@findit.ai', bcrypt.hashSync('Admin123!', 12), 'admin'
  );
}

const app = express();
const port = Number(process.env.PORT || 4000);
const secret = process.env.JWT_SECRET || 'development-only-change-this-secret';
const backendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uploadDir = path.join(backendDir, 'uploads');
const frontendDir = path.resolve(backendDir, '..', 'frontend', 'dist');
fs.mkdirSync(uploadDir, { recursive: true });

app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cors({ origin: process.env.FRONTEND_URL || 'http://localhost:5173' }));
app.use(express.json({ limit: '2mb' }));
app.use('/uploads', express.static(uploadDir));
app.use('/api', rateLimit({ windowMs: 15 * 60 * 1000, limit: 300, standardHeaders: 'draft-8' }));

const storage = multer.diskStorage({
  destination: uploadDir,
  filename: (req, file, cb) => cb(null, `${Date.now()}-${Math.random().toString(36).slice(2)}${path.extname(file.originalname)}`)
});
const upload = multer({ storage, limits: { fileSize: 5 * 1024 * 1024 }, fileFilter: (req, file, cb) => cb(null, /^image\/(jpeg|png|webp)$/.test(file.mimetype)) });

function sign(user) { return jwt.sign({ id: user.id, role: user.role, name: user.name }, secret, { expiresIn: '7d' }); }
function auth(req, res, next) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) return res.status(401).json({ error: 'Authentication required' });
  try { req.user = jwt.verify(token, secret); next(); } catch { res.status(401).json({ error: 'Invalid or expired session' }); }
}
function admin(req, res, next) { if (req.user.role !== 'admin') return res.status(403).json({ error: 'Administrator access required' }); next(); }
function notify(userId, title, message) { db.prepare('INSERT INTO notifications (user_id,title,message) VALUES (?,?,?)').run(userId, title, message); }

app.get('/api/health', (req, res) => res.json({ ok: true, aiMode: process.env.GEMINI_API_KEY ? 'gemini-configured' : 'deterministic-demo' }));

const registerSchema = z.object({ name: z.string().min(2), email: z.string().email(), password: z.string().min(8), role: z.enum(['user','finder']).optional() });
app.post('/api/auth/register', (req, res) => {
  const parsed = registerSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0].message });
  if (db.prepare('SELECT id FROM users WHERE email=?').get(parsed.data.email.toLowerCase())) return res.status(409).json({ error: 'An account with this email already exists' });
  const password_hash = bcrypt.hashSync(parsed.data.password, 12);
  const result = db.prepare('INSERT INTO users (name,email,password_hash,role) VALUES (?,?,?,?)').run(parsed.data.name, parsed.data.email.toLowerCase(), password_hash, parsed.data.role || 'user');
  const user = db.prepare('SELECT id,name,email,role FROM users WHERE id=?').get(result.lastInsertRowid);
  res.status(201).json({ token: sign(user), user });
});

app.post('/api/auth/login', (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE email=?').get(String(req.body.email || '').toLowerCase());
  if (!user || !bcrypt.compareSync(String(req.body.password || ''), user.password_hash)) return res.status(401).json({ error: 'Invalid email or password' });
  const safe = { id: user.id, name: user.name, email: user.email, role: user.role };
  res.json({ token: sign(safe), user: safe });
});
app.get('/api/auth/me', auth, (req, res) => res.json({ user: db.prepare('SELECT id,name,email,role,phone,created_at FROM users WHERE id=?').get(req.user.id) }));

function runMatching(lostItem) {
  const foundItems = db.prepare("SELECT * FROM items WHERE type='found'").all();
  const existingMatch = db.prepare('DELETE FROM matches WHERE lost_item_id=?'); existingMatch.run(lostItem.id);
  for (const found of foundItems) {
    const result = scoreItems(lostItem, found);
    if (result.score >= 65) {
      const matchResult = db.prepare('INSERT INTO matches (lost_item_id,found_item_id,score,status,breakdown) VALUES (?,?,?,?,?)')
        .run(lostItem.id, found.id, result.score, matchStatus(result.score), JSON.stringify(result.breakdown));
      notify(lostItem.user_id, 'Possible item match found', `A ${found.category.toLowerCase()} may match your report. Match confidence: ${result.score}%.`);
    }
  }
}
function runReverseMatching(foundItem) {
  const lostItems = db.prepare("SELECT * FROM items WHERE type='lost'").all();
  db.prepare('DELETE FROM matches WHERE found_item_id=?').run(foundItem.id);
  for (const lost of lostItems) {
    const result = scoreItems(lost, foundItem);
    if (result.score >= 65) {
      db.prepare('INSERT INTO matches (lost_item_id,found_item_id,score,status,breakdown) VALUES (?,?,?,?,?)')
        .run(lost.id, foundItem.id, result.score, matchStatus(result.score), JSON.stringify(result.breakdown));
      notify(lost.user_id, 'Possible item match found', `A ${foundItem.category.toLowerCase()} may match your report. Match confidence: ${result.score}%.`);
    }
  }
}

const itemSchema = z.object({
  name: z.string().min(2), category: z.string().min(2), description: z.string().min(10),
  event_date: z.string().min(8), event_time: z.string().optional().or(z.literal('')),
  location: z.string().min(2), characteristics: z.string().optional(),
  verification: z.string().optional(), contact: z.string().optional()
});
app.post('/api/items/:type', auth, upload.single('image'), (req, res) => {
  const type = req.params.type;
  if (!['lost','found'].includes(type)) return res.status(400).json({ error: 'Invalid report type' });
  const parsed = itemSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0].message });
  const itemId = `${type.toUpperCase().slice(0,1)}-${Date.now().toString().slice(-8)}${Math.floor(Math.random()*90+10)}`;
  const image_path = req.file ? `/uploads/${req.file.filename}` : null;
  const private_answers = JSON.stringify({ verification: parsed.data.verification || '' });
  const result = db.prepare(`INSERT INTO items (item_id,type,name,category,description,image_path,event_date,event_time,location,characteristics,private_answers,contact,user_id,status)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(itemId,type,parsed.data.name,parsed.data.category,parsed.data.description,image_path,parsed.data.event_date,parsed.data.event_time || null,parsed.data.location,parsed.data.characteristics || '',private_answers,parsed.data.contact || null,req.user.id,'Open');
  const item = db.prepare('SELECT * FROM items WHERE id=?').get(result.lastInsertRowid);
  type === 'lost' ? runMatching(item) : runReverseMatching(item);
  res.status(201).json({ item: publicItem(item), matches: db.prepare('SELECT * FROM matches WHERE ' + (type === 'lost' ? 'lost_item_id=?' : 'found_item_id=?')).all(item.id) });
});

app.get('/api/items', (req, res) => {
  let sql = 'SELECT * FROM items'; const params = [];
  if (req.query.type) { sql += ' WHERE type=?'; params.push(req.query.type); }
  sql += ' ORDER BY created_at DESC LIMIT 50';
  res.json({ items: db.prepare(sql).all(...params).map(publicItem) });
});
app.get('/api/items/:id', (req, res) => {
  const item = db.prepare('SELECT * FROM items WHERE item_id=? OR id=?').get(req.params.id, req.params.id);
  if (!item) return res.status(404).json({ error: 'Item not found' });
  res.json({ item: publicItem(item) });
});

app.get('/api/dashboard', auth, (req, res) => {
  const lost = db.prepare("SELECT COUNT(*) count FROM items WHERE type='lost' AND user_id=?").get(req.user.id).count;
  const found = db.prepare("SELECT COUNT(*) count FROM items WHERE type='found' AND user_id=?").get(req.user.id).count;
  const matches = db.prepare(`SELECT m.*, l.item_id lost_item_id_text, l.name lost_name, f.item_id found_item_id_text, f.name found_name
    FROM matches m JOIN items l ON l.id=m.lost_item_id JOIN items f ON f.id=m.found_item_id
    WHERE l.user_id=? OR f.user_id=? ORDER BY m.score DESC LIMIT 20`).all(req.user.id, req.user.id);
  const pending = db.prepare(`SELECT COUNT(*) count FROM verifications v JOIN matches m ON m.id=v.match_id JOIN items l ON l.id=m.lost_item_id WHERE l.user_id=? AND v.status='Under Review'`).get(req.user.id).count;
  const recovered = db.prepare(`SELECT COUNT(*) count FROM matches m JOIN items l ON l.id=m.lost_item_id WHERE l.user_id=? AND m.status='Successfully Recovered'`).get(req.user.id).count;
  res.json({ stats: { lost, found, matches: matches.length, pending, recovered }, lostItems: db.prepare("SELECT * FROM items WHERE type='lost' AND user_id=? ORDER BY created_at DESC").all(req.user.id).map(publicItem), foundItems: db.prepare("SELECT * FROM items WHERE type='found' AND user_id=? ORDER BY created_at DESC").all(req.user.id).map(publicItem), matches, notifications: db.prepare('SELECT * FROM notifications WHERE user_id=? ORDER BY id DESC LIMIT 20').all(req.user.id) });
});

app.get('/api/matches', auth, (req, res) => {
  const matches = db.prepare(`SELECT m.*, l.* FROM matches m JOIN items l ON l.id=m.lost_item_id ORDER BY m.score DESC`).all().filter(row => row.user_id === req.user.id || req.user.role === 'admin');
  res.json({ matches });
});
app.post('/api/matches/:id/verify', auth, async (req, res) => {
  const match = db.prepare('SELECT * FROM matches WHERE id=?').get(req.params.id);
  if (!match) return res.status(404).json({ error: 'Match not found' });
  const lost = db.prepare('SELECT * FROM items WHERE id=?').get(match.lost_item_id);
  if (lost.user_id !== req.user.id) return res.status(403).json({ error: 'Only the claimant can verify this match' });
  if (req.body.answers && typeof req.body.answers === 'object') {
    const privateAnswers = JSON.parse(lost.private_answers || '{}');
    const submitted = Object.values(req.body.answers).join(' ').toLower().trim();
    const expected = String(privateAnswers.verification || '').toLowerCase().trim();
    const score = expected && submitted && (submitted.includes(expected) || expected.includes(submitted)) ? 92 : 58;
    db.prepare('INSERT INTO verifications (match_id,user_id,answers,score,status) VALUES (?,?,?,?,?)').run(match.id, req.user.id, JSON.stringify(req.body.answers), score, 'Under Review');
    db.prepare('UPDATE matches SET status=? WHERE id=?').run('Under Review', match.id);
    notify(lost.user_id, 'Verification submitted', 'Your ownership verification is awaiting administrator review.');
    return res.json({ status: 'Under Review', verificationScore: score });
  }
  const questions = await generateQuestions(lost);
  res.json({ questions });
});

app.get('/api/admin/stats', auth, admin, (req, res) => {
  res.json({ stats: {
    users: db.prepare('SELECT COUNT(*) count FROM users').get().count,
    lost: db.prepare("SELECT COUNT(*) count FROM items WHERE type='lost'").get().count,
    found: db.prepare("SELECT COUNT(*) count FROM items WHERE type='found'").get().count,
    matches: db.prepare('SELECT COUNT(*) count FROM matches').get().count,
    pending: db.prepare("SELECT COUNT(*) count FROM verifications WHERE status='Under Review'").get().count
  }, users: db.prepare('SELECT id,name,email,role,created_at FROM users ORDER BY id DESC').all(), verifications: db.prepare(`SELECT v.*,u.name user_name,l.name item_name FROM verifications v JOIN users u ON u.id=v.user_id JOIN matches m ON m.id=v.match_id JOIN items l ON l.id=m.lost_item_id ORDER BY v.id DESC`).all() });
});
app.post('/api/admin/verifications/:id/:action', auth, admin, (req, res) => {
  const action = req.params.action;
  if (!['approve','reject'].includes(action)) return res.status(400).json({ error: 'Invalid action' });
  const verification = db.prepare('SELECT * FROM verifications WHERE id=?').get(req.params.id);
  if (!verification) return res.status(404).json({ error: 'Verification not found' });
  const status = action === 'approve' ? 'Approved' : 'Rejected';
  db.prepare('UPDATE verifications SET status=? WHERE id=?').run(status, req.params.id);
  db.prepare('UPDATE matches SET status=? WHERE id=?').run(status, verification.match_id);
  notify(verification.user_id, `Claim ${status.toLowerCase()}`, `The administrator ${action === 'approve' ? 'approved' : 'rejected'} your ownership claim.`);
  if (action === 'approve') db.prepare('INSERT OR IGNORE INTO recovery (match_id,status) VALUES (?,?)').run(verification.match_id, 'Ready for Pickup');
  res.json({ status });
});

app.post('/api/recovery/:matchId/complete', auth, (req, res) => {
  const match = db.prepare('SELECT * FROM matches WHERE id=?').get(req.params.matchId);
  if (!match) return res.status(404).json({ error: 'Match not found' });
  db.prepare('UPDATE recovery SET location=?,pickup_at=?,receipt=?,status=? WHERE match_id=?').run(req.body.location || 'Approved campus pickup point', new Date().toISOString(), `FIT-${Date.now()}`, 'Successfully Recovered', match.id);
  db.prepare('UPDATE matches SET status=? WHERE id=?').run('Successfully Recovered', match.id);
  res.json({ status: 'Successfully Recovered' });
});

if (fs.existsSync(frontendDir)) {
  app.use(express.static(frontendDir));
  app.get('*splat', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path.startsWith('/uploads/')) return next();
    res.sendFile(path.join(frontendDir, 'index.html'));
  });
}

app.listen(port, '0.0.0.0', () => console.log(`FindIt AI running on http://0.0.0.0:${port}`));
