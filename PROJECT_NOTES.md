# Project Notes & Cross-Computer Handover — Bedrock Consumer Goods Trading

> **For Antigravity / AI Assistants:** Read this file when starting a session on a new computer (Desktop or Laptop) to restore full project context. Before switching computers, update the **Recent Work Log** and **Next Steps** sections so the other computer can pick up seamlessly after `git pull`.

---

## 1. Live Production Setup (Active)

- **Repository:** `https://github.com/annabellecabiao/bedrock-trading` (branch: `main`)
- **Live Storefront:** `https://www.bedrockgoodstrading.com`
- **Live Admin Portal:** `https://www.bedrockgoodstrading.com/admin.html`
- **Health Check:** `https://www.bedrockgoodstrading.com/health`
- **Hosting Provider:** **Railway** (`railway.com`) — Hobby Plan (\$5/month, shared usage across projects)
  - Auto-deploys from GitHub `main` using `Dockerfile` on port `8080`.
  - **Persistent Volume:** Mounted at `/app/data` (`DB_PATH=/app/data/bedrock.db`).
  - `db/database.js` automatically detects Railway (`RAILWAY_ENVIRONMENT` / `RAILWAY_VOLUME_MOUNT_PATH`) and writes SQLite directly to `/app/data/bedrock.db` on native SSD storage.
- **Domain Registrar:** **Namecheap** (`bedrockgoodstrading.com`, BasicDNS)
  - `CNAME` `www` → `yps7fu0v.up.railway.app`
  - `TXT` `_railway-verify.www` → Railway domain verification token *(SSL active / green checkmark)*
  - `URL Redirect (301)` `@` → `https://www.bedrockgoodstrading.com`
- **Previous Azure Setup (Paused):**
  - Azure Free Trial expired; `.github/workflows/azure-deploy.yml` is switched to manual trigger only (`workflow_dispatch`) so pushes don't trigger failing Azure jobs.

---

## 2. Everyday Multi-Computer Workflow (Desktop ↔ Laptop)

- **Always pull first when switching computers:**
  ```bash
  git pull origin main
  ```
- **Push changes to update GitHub + Live Railway Website:**
  ```bash
  git add .
  git commit -m "Describe your change"
  git push origin main
  ```
- **Update Local Docker (`http://localhost:8080`) on the current computer:**
  ```bash
  docker compose up -d --build
  ```
- **Database Note:** `data/bedrock.db` is ignored by Git (`.gitignore`). Local `localhost:8080` on each computer has its own separate SQLite database, while `https://www.bedrockgoodstrading.com` uses Railway's persistent `/app/data/bedrock.db`.

---

## 3. Completed Features & Fixes Log (Up to Dec 28, 2026)

- **Admin Portal Security:**
  - Added **🔑 Password** button and modal in `admin.html` + `POST /api/auth/change-password` in `routes/auth.js`.
- **Customer Orders Management:**
  - Added individual **`Delete`** button per order (`DELETE /api/orders/:id`) and **`🗑️ Delete All Orders`** button (`DELETE /api/orders`) in `admin.html` and `routes/orders.js`.
  - Added **Editable Unpaid Orders Before Payment** (`GET /api/orders/:id`, `PUT /api/orders/:id`) accessible from **Customers → Dossier → Customer Order History (`✏️ Edit Order`)** and the **Orders tab (`✏️ Edit`)**.
  - Locked edits automatically once an order is no longer `pending` (paid/confirmed/shipped/delivered/cancelled).
  - Set the Add Item dropdown default to **`Select Item`** and default quantity to **`0`** in the Edit Order modal.
- **Automatic Inventory Stock Sync:**
  - `POST /api/orders` automatically validates stock and deducts `stock_quantity` on checkout (flipping `in_stock = 0` at `0` units).
  - `PUT /api/orders/:id` automatically reconciles stock deltas (deducting additions, restoring reductions/removals).
  - `PATCH /api/orders/:id/status` restores stock when cancelling an order (and re-deducts if un-cancelled).
  - `DELETE /api/orders/:id` and `DELETE /api/orders` restore stock for unshipped orders (`pending`, `confirmed`, `processing`) without double-restocking `cancelled` orders.
  - Updated `db/database.js` startup sync so out-of-stock products (`stock_quantity <= 0`) stay `in_stock = 0`.
  - Fixed checkout cart-clear bug (`Cannot read properties of null (reading 'style')`) in `index.html` (`EMPTY_CART_HTML` template in `updateCartUI()`).
- **Product Catalog Updates:**
  - Fixed `Marqués de Cáceres Gran Reserva 2019` (`w7`) image path to `images/Marqués_de_Cáceres_Gran_Reserva_2019.jpg`.
  - Updated `BR-O3` (`o3`) to **BUENSALUD AOVE Picual 750ml Plastic Bottle**, price **₱720**, updated description, and image `images/AOVE_BUENSALUD_PICUAL-VARIETY_750ml_PLASTIC_BOTTLE.jpeg`.
- **Reports & Mobile Responsive Fixes:**
  - Fixed Print Preview in `admin.html`: scoped responsive `@media` queries to `screen`, moved `@page` to top level, hid `#adminMobileHeader` & `.report-screen-header` during print (including `beforeprint` safeguard), and removed emoji icons from report section headings.
  - Fixed mobile navigation dropdown in `admin.html` (changed `#adminMobileDropdownMenu` to a compact, in-flow collapsible panel so it no longer overlaps the top of the dashboard) and `index.css` (compact dropdown anchored below the navbar).

---

## 4. Upcoming / Planned Projects (Not Yet Built)

1. **Non-Profit Organization Website** (separate GitHub repo)
2. **Parish Church Website** (separate GitHub repo)

- **Hosting / Domain Strategy Discussed:**
  - Static informational sites can be hosted for **\$0/month** on **Cloudflare Pages** (`.pages.dev`) or **GitHub Pages** (`.github.io`).
  - Full-stack sites (with backend/database/admin portal) can be added as **New Projects** under the existing **Railway \$5/month Hobby plan** (shared usage credits).
  - Custom `.org` domains can be purchased later (~$10/year each via Cloudflare Registrar or Namecheap).

---

## 5. Next Steps / Notes for Next Session

- Push `PROJECT_NOTES.md` (and latest `db/seed-data.js` `.jpeg` fix) from this computer, then `git pull origin main` on laptop.
- When ready, start building the **Non-Profit Organization** or **Parish Church** website in its own workspace/repository.
