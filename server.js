const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const Anthropic = require('@anthropic-ai/sdk');

const app = express();
const PORT = process.env.PORT || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'heart-helper-secret-2024';
const INVITE_CODE = process.env.INVITE_CODE || '1972';
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';

// ---- MIDDLEWARE ----
app.use(cors({ origin: '*' }));
app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---- SIMPLE FILE-BASED DATABASE ----
const DB_FILE = path.join(__dirname, 'db.json');

function loadDB() {
  if (!fs.existsSync(DB_FILE)) {
    fs.writeFileSync(DB_FILE, JSON.stringify({ users: {}, photos: [] }));
  }
  return JSON.parse(fs.readFileSync(DB_FILE));
}

function saveDB(data) {
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

// ---- AUTH MIDDLEWARE ----
function authMiddleware(req, res, next) {
  const token = req.headers['authorization']?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'No token provided' });
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch (e) {
    res.status(401).json({ error: 'Invalid token' });
  }
}

// ---- AUTH ROUTES ----

// Sign up
app.post('/api/signup', async (req, res) => {
  try {
    const { name, role, inviteCode } = req.body;
    if (!name || !role) return res.status(400).json({ error: 'Name and role are required' });
    if (inviteCode !== INVITE_CODE) return res.status(403).json({ error: '❌ Wrong family code. Please try again.' });

    const db = loadDB();
    const key = name.toLowerCase().trim();
    if (db.users[key]) return res.status(409).json({ error: 'This name is already registered in the family.' });

    const user = { id: 'u_' + Date.now(), name: name.trim(), role, createdAt: new Date().toISOString() };
    db.users[key] = user;
    saveDB(db);

    const token = jwt.sign({ id: user.id, name: user.name, role: user.role }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ success: true, user, token });
  } catch (e) {
    res.status(500).json({ error: 'Server error: ' + e.message });
  }
});

// Sign in
app.post('/api/login', async (req, res) => {
  try {
    const { name, inviteCode } = req.body;
    if (!name) return res.status(400).json({ error: 'Name is required' });
    if (inviteCode !== INVITE_CODE) return res.status(403).json({ error: '❌ Wrong family code. Please try again.' });

    const db = loadDB();
    const key = name.toLowerCase().trim();

    // Try exact match first
    let user = db.users[key];

    // Try case-insensitive search
    if (!user) {
      user = Object.values(db.users).find(u => u.name.toLowerCase() === key);
    }

    if (!user) return res.status(404).json({ error: '❌ Name not found. Please check your name or create an account.' });

    const token = jwt.sign({ id: user.id, name: user.name, role: user.role }, JWT_SECRET, { expiresIn: '30d' });
    res.json({ success: true, user, token });
  } catch (e) {
    res.status(500).json({ error: 'Server error: ' + e.message });
  }
});

// Verify token / get current user
app.get('/api/me', authMiddleware, (req, res) => {
  res.json({ user: req.user });
});

// ---- PHOTO ROUTES ----

// Get all photos (by role filter)
app.get('/api/photos', authMiddleware, (req, res) => {
  const db = loadDB();
  const { role } = req.query;
  let photos = db.photos || [];
  if (role) {
    photos = photos.filter(p => p.authorRole && p.authorRole.toLowerCase().includes(role.toLowerCase()));
  }
  res.json({ photos });
});

// Upload photo (base64)
app.post('/api/photos', authMiddleware, (req, res) => {
  try {
    const { src, title, authorRole, h } = req.body;
    if (!src) return res.status(400).json({ error: 'Photo data required' });

    const db = loadDB();
    const photo = {
      id: 'p_' + Date.now(),
      src,
      title: title || 'Untitled',
      author: req.user.name,
      authorRole: authorRole || req.user.role,
      tag: 'moments',
      h: h || 300,
      uid: req.user.id,
      createdAt: new Date().toISOString()
    };

    db.photos = db.photos || [];
    db.photos.push(photo);
    saveDB(db);

    res.json({ success: true, photo });
  } catch (e) {
    res.status(500).json({ error: 'Server error: ' + e.message });
  }
});

// Delete photo
app.delete('/api/photos/:id', authMiddleware, (req, res) => {
  try {
    const db = loadDB();
    const idx = db.photos.findIndex(p => p.id === req.params.id);
    if (idx === -1) return res.status(404).json({ error: 'Photo not found' });
    if (db.photos[idx].uid !== req.user.id) return res.status(403).json({ error: 'You can only delete your own photos' });

    db.photos.splice(idx, 1);
    saveDB(db);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: 'Server error: ' + e.message });
  }
});

// ---- AI CHAT ROUTE ----
app.post('/api/ai/chat', authMiddleware, async (req, res) => {
  try {
    const { message, aiConfig } = req.body;
    if (!message) return res.status(400).json({ error: 'Message required' });

    const db = loadDB();
    const photoCount = (db.photos || []).length;
    const userName = req.user.name;
    const userRole = req.user.role;
    const aiName = aiConfig?.name || 'Heart Helper AI';

    const personalityPrompts = {
      funny: 'Be funny, witty and make people laugh.',
      wise: 'Be wise and give meaningful advice.',
      caring: 'Be warm and nurturing like a loving family member.',
      hype: 'Be super energetic and motivating!',
      calm: 'Be calm, peaceful and soothing.'
    };
    const personality = personalityPrompts[aiConfig?.personality] || personalityPrompts.funny;
    const custom = aiConfig?.customPersonality ? ' Also: ' + aiConfig.customPersonality : '';

    const client = new Anthropic({ apiKey: ANTHROPIC_API_KEY });
    const response = await client.messages.create({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 500,
      system: `Your name is ${aiName}. You are a fun AI assistant in Heart Helper, a private family photo gallery. The user is ${userName}, the ${userRole}. There are ${photoCount} photos in the gallery. ${personality}${custom} Be short and use emojis.`,
      messages: [{ role: 'user', content: message }]
    });

    res.json({ reply: response.content[0].text });
  } catch (e) {
    console.error('AI error:', e);
    res.status(500).json({ error: 'AI error: ' + e.message });
  }
});

// ---- SERVE FRONTEND ----
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`Heart Helper server running on port ${PORT}`);
});
