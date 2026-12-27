const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');

// 1. Persistent Storage Path (where Azure File Share is mounted)
const persistentDbPath = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'bedrock.db');
const persistentDir = path.dirname(persistentDbPath);

if (!fs.existsSync(persistentDir)) {
  try { fs.mkdirSync(persistentDir, { recursive: true }); } catch (e) {}
}

// 2. High-Speed Local Runtime Path (for Azure Files SMB mounts to avoid lock contention).
// On Windows, local dev, and Railway native SSD volumes, write directly to persistentDbPath.
const useLocalRuntimeCache =
  process.platform === 'linux' &&
  !process.env.RAILWAY_ENVIRONMENT &&
  !process.env.RAILWAY_VOLUME_MOUNT_PATH &&
  process.env.SQLITE_USE_LOCAL_CACHE !== 'false';
const localDir = useLocalRuntimeCache ? '/tmp/bedrock_runtime' : persistentDir;
const localDbPath = useLocalRuntimeCache ? path.join(localDir, 'bedrock.db') : persistentDbPath;

if (!fs.existsSync(localDir)) {
  fs.mkdirSync(localDir, { recursive: true });
}

// 3. Restore existing database from persistent cloud storage if using local runtime cache
if (useLocalRuntimeCache && fs.existsSync(persistentDbPath)) {
  try {
    console.log('[DB] Loading existing database from persistent cloud storage...');
    fs.copyFileSync(persistentDbPath, localDbPath);
    console.log('[DB] Database snapshot restored into fast local container storage.');
  } catch (copyErr) {
    console.warn('[DB] Could not copy from persistent storage, starting fresh local copy:', copyErr.message);
  }
}

// 4. Connect SQLite to the runtime database file
let db = new Database(localDbPath, { timeout: 15000 });
try {
  db.pragma('journal_mode = WAL');
} catch (e) {
  db.pragma('journal_mode = DELETE');
}
db.pragma('foreign_keys = ON');

// 5. Function to continuously backup the local database to Azure persistent storage (when using local cache)
let isBackingUp = false;
async function syncDatabaseToPersistentStorage() {
  if (!useLocalRuntimeCache || isBackingUp) return;
  isBackingUp = true;
  try {
    await db.backup(persistentDbPath);
  } catch (err) {
    console.warn('[DB] Cloud storage sync notice:', err.message);
  } finally {
    isBackingUp = false;
  }
}

// Background auto-sync to Azure Files every 15 seconds + on shutdown (only when using local cache)
if (useLocalRuntimeCache) {
  setInterval(syncDatabaseToPersistentStorage, 15000).unref();
  process.on('SIGTERM', async () => {
    console.log('[DB] Container stopping, synchronizing database to persistent storage...');
    await syncDatabaseToPersistentStorage();
    process.exit(0);
  });
  process.on('SIGINT', async () => {
    await syncDatabaseToPersistentStorage();
    process.exit(0);
  });
}
db.syncDatabaseToPersistentStorage = syncDatabaseToPersistentStorage;

function ensureColumn(table, columnDef) {
  try {
    const colName = columnDef.trim().split(/\s+/)[0];
    const tableInfo = db.prepare(`PRAGMA table_info(${table})`).all();
    const exists = tableInfo.some(col => col.name.toLowerCase() === colName.toLowerCase());
    if (!exists) {
      db.prepare(`ALTER TABLE ${table} ADD COLUMN ${columnDef}`).run();
    }
  } catch (err) {
    console.warn(`Migration notice for ${table}.${columnDef}: ${err.message}`);
  }
}

