const express = require('express');
const router = express.Router();
const db = require('../db/database');
const { authenticate, optionalAuth, requireRole } = require('../middleware/auth');
const { syncSeedDataFile } = require('../db/sync-seed');

// Helper to generate readable order numbers
function generateOrderNumber() {
  const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const rand = Math.random().toString(36).substring(2, 6).toUpperCase();
  return `BR-${dateStr}-${rand}`;
}

// Helper to aggregate positive integer quantities per product ID
function aggregateItemQuantities(items) {
  const qtyByProductId = new Map();
  for (const it of items) {
    if (!it || !it.id) continue;
    const productId = String(it.id).trim();
    const qty = Math.max(1, parseInt(it.qty, 10) || 1);
    qtyByProductId.set(productId, (qtyByProductId.get(productId) || 0) + qty);
  }
  return qtyByProductId;
}

// Helper to safely sync seed-data.js without failing checkout if filesystem is read-only
function safeSyncSeedData() {
  try {
    syncSeedDataFile();
  } catch (err) {
    console.warn('[Orders] Non-fatal seed-data.js sync notice:', err.message);
  }
}

// POST /api/orders (Public / Guest or Authenticated Viewer)
router.post('/', optionalAuth, async (req, res) => {
  try {
    const {
      customer_name, email, phone, address,
      barangay, city, province, zip,
      delivery_method, delivery_fee, payment_method,
      items, notes
    } = req.body;

    if (!customer_name || !phone || !address || !items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Customer name, phone, address, and items are required.' });
    }

    const orderNumber = generateOrderNumber();
    const userId = req.user ? req.user.id : null;
    const fee = parseFloat(delivery_fee) || 0;

    let totalItems = 0;
    let itemsSubtotal = 0;

    items.forEach(it => {
      const q = Math.max(1, parseInt(it.qty, 10) || 1);
      const p = parseFloat(it.price) || 0;
      totalItems += q;
      itemsSubtotal += (p * q);
    });

    const totalAmount = itemsSubtotal + fee;
    const qtyByProductId = aggregateItemQuantities(items);

    const getProductStmt = db.prepare('SELECT id, name, stock_quantity, in_stock FROM products WHERE id = ?');
    const deductStockStmt = db.prepare(`
      UPDATE products
      SET stock_quantity = MAX(0, stock_quantity - ?),
          in_stock = CASE WHEN (stock_quantity - ?) <= 0 THEN 0 ELSE in_stock END,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `);
    const insertOrderStmt = db.prepare(`
      INSERT INTO orders (
        order_number, user_id, customer_name, email, phone,
        address, barangay, city, province, zip,
        delivery_method, delivery_fee, payment_method,
        items, total_items, total_amount, notes, status
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?, 'pending'
      )
    `);

    const createOrderAndDeductStock = db.transaction(() => {
      // 1. Validate available stock for every ordered product
      for (const [productId, orderedQty] of qtyByProductId.entries()) {
        const product = getProductStmt.get(productId);
        if (!product) continue;

        const currentStock = Number(product.stock_quantity) || 0;
        if (!product.in_stock || currentStock <= 0) {
          const err = new Error(`"${product.name}" is currently out of stock.`);
          err.statusCode = 400;
          throw err;
        }
        if (currentStock < orderedQty) {
          const err = new Error(`Insufficient stock for "${product.name}". Only ${currentStock} unit(s) available.`);
          err.statusCode = 400;
          throw err;
        }
      }

      // 2. Deduct stock levels in products table (automatically reflected in Inventory Report)
      for (const [productId, orderedQty] of qtyByProductId.entries()) {
        const product = getProductStmt.get(productId);
        if (product) {
          deductStockStmt.run(orderedQty, orderedQty, productId);
        }
      }

      // 3. Record the customer order
      return insertOrderStmt.run(
        orderNumber,
        userId,
        customer_name.trim(),
        (email || (req.user ? req.user.email : '')).trim(),
        phone.trim(),
        address.trim(),
        (barangay || '').trim(),
        (city || '').trim(),
        (province || '').trim(),
        (zip || '').trim(),
        delivery_method || 'standard',
        fee,
        payment_method || 'gcash',
        JSON.stringify(items),
        totalItems,
        totalAmount,
        (notes || '').trim()
      );
    });

    const result = createOrderAndDeductStock();

    safeSyncSeedData();
    if (typeof db.syncDatabaseToPersistentStorage === 'function') {
      await db.syncDatabaseToPersistentStorage();
    }

    res.status(201).json({
      message: 'Order placed successfully!',
      orderNumber,
      orderId: result.lastInsertRowid,
      totalAmount,
      totalItems,
      status: 'pending'
    });
  } catch (err) {
    if (err.statusCode === 400) {
      return res.status(400).json({ error: err.message });
    }
    console.error('Create order error:', err);
    res.status(500).json({ error: 'Failed to place order: ' + err.message });
  }
});

