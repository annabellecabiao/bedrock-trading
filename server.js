require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const db = require('./db/database');
const { authenticate, requireRole } = require('./middleware/auth');

const authRoutes = require('./routes/auth');
const productRoutes = require('./routes/products');
const leadRoutes = require('./routes/leads');
const orderRoutes = require('./routes/orders');
const userRoutes = require('./routes/users');
const reportRoutes = require('./routes/reports');

const app = express();
const PORT = process.env.PORT || 8080;

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Liveness & Readiness probe for Docker & Azure
app.get('/health', (req, res) => {
  try {
    // Quick DB check
    const check = db.prepare('SELECT 1 as alive').get();
    res.json({
      status: 'UP',
      uptime: process.uptime(),
      timestamp: new Date().toISOString(),
      database: check.alive === 1 ? 'healthy' : 'unknown'
    });
  } catch (err) {
    res.status(500).json({ status: 'DOWN', error: err.message });
  }
});

// Admin stats overview endpoint
app.get('/api/stats', authenticate, requireRole('admin'), (req, res) => {
  try {
    const productsCount = db.prepare('SELECT COUNT(*) as count FROM products').get().count;
    const leadsNewCount = db.prepare("SELECT COUNT(*) as count FROM leads WHERE status = 'new'").get().count;
    const leadsTotalCount = db.prepare('SELECT COUNT(*) as count FROM leads').get().count;
    const ordersPendingCount = db.prepare("SELECT COUNT(*) as count FROM orders WHERE status = 'pending'").get().count;
    const ordersTotalCount = db.prepare('SELECT COUNT(*) as count FROM orders').get().count;
    const usersCount = db.prepare("SELECT COUNT(*) as count FROM users WHERE role != 'admin'").get().count;

    res.json({
      products: productsCount,
      leads: { new: leadsNewCount, total: leadsTotalCount },
      orders: { pending: ordersPendingCount, total: ordersTotalCount },
      users: usersCount
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch dashboard stats' });
  }
});

// Admin-only reset endpoint for Orders & Customers (non-admin accounts)
app.post('/api/admin/reset-orders-customers', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const { confirm } = req.body || {};
    if (confirm !== 'RESET_ORDERS_AND_CUSTOMERS') {
      return res.status(400).json({
        error: "Confirmation required. Send { \"confirm\": \"RESET_ORDERS_AND_CUSTOMERS\" } to proceed."
      });
    }

    const resetTx = db.transaction(() => {
      const deletedOrders = db.prepare('DELETE FROM orders').run().changes;
      const deletedCustomers = db.prepare("DELETE FROM users WHERE role != 'admin'").run().changes;

      // Reset autoincrement counters cleanly without affecting existing admin IDs
      const seqExists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'").get();
      if (seqExists) {
        db.prepare("DELETE FROM sqlite_sequence WHERE name = 'orders'").run();
        const maxUserId = db.prepare('SELECT COALESCE(MAX(id), 0) as maxId FROM users').get().maxId;
        db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'users'").run(maxUserId);
      }

      const remainingAdmins = db.prepare("SELECT COUNT(*) as count FROM users WHERE role = 'admin'").get().count;
      return { deletedOrders, deletedCustomers, remainingAdmins };
    });

    const summary = resetTx();

    // Immediately persist to Azure File Share if running in Linux container
    if (typeof db.syncDatabaseToPersistentStorage === 'function') {
      await db.syncDatabaseToPersistentStorage();
    }

    res.json({
      message: 'Orders and customer accounts reset to zero. Admin accounts preserved.',
      deleted: {
        orders: summary.deletedOrders,
        customers: summary.deletedCustomers
      },
      remaining: {
        orders: 0,
        customers: 0,
        admins: summary.remainingAdmins
      }
    });
  } catch (err) {
    console.error('Reset orders/customers error:', err);
    res.status(500).json({ error: 'Failed to reset orders and customers: ' + err.message });
  }
});

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/products', productRoutes);
app.use('/api/leads', leadRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/users', userRoutes);
app.use('/api/reports', reportRoutes);

// Serve static frontend assets
app.use(express.static(path.join(__dirname)));

// Fallback for SPA routing if accessed directly
app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'admin.html'));
});

// Catch-all route for frontend HTML (Express 5 compatible)
app.use((req, res, next) => {
  if (req.path.startsWith('/api')) {
    return res.status(404).json({ error: 'API endpoint not found' });
  }
  res.sendFile(path.join(__dirname, 'index.html'));
});

// Global error handler
app.use((err, req, res, next) => {
  console.error('Unhandled server error:', err);
  res.status(500).json({ error: 'Internal server error: ' + err.message });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`====================================================`);
  console.log(` Bedrock Consumer Goods Trading Server is Running!`);
  console.log(` URL: http://localhost:${PORT}`);
  console.log(` Health: http://localhost:${PORT}/health`);
  console.log(` Admin Portal: http://localhost:${PORT}/admin.html`);
  console.log(` Environment: ${process.env.NODE_ENV || 'development'}`);
  console.log(`====================================================`);
});

module.exports = app;