function runDatabaseSetup() {
  // 1. Users Table
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'viewer' CHECK(role IN ('admin', 'viewer')),
      full_name TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 2. Products Table
  db.exec(`
    CREATE TABLE IF NOT EXISTS products (
      id TEXT PRIMARY KEY,
      category TEXT NOT NULL CHECK(category IN ('wine', 'oil')),
      name TEXT NOT NULL,
      fullName TEXT,
      variety TEXT,
      region TEXT,
      denomination TEXT,
      type TEXT,
      volume TEXT,
      container TEXT,
      special TEXT,
      description TEXT,
      tags TEXT, -- JSON array of strings
      price REAL DEFAULT 0,
      icon TEXT,
      color TEXT,
      image TEXT,
      in_stock INTEGER DEFAULT 1,
      stock_quantity INTEGER DEFAULT 50,
      reorder_level INTEGER DEFAULT 15,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 3. Contact & Lead Inquiries Table
  db.exec(`
    CREATE TABLE IF NOT EXISTS leads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      phone TEXT,
      company TEXT,
      inquiry_type TEXT DEFAULT 'General Inquiry',
      message TEXT NOT NULL,
      status TEXT DEFAULT 'new' CHECK(status IN ('new', 'contacted', 'qualified', 'closed')),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // 4. Orders Table
  db.exec(`
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_number TEXT UNIQUE NOT NULL,
      user_id INTEGER,
      customer_name TEXT NOT NULL,
      email TEXT,
      phone TEXT NOT NULL,
      address TEXT NOT NULL,
      barangay TEXT,
      city TEXT,
      province TEXT,
      zip TEXT,
      delivery_method TEXT NOT NULL,
      delivery_fee REAL DEFAULT 0,
      payment_method TEXT NOT NULL,
      items TEXT NOT NULL, -- JSON array of cart items
      total_items INTEGER NOT NULL,
      total_amount REAL NOT NULL,
      notes TEXT,
      status TEXT DEFAULT 'pending' CHECK(status IN ('pending', 'confirmed', 'processing', 'shipped', 'delivered', 'cancelled')),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
    );
  `);

  // Schema Migrations for existing databases
  ensureColumn('products', 'stock_quantity INTEGER DEFAULT 50');
  ensureColumn('products', 'reorder_level INTEGER DEFAULT 15');
  ensureColumn('users', 'phone TEXT');
  ensureColumn('users', 'company TEXT');
  ensureColumn('users', 'address TEXT');
  ensureColumn('users', 'barangay TEXT');
  ensureColumn('users', 'city TEXT');
  ensureColumn('users', 'province TEXT');
  ensureColumn('users', 'postal_code TEXT');
  ensureColumn('users', 'customer_tier TEXT DEFAULT "Standard"');
  ensureColumn('users', 'customer_type TEXT DEFAULT "Retail"');
  ensureColumn('users', 'preferred_category TEXT DEFAULT "Wine & Olive Oil"');
  ensureColumn('users', 'tax_id TEXT');
  ensureColumn('users', 'notes TEXT');
  ensureColumn('users', 'status TEXT DEFAULT "active"');

  seedDefaultData();
}

function seedDefaultData() {
  const adminPassword = process.env.ADMIN_PASSWORD || 'AdminPassword123!';
  const adminEmail = process.env.ADMIN_EMAIL || 'admin@bedrocktrading.ph';

  // Ensure an admin account exists (do not auto-seed sample viewer/customer accounts)
  const adminCount = db.prepare("SELECT COUNT(*) as count FROM users WHERE role = 'admin'").get().count;
  if (adminCount === 0) {
    console.log('Seeding initial admin user...');

    const insertUser = db.prepare(`
      INSERT INTO users (
        username, email, password_hash, role, full_name,
        phone, company, address, barangay, city, province, postal_code,
        customer_tier, customer_type, preferred_category, tax_id, notes, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    insertUser.run(
      'admin',
      adminEmail,
      bcrypt.hashSync(adminPassword, 10),
      'admin',
      'Bedrock Master Administrator',
      '+63 917 500 1100',
      'Bedrock Consumer Goods Trading Inc.',
      '#65 De Acosta St., San Antonio Village',
      'Paciano Rizal',
      'Calamba',
      'Laguna',
      '4027',
      'Executive Admin',
      'Corporate Management',
      'Wine & Olive Oil',
      'TIN-109-847-210-000',
      'System Root Administrator with full access to financial & inventory reports.',
      'active'
    );
  }

  // Seed and synchronize product catalog
  const seed = require('./seed-data');
  const upsertProduct = db.prepare(`
    INSERT INTO products (
      id, category, name, fullName, variety, region, denomination, type,
      volume, container, special, description, tags, price, icon, color, image, in_stock, stock_quantity, reorder_level
    ) VALUES (
      @id, @category, @name, @fullName, @variety, @region, @denomination, @type,
      @volume, @container, @special, @description, @tags, @price, @icon, @color, @image, @in_stock, @stock_quantity, @reorder_level
    )
    ON CONFLICT(id) DO UPDATE SET
      category = excluded.category,
      name = excluded.name,
      fullName = excluded.fullName,
      variety = excluded.variety,
      region = excluded.region,
      denomination = excluded.denomination,
      type = excluded.type,
      volume = excluded.volume,
      container = excluded.container,
      special = excluded.special,
      description = excluded.description,
      tags = excluded.tags,
      price = excluded.price,
      icon = excluded.icon,
      color = excluded.color,
      image = excluded.image,
      in_stock = CASE WHEN products.stock_quantity IS NOT NULL AND products.stock_quantity <= 0 THEN 0 ELSE COALESCE(products.in_stock, excluded.in_stock) END,
      stock_quantity = COALESCE(products.stock_quantity, excluded.stock_quantity),
      reorder_level = COALESCE(products.reorder_level, excluded.reorder_level)
  `);

  const syncAllProducts = db.transaction((products) => {
    for (const p of products) {
      upsertProduct.run({
        id: p.id,
        category: p.category,
        name: p.name,
        fullName: p.fullName || p.name,
        variety: p.variety || '',
        region: p.region || '',
        denomination: p.denomination || '',
        type: p.type || '',
        volume: p.volume || '',
        container: p.container || '',
        special: p.special || '',
        description: p.description || '',
        tags: JSON.stringify(p.tags || []),
        price: p.price || 0,
        icon: p.icon || (p.category === 'wine' ? '🍷' : '🫒'),
        color: p.color || (p.category === 'wine' ? '#6b1d2a' : '#4a5b1d'),
        image: p.image || '',
        in_stock: p.in_stock !== undefined ? p.in_stock : 1,
        stock_quantity: p.stock_quantity !== undefined ? p.stock_quantity : 50,
        reorder_level: p.reorder_level !== undefined ? p.reorder_level : 15
      });
    }
  });

  syncAllProducts(seed.initialProducts);
  console.log(`[DB] Synchronized ${seed.initialProducts.length} catalog products into database.`);
}

function initDatabase() {
  runDatabaseSetup();
  console.log('[DB] Database initialized successfully.');
  if (useLocalRuntimeCache) {
    syncDatabaseToPersistentStorage();
  }
}

initDatabase();

module.exports = db;