// GET /api/orders (Admin sees all; Viewer sees their own)
router.get('/', authenticate, (req, res) => {
  try {
    const { status } = req.query;
    let query = 'SELECT * FROM orders WHERE 1=1';
    const params = [];

    if (req.user.role !== 'admin') {
      // Viewer only sees their own orders
      query += ' AND (user_id = ? OR email = ?)';
      params.push(req.user.id, req.user.email);
    } else if (status) {
      query += ' AND status = ?';
      params.push(status);
    }

    query += ' ORDER BY created_at DESC';

    const orders = db.prepare(query).all(...params);
    const parsed = orders.map(o => ({
      ...o,
      items: JSON.parse(o.items)
    }));

    res.json({ count: parsed.length, orders: parsed });
  } catch (err) {
    console.error('Fetch orders error:', err);
    res.status(500).json({ error: 'Failed to fetch orders' });
  }
});

// GET /api/orders/:id (Admin sees any; Viewer sees their own)
router.get('/:id', authenticate, (req, res) => {
  try {
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!order) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const isOwner =
      order.user_id === req.user.id ||
      (order.email && req.user.email && order.email.toLowerCase() === req.user.email.toLowerCase());
    if (req.user.role !== 'admin' && !isOwner) {
      return res.status(403).json({ error: 'Access denied.' });
    }

    res.json({
      order: {
        ...order,
        items: JSON.parse(order.items || '[]')
      }
    });
  } catch (err) {
    console.error('Fetch single order error:', err);
    res.status(500).json({ error: 'Failed to fetch order' });
  }
});

