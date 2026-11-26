# Zivanta Field Tracker — Backend API

Node/Express + PostgreSQL API for the doctor/chemist field tracker.
This version is set up for a **free, no-AWS stack** you can deploy from
Windows using just Git and a browser:

- **Database:** Neon (Postgres) — permanent free tier, no credit card
- **Backend hosting:** Render — permanent free tier (sleeps after 15 min idle, ~30-60s cold start)
- **Photo storage:** Cloudinary — free tier, simpler than S3
- **Frontend hosting:** Netlify (see the PWA project's README)

## 1. Install prerequisites on Windows
- [Git for Windows](https://git-scm.com/download/win)
- [Node.js LTS](https://nodejs.org) (includes npm)
- A free [GitHub](https://github.com) account

## 2. Create a Neon database
1. Sign up at [neon.tech](https://neon.tech) (free, no card).
2. Create a project → it gives you a **connection string** immediately, e.g.:
   `postgresql://user:pass@ep-xxxx.region.aws.neon.tech/dbname?sslmode=require`
3. Copy that whole string — you'll paste it into `.env` as `DATABASE_URL`.
4. Open the Neon web SQL editor (or connect with `psql` from your laptop) and run the contents of `db/schema.sql`.
   - Neon supports the `cube`, `earthdistance`, and `pg_trgm` extensions used in the schema — the `CREATE EXTENSION` lines will work as-is.

## 3. Create a Cloudinary account (for photos)
1. Sign up at [cloudinary.com](https://cloudinary.com) (free tier).
2. On your dashboard, copy **Cloud name**, **API Key**, **API Secret**.

## 4. Test locally on your laptop first
```powershell
cd zivanta-tracker-api
npm install
copy .env.example .env
# edit .env in Notepad: paste your Neon DATABASE_URL, Cloudinary keys, and a JWT_SECRET
npm start
```
Visit `http://localhost:4000/api/health` — should return `{"status":"ok"}`.

## 5. Create your first admin login
```powershell
node -e "console.log(require('bcryptjs').hashSync('yourPassword123', 10))"
```
Copy the hash it prints, then run this in the Neon SQL editor:
```sql
INSERT INTO users (username, password_hash, full_name, role)
VALUES ('ravi.admin', '<paste hash here>', 'Ravi', 'admin');
```
From then on, use `POST /api/auth/login` to get a token, then
`POST /api/auth/users` (as admin) to create each MR's login — no
self-signup, exactly as you wanted.

## 6. Push to GitHub
```powershell
git init
git add .
git commit -m "Zivanta tracker API"
```
Create a new empty repo on GitHub (private is fine), then follow the
"…or push an existing repository" instructions it shows you.

## 7. Deploy on Render
1. Sign up at [render.com](https://render.com) with your GitHub account.
2. **New → Web Service** → pick your repo.
3. Runtime: Node. Build command: `npm install`. Start command: `npm start`.
4. Instance type: **Free**.
5. Under **Environment**, add every variable from your `.env` (DATABASE_URL, JWT_SECRET, JWT_EXPIRES_IN, CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET). Don't set PORT — Render sets it automatically.
6. Deploy. Render gives you a URL like `https://zivanta-tracker-api.onrender.com` — this is your `API_BASE` for the frontend.
7. Every future `git push` to this repo auto-redeploys.

## 8. About the free-tier cold start
Render's free web services sleep after 15 minutes with no requests, and
the next request takes 30-60 seconds to wake it up. For an internal MR
tool that's a minor "app feels slow this one time" moment, not a
blocker. If it ever bothers your team, Render's cheapest paid tier
($7/month) removes the sleep entirely — that's the one place you might
eventually spend money, and only if you choose to.

## Reverse geocoding (auto-fill city/locality on add)

When adding a new doctor or chemist, city/locality/sub-locality now
auto-fill from the lat/lng the MR captured (GPS, or manually typed coordinates). This uses **OpenStreetMap's free Nominatim
service** — not Google's Geocoding API — specifically to avoid adding a
second billed Google dependency for something that fires on every single
add. No setup required; it works out of the box. Results are cached
indefinitely per ~1.1km grid cell both for speed and to stay well within
Nominatim's shared-service usage policy (they ask for roughly 1
request/second, max).

If you'd rather use Google's Geocoding API for more consistent Indian
locality naming, that would mean swapping the implementation in
`routes/geocode.js` — not currently built in as an option, since it
would add cost to a feature that fires constantly.

## Clusters and assigning them to MRs

`clusters` ships with five starter rows (Karadi, Viman Nagar, Chandan
Nagar, Kothrud, Camp) — rename or add more directly in the database for
now (no admin-portal screen for this yet, same gap as adding MR logins).
By default every MR sees every active cluster at Start Day. To restrict
a specific MR to a subset, insert rows into `mr_cluster_assignments`
(`user_id`, `cluster_id`) — once any row exists for a user, they only see
their assigned clusters, not the full list.

## Security fix: deletion is now admin-only

`DELETE /api/doctors/:id` and `DELETE /api/chemists/:id` previously had no
role check at all — any logged-in MR could delete a record via the API,
even though no delete button existed in the app's UI. Both are now
restricted to `role: 'admin'`. MRs instead get a "🚩 Flag as invalid"
button that sets `flagged_invalid`/`flag_reason` without touching the
record otherwise; an admin reviews flagged items in the admin portal's
"Flagged for Review" panel and either deletes or dismisses the flag.

## Commission payments

A separate, structured ledger from the regular visit/comment feed —
`doctor_commission_payments` — records actual money paid to a doctor:
amount, date, optional evidence (photo or PDF, via the same `/api/upload`
endpoint used for selfies, now accepting PDFs too), and notes. Deleting a
logged payment is admin-only, same reasoning as record deletion above —
it's a financial record, not something an MR should be able to erase.

## v2.0.0 changes — rating, priority removal, samples/gifts, stock sold, billing category

- **`seriousness_rating` renamed to `rating`** on doctors; the same `rating`
  (1-5) now also exists on chemists.
- **`priority` (A/B/C) removed entirely** from doctors and chemists — map
  pin size and emphasis now come from `rating` instead.
- **Chemists**: new `billing_category` (`own` / `distributor` / `hybrid`).
- **Visits now have a `category`**: `visit` (default, unchanged — selfie +
  location mandatory), `samples` (same requirement, but `comment_text` is
  auto-generated from products+quantities rather than freely typed), or
  `gift` (only a photo is required — any photo, gallery is fine — no
  selfie, no location).
- **`doctor_rx_status_at_time`**: every visit snapshots the doctor's
  RX/Non-RX status at the moment it was logged, so the feed can show, in
  hindsight, how many visits happened while a doctor was still a target
  before converting — this doesn't change if the doctor's status later
  changes, deliberately.
- **Chemist stock**: new `sold` entry type (alongside `supply` and
  `check`) — reduces `quantity_available`, leaves `quantity_supplied_total`
  untouched, the inverse of `supply`.
- **Commission payments are now admin-only** — both viewing and adding.
  Previously any MR could see/log them; this is "doctor activity" data
  meant for admin/super-user eyes only, enforced server-side.
- **Start Day clusters are now optional** — `cluster_ids` can be omitted
  or empty; only `lat`/`lng` are still required.

## No Google APIs
The server makes no calls to any Google API, so there is no Google bill. "Navigate" and
"View location" are ordinary links that open the Google Maps app on the phone. Address
auto-fill uses free OpenStreetMap Nominatim; map tiles are OpenStreetMap.

## API summary
- `POST /api/auth/login` — get JWT
- `POST /api/auth/users` (admin) — create MR login
- `GET/POST/PUT/DELETE /api/doctors` — CRUD + `?q=&city=&locality=&priority=&rx_status=&core_status=`
- `GET/POST/PUT/DELETE /api/chemists` — same pattern
- `GET/POST/DELETE /api/visits?entity_type=doctor&entity_id=..` — the comment feed. **As of v1.3.0, POST requires `lat`, `lng`, and `photo_url` (a verification selfie) on every visit — the API rejects the request with a 400 if any are missing.** `is_first_visit` is auto-detected server-side, not client-supplied.
- `GET /api/nearby?lat=&lng=&radius_km=&type=doctor|chemist|both&q=&limit=` — everything within `radius_km` (default 3, max 25) of a point, nearest first, each row with `distance_m`. Returns up to `limit` rows per type (default 500, max 1000) and sets `truncated: true` if more matched. Only doctors/chemists that have `lat`/`lng` saved can appear.
- `POST /api/upload` — multipart photo upload, returns Cloudinary URL
- `GET/POST/PUT /api/products` — the SKU catalog (name, range, unit)
- `POST /api/links/doctor-chemist` — link a doctor and chemist
- `POST /api/links/doctor-chemist-product` — attach a specific product to that link
- `DELETE /api/links/doctor-chemist-product/:id` / `DELETE /api/links/doctor-chemist/:doctor_id/:chemist_id`
- `GET /api/chemists/:id/stock` — current stock snapshot per product
- `GET /api/chemists/:id/stock/log?product_id=` — full stock history
- `POST /api/chemists/:id/stock` — log a `supply` (delivered new stock, adds to running total) or `check` (counted shelf stock, doesn't add to total)
- `GET /api/visits/:id/replies` / `POST /api/visits/:id/replies` — the admin↔MR reply thread on a specific visit
- `GET /api/admin/mrs` (admin only) — list all MR/admin accounts for filter dropdowns
- `GET /api/admin/daily-activity?date=&user_id=&entity_type=&q=` (admin only) — merged, filterable timeline of every visit + stock entry logged on a given day
- `GET /api/geocode/reverse?lat=&lng=` — returns `{ city, locality, sub_locality }` for a coordinate, via free OpenStreetMap Nominatim with indefinite caching. No API key needed.
- `GET /api/clusters` — clusters the logged-in MR can pick from at Start Day (their assigned subset, or every active cluster if none assigned).
- `GET /api/workday/today` — today's Start/End Day status for the logged-in MR: `not_started`, `open` (with clusters + start time/location), or `closed` (with end time/location too).
- `POST /api/workday/start` `{ cluster_ids: [1,2], lat, lng }` — starts today's work day. 409 if already started or already closed today.
- `POST /api/workday/end` `{ lat, lng }` — ends today's work day. 409 if never started or already closed.
- `GET /api/doctors` and `GET /api/chemists` now accept `visited_today=true` — scopes results to only what the logged-in MR has visited today. This is what the home page uses by default; a search query omits it to search everyone.
- `POST /api/doctors/:id/flag` / `POST /api/chemists/:id/flag` `{ reason }` — any MR can flag a record as invalid. `POST .../unflag` (admin only) clears it.
- `GET /api/admin/flagged` (admin only) — merged, newest-first queue of every flagged doctor/chemist, for the admin portal's moderation panel.
- `GET /api/doctors/:id/commission-payments` / `POST .../commission-payments` `{ amount, payment_date, evidence_url?, evidence_type?, notes? }` — the commission payment ledger. **As of v2.0.0, both are admin-only**, not just delete.
- `POST /api/visits` now accepts `category` (`visit` | `samples` | `gift`) — `gift` relaxes the location requirement, needing only `photo_url`.
- `POST /api/chemists/:id/stock` `entry_type` now also accepts `'sold'`, alongside `supply` and `check`.

## Cost reality check
Everything above is free indefinitely under normal field-team usage —
no 12-month clock, no surprise bill. The only paths to a bill are:
1. You outgrow Neon's 0.5GB storage or 100 compute-hrs/month (unlikely for a team this size for a long while), or
2. You decide the Render cold start is annoying enough to pay $7/month to remove it.

Both are optional upgrades you'd choose, not something that happens to you.
