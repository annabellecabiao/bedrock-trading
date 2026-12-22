require('dotenv').config();
const db = require('./database');

const execute = process.argv.includes('--confirm');

async function main() {
  const orderCount = db.prepare('SELECT COUNT(*) as count FROM orders').get().count;
  const customerCount = db.prepare("SELECT COUNT(*) as count FROM users WHERE role != 'admin'").get().count;
  const adminCount = db.prepare("SELECT COUNT(*) as count FROM users WHERE role = 'admin'").get().count;

  console.log('Current database counts:');
  console.log(`  Orders:            ${orderCount}`);
  console.log(`  Customers (users): ${customerCount} (non-admin)`);
  console.log(`  Admin accounts:    ${adminCount} (will be preserved)`);

  if (!execute) {
    console.log('\nDry run only — no records were deleted.');
    console.log('Re-run with --confirm to permanently delete all orders and non-admin customer accounts:');
    console.log('  npm run reset:orders-customers -- --confirm');
    console.log('\nNote: On a live Azure Container App, use the Admin Portal reset button or call');
    console.log('POST /api/admin/reset-orders-customers with an admin Bearer token instead,');
    console.log('so the active in-container runtime database is cleared and synced immediately.');
    return;
  }

  const resetTx = db.transaction(() => {
    const deletedOrders = db.prepare('DELETE FROM orders').run().changes;
    const deletedCustomers = db.prepare("DELETE FROM users WHERE role != 'admin'").run().changes;

    const seqExists = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'").get();
    if (seqExists) {
      db.prepare("DELETE FROM sqlite_sequence WHERE name = 'orders'").run();
      const maxUserId = db.prepare('SELECT COALESCE(MAX(id), 0) as maxId FROM users').get().maxId;
      db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'users'").run(maxUserId);
    }

    return { deletedOrders, deletedCustomers };
  });

  const summary = resetTx();

  if (typeof db.syncDatabaseToPersistentStorage === 'function') {
    await db.syncDatabaseToPersistentStorage();
  }

  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
  } catch (e) {
    // ignore if journal mode is not WAL
  }
  db.close();

  console.log('\n✓ Reset completed:');
  console.log(`  Deleted orders:    ${summary.deletedOrders}`);
  console.log(`  Deleted customers: ${summary.deletedCustomers}`);
  console.log(`  Remaining admins:  ${adminCount}`);
}

main().catch(err => {
  console.error('Reset failed:', err.message);
  process.exit(1);
});