// PUT /api/orders/:id (Modify an unpaid/pending order before payment with automatic stock adjustment)
router.put('/:id', authenticate, async (req, res) => {
  try {
    const existing = db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    if (!existing) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const isOwner =
      existing.user_id === req.user.id ||
      (existing.email && req.user.email && existing.email.toLowerCase() === req.user.email.toLowerCase());
    if (req.user.role !== 'admin' && !isOwner) {
      return res.status(403).json({ error: 'You do not have permission to edit this order.' });
    }

    if (existing.status !== 'pending') {
      return res.status(400).json({
        error: `Only unpaid (pending) orders can be modified. This order is already "${existing.status}".`
      });
    }

    const {
      items,
      delivery_method,
      delivery_fee,
      payment_method,
      customer_name,
      phone,
      email,
      address,
      barangay,
      city,
      province,
      zip,
      notes
    } = req.body;

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'An order must contain at least one item.' });
    }

    // Normalize incoming items
    const normalizedItems = items.map(it => {
      const qty = Math.max(1, parseInt(it.qty, 10) || 1);
      const price = parseFloat(it.price) || 0;
      return {
        id: it.id ? String(it.id).trim() : '',
        name: String(it.name || 'Product').trim(),
        category: it.category || (String(it.id || '').startsWith('o') ? 'oil' : 'wine'),
        type: it.type || '',
        price,
        qty
      };
    });

    const fee = delivery_fee !== undefined && delivery_fee !== null && delivery_fee !== ''
      ? Math.max(0, parseFloat(delivery_fee) || 0)
      : (parseFloat(existing.delivery_fee) || 0);

    let totalItems = 0;
    let itemsSubtotal = 0;
    normalizedItems.forEach(it => {
      totalItems += it.qty;
      itemsSubtotal += it.price * it.qty;
    });
    const totalAmount = itemsSubtotal + fee;

    let oldItems = [];
    try {
      oldItems = JSON.parse(existing.items || '[]');
    } catch {
      oldItems = [];
    }

    const oldQtyMap = aggregateItemQuantities(oldItems);
    const newQtyMap = aggregateItemQuantities(normalizedItems);
    const allProductIds = new Set([...oldQtyMap.keys(), ...newQtyMap.keys()]);

    const getProductStmt = db.prepare('SELECT id, name, stock_quantity, in_stock FROM products WHERE id = ?');
    const deductStmt = db.prepare(`
      UPDATE products
      SET stock_quantity = MAX(0, stock_quantity - ?),
          in_stock = CASE WHEN (stock_quantity - ?) <= 0 THEN 0 ELSE in_stock END,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `);
    const restockStmt = db.prepare(`
      UPDATE products
      SET stock_quantity = stock_quantity + ?,
          in_stock = 1,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `);

    const updateOrderTx = db.transaction(() => {
      // 1. Validate sufficient stock for any net quantity increase
      for (const productId of allProductIds) {
        const delta = (newQtyMap.get(productId) || 0) - (oldQtyMap.get(productId) || 0);
        if (delta > 0) {
          const prod = getProductStmt.get(productId);
          if (!prod) continue;
          const avail = Number(prod.stock_quantity) || 0;
          if (avail < delta) {
            const err = new Error(`Insufficient stock for "${prod.name}". Only ${avail} additional unit(s) available.`);
            err.statusCode = 400;
            throw err;
          }
        }
      }

      // 2. Apply stock deltas (deduct increases, restore decreases/removals)
      for (const productId of allProductIds) {
        const delta = (newQtyMap.get(productId) || 0) - (oldQtyMap.get(productId) || 0);
        if (delta === 0) continue;
        const prod = getProductStmt.get(productId);
        if (!prod) continue;
        if (delta > 0) {
          deductStmt.run(delta, delta, productId);
        } else {
          restockStmt.run(Math.abs(delta), productId);
        }
      }

      // 3. Update order record
      db.prepare(`
        UPDATE orders SET
          customer_name = ?,
          email = ?,
          phone = ?,
          address = ?,
          barangay = ?,
          city = ?,
          province = ?,
          zip = ?,
          delivery_method = ?,
          delivery_fee = ?,
          payment_method = ?,
          items = ?,
          total_items = ?,
          total_amount = ?,
          notes = ?
        WHERE id = ?
      `).run(
        customer_name !== undefined ? String(customer_name).trim() : existing.customer_name,
        email !== undefined ? String(email).trim() : existing.email,
        phone !== undefined ? String(phone).trim() : existing.phone,
        address !== undefined ? String(address).trim() : existing.address,
        barangay !== undefined ? String(barangay).trim() : existing.barangay,
        city !== undefined ? String(city).trim() : existing.city,
        province !== undefined ? String(province).trim() : existing.province,
        zip !== undefined ? String(zip).trim() : existing.zip,
        delivery_method !== undefined ? String(delivery_method).trim() : existing.delivery_method,
        fee,
        payment_method !== undefined ? String(payment_method).trim() : existing.payment_method,
        JSON.stringify(normalizedItems),
        totalItems,
        totalAmount,
        notes !== undefined ? String(notes).trim() : existing.notes,
        req.params.id
      );

      return db.prepare('SELECT * FROM orders WHERE id = ?').get(req.params.id);
    });

    const updatedOrder = updateOrderTx();

    safeSyncSeedData();
    if (typeof db.syncDatabaseToPersistentStorage === 'function') {
      await db.syncDatabaseToPersistentStorage();
    }

    res.json({
      message: 'Order updated successfully!',
      order: {
        ...updatedOrder,
        items: JSON.parse(updatedOrder.items || '[]')
      }
    });
  } catch (err) {
    if (err.statusCode === 400) {
      return res.status(400).json({ error: err.message });
    }
    console.error('Update order error:', err);
    res.status(500).json({ error: 'Failed to update order: ' + err.message });
  }
});

// PATCH /api/orders/:id/status (Admin only) - Restores stock on cancel, re-deducts if un-cancelled
router.patch('/:id/status', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const { status } = req.body;
    const valid = ['pending', 'confirmed', 'processing', 'shipped', 'delivered', 'cancelled'];
    if (!valid.includes(status)) {
      return res.status(400).json({ error: `Invalid status. Valid values: ${valid.join(', ')}` });
    }

    const updateStatusTx = db.transaction((orderId, newStatus) => {
      const existing = db.prepare('SELECT id, status, items FROM orders WHERE id = ?').get(orderId);
      if (!existing) return null;

      let parsedItems = [];
      try {
        parsedItems = JSON.parse(existing.items || '[]');
      } catch {
        parsedItems = [];
      }
      const qtyByProductId = aggregateItemQuantities(parsedItems);

      // Restock items if cancelling a previously active order
      if (existing.status !== 'cancelled' && newStatus === 'cancelled') {
        const restockStmt = db.prepare(`
          UPDATE products
          SET stock_quantity = stock_quantity + ?,
              in_stock = 1,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `);
        for (const [productId, qty] of qtyByProductId.entries()) {
          restockStmt.run(qty, productId);
        }
      }

      // Re-deduct stock if reactivating a previously cancelled order
      if (existing.status === 'cancelled' && newStatus !== 'cancelled') {
        const getProdStmt = db.prepare('SELECT id, name, stock_quantity FROM products WHERE id = ?');
        const deductStmt = db.prepare(`
          UPDATE products
          SET stock_quantity = MAX(0, stock_quantity - ?),
              in_stock = CASE WHEN (stock_quantity - ?) <= 0 THEN 0 ELSE in_stock END,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `);
        for (const [productId, qty] of qtyByProductId.entries()) {
          const prod = getProdStmt.get(productId);
          if (prod) {
            deductStmt.run(qty, qty, productId);
          }
        }
      }

      db.prepare('UPDATE orders SET status = ? WHERE id = ?').run(newStatus, orderId);
      return true;
    });

    const updated = updateStatusTx(req.params.id, status);
    if (!updated) {
      return res.status(404).json({ error: 'Order not found' });
    }

    safeSyncSeedData();
    if (typeof db.syncDatabaseToPersistentStorage === 'function') {
      await db.syncDatabaseToPersistentStorage();
    }

    res.json({ message: 'Order status updated successfully', status });
  } catch (err) {
    console.error('Update order status error:', err);
    res.status(500).json({ error: 'Failed to update order status' });
  }
});

