require('dotenv').config();
const express = require('express');
const Stripe = require('stripe');
const cors = require('cors');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const path = require('path');

const app = express();
const stripe = Stripe(process.env.STRIPE_SECRET_KEY);

const PORT = process.env.PORT || 3000;

app.use(cors({ 
  origin: '*',
  credentials: true 
}));
app.use(express.json());
app.use(cookieParser());

// Serve static files (admin HTML pages)
app.use(express.static(path.join(__dirname, 'public')));

// ====================== ADMIN PANEL ======================
// Admin accounts are NEVER stored in the repo. Provide them (with bcrypt hashes,
// not plaintext passwords) through ONE of:
//   - env var ADMIN_USERS_JSON  = '{"users":[{...}]}'   (recommended on Render)
//   - a git-ignored file at backend/users.json (or the path in USERS_FILE)
// See backend/users.example.json and backend/scripts/hash-password.js.
const fs = require('fs');

// Valid bcrypt hash used only to keep login timing the same for unknown users.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);

function loadUsers() {
  let raw = process.env.ADMIN_USERS_JSON;
  if (!raw) {
    const file = process.env.USERS_FILE || path.join(__dirname, 'users.json');
    if (!fs.existsSync(file)) return [];
    raw = fs.readFileSync(file, 'utf8');
  }
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed : (parsed.users || []);
}

function getJwtSecret() {
  return process.env.JWT_SECRET || null; // no insecure default: admin is disabled until set
}

function readAdminToken(req) {
  const secret = getJwtSecret();
  const token = req.cookies && req.cookies.adminToken;
  if (!secret || !token) return null;
  try {
    return jwt.verify(token, secret);
  } catch (err) {
    return null;
  }
}

// For admin pages: redirect to the login page when not signed in.
const authenticateAdmin = (req, res, next) => {
  const decoded = readAdminToken(req);
  if (!decoded) return res.redirect('/admin-login.html');
  req.admin = decoded;
  next();
};

// For admin JSON APIs: 401 instead of a redirect.
const requireAdminApi = (req, res, next) => {
  const decoded = readAdminToken(req);
  if (!decoded) return res.status(401).json({ error: 'Authentication required' });
  req.admin = decoded;
  next();
};

// ====================== MULTI-USER LOGIN ======================
app.post('/admin/login', async (req, res) => {
  const { email, password } = req.body || {};

  try {
    const secret = getJwtSecret();
    if (!secret) {
      console.error('Admin login disabled: JWT_SECRET is not set');
      return res.status(503).json({ success: false, error: 'Admin login is not configured' });
    }
    if (typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ success: false, error: 'Email and password are required' });
    }

    const user = loadUsers().find(u => u.email === email);
    // Always run a bcrypt compare so unknown users and wrong passwords look the same.
    const ok = await bcrypt.compare(password, (user && user.passwordHash) || DUMMY_HASH);
    if (!user || !user.passwordHash || !ok) {
      return res.status(401).json({ success: false, error: 'Invalid email or password' });
    }

    const token = jwt.sign(
      { id: user.id, email: user.email, name: user.name, location: user.location, role: user.role },
      secret,
      { expiresIn: '8h' }
    );

    res.cookie('adminToken', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 8 * 60 * 60 * 1000
    });
    res.json({
      success: true,
      redirect: '/admin/dashboard',
      user: { name: user.name, location: user.location, role: user.role }
    });
  } catch (err) {
    console.error('Login error:', err.message);
    res.status(500).json({ success: false, error: 'Server error' });
  }
});

app.get('/admin/login', (req, res) => res.redirect('/admin-login.html'));

app.post('/admin/logout', (req, res) => {
  res.clearCookie('adminToken');
  res.json({ success: true });
});

// ====================== CHECKOUT PRICING ======================
// Fixed-price products from shop.html. For these ids the SERVER price is used and
// the price sent by the browser is ignored. Keep in sync with shop.html.
const CATALOG = {
  'raw-seamoss': 15, 'mango': 35, 'passionfruit': 35, 'soursop': 36, 'mooncycle': 40,
  'bloodpressure': 40, 'vitality': 40, 'powerhouse': 45, 'joint': 40, 'brain': 40,
  'pineapple-ginger-juice': 15, 'herb-juice': 18, 'stock-fridge': 36,
  'gel-juice-starter': 50, 'blackberry': 35, 'strawberry': 35, 'pineapple': 35,
  'immunity': 40, 'juice-16-addon': 10
};
// Items built in the browser (custom blends, juice sizes, delivery-menu items, fees,
// subscriptions) have no server-side price yet; they are only sanity-checked below.
const MAX_CART_LINES = 30;
const MAX_QTY = 20;
const MAX_DYNAMIC_LINE_PRICE = 250; // dollars