// Helper to restore stock for unshipped orders (pending, confirmed, processing)
function restoreUnshippedOrderStock(ordersList) {
  const restockableStatuses = new Set(['pending', 'confirmed', 'processing']);
  const restockStmt = db.prepare(`
    UPDATE products
    SET stock_quantity = stock_quantity + ?,
        in_stock = 1,
        updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `);

  for (const ord of ordersList) {
    if (!ord || !restockableStatuses.has(ord.status)) continue;
    let parsedItems = [];
    try {
      parsedItems = JSON.parse(ord.items || '[]');
    } catch {
      parsedItems = [];
    }
    const qtyByProductId = aggregateItemQuantities(parsedItems);
    for (const [productId, qty] of qtyByProductId.entries()) {
      restockStmt.run(qty, productId);
    }
  }
}

// DELETE /api/orders (Admin only) - Delete all customer orders, restore unshipped stock, and reset to zero
router.delete('/', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const deleteAllTx = db.transaction(() => {
      const existingOrders = db.prepare('SELECT id, status, items FROM orders').all();
      restoreUnshippedOrderStock(existingOrders);

      const deletedCount = db.prepare('DELETE FROM orders').run().changes;
      const seqExists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'").get();
      if (seqExists) {
        db.prepare("DELETE FROM sqlite_sequence WHERE name = 'orders'").run();
      }
      return deletedCount;
    });

    const deletedCount = deleteAllTx();

    safeSyncSeedData();
    if (typeof db.syncDatabaseToPersistentStorage === 'function') {
      await db.syncDatabaseToPersistentStorage();
    }

    res.json({
      message: 'All customer orders deleted, unshipped stock restored, and orders reset to zero.',
      deletedCount,
      remaining: 0
    });
  } catch (err) {
    console.error('Delete all orders error:', err);
    res.status(500).json({ error: 'Failed to delete all orders: ' + err.message });
  }
});

// DELETE /api/orders/:id (Admin only) - Delete a single customer order (restoring stock if unshipped)
router.delete('/:id', authenticate, requireRole('admin'), async (req, res) => {
  try {
    const deleteOneTx = db.transaction((orderId) => {
      const existing = db.prepare('SELECT id, status, items FROM orders WHERE id = ?').get(orderId);
      if (!existing) return 0;

      restoreUnshippedOrderStock([existing]);

      const result = db.prepare('DELETE FROM orders WHERE id = ?').run(orderId);
      if (result.changes > 0) {
        const remaining = db.prepare('SELECT COUNT(*) as count FROM orders').get().count;
        if (remaining === 0) {
          const seqExists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'").get();
          if (seqExists) {
            db.prepare("DELETE FROM sqlite_sequence WHERE name = 'orders'").run();
          }
        }
      }
      return result.changes;
    });

    const changes = deleteOneTx(req.params.id);
    if (changes === 0) {
      return res.status(404).json({ error: 'Order not found' });
    }

    safeSyncSeedData();
    if (typeof db.syncDatabaseToPersistentStorage === 'function') {
      await db.syncDatabaseToPersistentStorage();
    }

    res.json({ message: 'Order deleted successfully', deletedId: Number(req.params.id) });
  } catch (err) {
    console.error('Delete order error:', err);
    res.status(500).json({ error: 'Failed to delete order: ' + err.message });
  }
});

module.exports = router;