function buildLineItem(item) {
  if (!item || typeof item !== 'object') return null;
  const name = String(item.name || '').trim().slice(0, 120);
  if (!name) return null;

  const rawQty = item.qty === undefined ? 1 : Number(item.qty);
  if (!Number.isInteger(rawQty) || rawQty < 1 || rawQty > MAX_QTY) return null;

  let price;
  if (Object.prototype.hasOwnProperty.call(CATALOG, item.id)) {
    price = CATALOG[item.id];
  } else {
    price = Number(item.price);
    if (!Number.isFinite(price) || price < 0 || price > MAX_DYNAMIC_LINE_PRICE) return null;
  }
  const unitAmount = Math.round(price * 100);

  return {
    price_data: {
      currency: 'usd',
      product_data: {
        name,
        description: String(item.details || "Wild-Harvested Irish Sea Moss Gel").slice(0, 300),
      },
      unit_amount: unitAmount,
    },
    quantity: rawQty,
  };
}

// ====================== CHECKOUT ======================
app.post('/create-checkout-session', async (req, res) => {
  try {
    const { cart } = req.body || {};

    if (!Array.isArray(cart) || cart.length === 0) {
      return res.status(400).json({ error: "Cart is empty" });
    }
    if (cart.length > MAX_CART_LINES) {
      return res.status(400).json({ error: "Cart is too large" });
    }

    const lineItems = [];
    for (const item of cart) {
      const line = buildLineItem(item);
      if (!line) return res.status(400).json({ error: "Invalid cart item" });
      lineItems.push(line);
    }

    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      line_items: lineItems,
      mode: 'payment',
      success_url: 'https://vontamr.github.io/janesseamosshealing/success.html?session_id={CHECKOUT_SESSION_ID}',
      cancel_url: 'https://vontamr.github.io/janesseamosshealing/shop.html',
      metadata: { source: 'janesse_seamoss_website' },

      shipping_address_collection: {
        allowed_countries: ['US'],
      },
      shipping_options: [
        {
          shipping_rate: 'shr_1TwPmeIeLXeJ9tb9hCOzXzvU', // Free In-Store Pickup
        },
    

        {
          shipping_rate: 'shr_1TwPrAIeLXeJ9tb96nLia9Xl', // Local Delivery
        },



        {
          shipping_rate: 'shr_1TwPuCIeLXeJ9tb9sMc9aP4o', // Standard US Shipping
        },
      ],
    });

    res.json({ id: session.id });

  } catch (error) {
    console.error("Stripe Error:", error);
    res.status(500).json({ error: error.message });
  }
});
// ====================== DASHBOARD DATA API (admin only) ======================
app.get('/api/dashboard', requireAdminApi, (req, res) => {
  try {
    const rawData = fs.readFileSync(path.join(__dirname, 'data.json'), 'utf8');
    res.json(JSON.parse(rawData));
  } catch (err) {
    console.error("Dashboard data error:", err.message);
    res.status(500).json({ error: "Failed to load dashboard data" });
  }
});

// ====================== ADMIN DASHBOARD PAGE ======================
app.get('/admin/dashboard', authenticateAdmin, (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin-dashboard.html'));
});

// ====================== RETRIEVE CHECKOUT SESSION ======================
app.post('/retrieve-session', async (req, res) => {
  try {
    const { session_id } = req.body || {};
    const session = await stripe.checkout.sessions.retrieve(session_id, {
      expand: ['line_items']
    });
    res.json({
      id: session.id,
      amount_total: session.amount_total,
      customer_email: session.customer_email || 'N/A',
      cart: session.line_items.data
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ====================== JANE'S AI (Grok-powered) ======================
const janeAiHandler = async (req, res) => {
  try {
    const { message, history = [] } = req.body;

    if (!message) {
      return res.status(400).json({ error: 'Message is required' });
    }

    const systemPrompt = `You are Jane's AI, the helpful wellness guide for Janesse's Seamoss Creation.
You specialize in wildcrafted sea moss, sea moss gels, juices, and natural wellness.
Be warm, clear, and concise. Stay focused on sea moss benefits, how to use the products, which blend is best for different goals (energy, skin, hormones, digestion, immunity, joints), ingredients, shipping/pickup in Central Florida, and the weekly juice subscription.
Do not make medical claims or diagnose. If asked something outside sea moss/wellness, gently bring the conversation back.
Keep answers helpful and natural, like a knowledgeable friend.`;

    const messages = [
      { role: 'system', content: systemPrompt },
      ...history,
      { role: 'user', content: message }
    ];

    const response = await fetch('https://api.x.ai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.XAI_API_KEY}`
      },
      body: JSON.stringify({
        model: 'grok-4.5',
        messages: messages,
        temperature: 0.7,
        max_tokens: 500
      })
    });

    const data = await response.json();

    if (!response.ok) {
      console.error('xAI Error:', data);
      return res.status(500).json({ error: 'AI is temporarily unavailable' });
    }

    const reply = data.choices?.[0]?.message?.content || "I'm having trouble responding right now. Please try again.";
    res.json({ reply });

  } catch (error) {
    console.error('Jane AI Error:', error);
    res.status(500).json({ error: 'Something went wrong' });
  }
};
// /ask-jane is the path the website calls; /api/jane-ai is kept for compatibility.
app.post('/ask-jane', janeAiHandler);
app.post('/api/jane-ai', janeAiHandler);

app.listen(PORT, () => {
  console.log(`Janesse Seamoss Backend running on port ${PORT}`);
});
