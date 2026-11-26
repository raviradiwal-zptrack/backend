#!/usr/bin/env node
/*
 * Copies every photo / PDF from your OLD Cloudinary account to your NEW one, then rewrites the links in the database.
 *
 * Run it AFTER the database has been copied to the new Neon project, from the backend folder, with a .env that points at the NEW
 * database and the NEW Cloudinary account:
 *
 *   set OLD_CLOUD_NAME=your_old_cloud_name          (PowerShell:  $env:OLD_CLOUD_NAME = "your_old_cloud_name")
 *   node scripts/migrate-photos.js                  -> DRY RUN: counts what would be copied, changes nothing
 *   node scripts/migrate-photos.js --apply          -> copies the photos and updates the links
 *
 *  - The new account fetches each photo straight from its old public link (nothing is downloaded to your PC).
 *  - Each photo keeps its folder and file name (public id), so it is the same picture at a new address.
 *  - Only links that point at the OLD account are touched. Everything else in the database is left alone.
 *  - Safe to run again: links that were already switched are not touched, and a photo already copied is not copied twice.
 *  - If a photo fails after 3 tries its link is left as it was (still pointing at the old account) and it is listed at the end.
 */
const { publicIdFromUrl } = require('../utils/cloudinary');

const safeName = (s) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Every text column whose name ends in _url (photo_url, evidence_url, doctor_photo_url, ...). Found automatically, so a column added
// in a later version is covered too.
async function findUrlColumns(pool) {
  const { rows } = await pool.query(
    `SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND data_type IN ('text', 'character varying') AND column_name LIKE '%\\_url' ESCAPE '\\'
      ORDER BY table_name, column_name`);
  return rows.filter(r => safeName(r.table_name) && safeName(r.column_name));
}

// Which photos are in the database, and where each one is used.
async function planMigration(pool, oldCloud) {
  const prefix = `https://res.cloudinary.com/${oldCloud}/`;
  const byUrl = new Map(), perColumn = [];
  for (const { table_name: t, column_name: c } of await findUrlColumns(pool)) {
    const { rows } = await pool.query(`SELECT DISTINCT "${c}" AS url FROM "${t}" WHERE "${c}" LIKE $1`, [prefix.replace(/[%_\\]/g, m => '\\' + m) + '%']);
    const urls = rows.map(r => r.url).filter(u => typeof u === 'string' && u.startsWith(prefix));
    if (urls.length) perColumn.push({ table: t, column: c, count: urls.length });
    for (const url of urls) {
      const parsed = publicIdFromUrl(url);
      if (!byUrl.has(url)) byUrl.set(url, { url, parsed, targets: [] });
      byUrl.get(url).targets.push({ table: t, column: c });
    }
  }
  return { items: [...byUrl.values()], perColumn };
}

async function uploadWithRetry(uploader, item, log, tries = 3) {
  let last;
  for (let n = 1; n <= tries; n++) {
    try {
      // public_id keeps the folder and the name; overwrite:false means a photo already copied by an earlier run is simply reused
      return await uploader.upload(item.url, { public_id: item.parsed.publicId, resource_type: item.parsed.resourceType, overwrite: false, unique_filename: false, use_filename: false });
    } catch (err) {
      last = err;
      if (n < tries) { log(`  retry ${n}/${tries - 1}: ${(err && (err.message || (err.error && err.error.message))) || err}`); await sleep(500 * n); }
    }
  }
  throw last;
}

/**
 * migrate({ pool, uploader, oldCloud, newCloud, apply, concurrency, log })
 * returns { found, copied, rowsUpdated, failed: [{ url, error }], skipped }
 */
async function migrate({ pool, uploader, oldCloud, newCloud, apply = false, concurrency = 4, log = console.log }) {
  if (!oldCloud) throw new Error('Set OLD_CLOUD_NAME to the cloud name of your OLD Cloudinary account.');
  if (newCloud && oldCloud === newCloud) throw new Error('OLD_CLOUD_NAME and CLOUDINARY_CLOUD_NAME are the same — .env must hold the NEW Cloudinary account.');
  const { items, perColumn } = await planMigration(pool, oldCloud);
  const result = { found: items.length, copied: 0, rowsUpdated: 0, failed: [], skipped: 0 };
  log(`Photos / files that still point at "${oldCloud}": ${items.length}`);
  perColumn.forEach(p => log(`  ${p.table}.${p.column}: ${p.count}`));
  const types = items.reduce((a, i) => { const t = i.parsed ? i.parsed.resourceType : 'unreadable'; a[t] = (a[t] || 0) + 1; return a; }, {});
  log(`  by type: ${JSON.stringify(types)}`);
  if (!apply) { log('\nDRY RUN — nothing was copied or changed. Run again with --apply to do it.'); return result; }

  let next = 0, done = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++];
      if (!item.parsed) { result.failed.push({ url: item.url, error: 'Not a Cloudinary link this tool can read' }); continue; }
      try {
        const res = await uploadWithRetry(uploader, item, log);
        if (!res || !res.secure_url) throw new Error('Cloudinary did not return a new link');
        for (const t of item.targets) {
          const u = await pool.query(`UPDATE "${t.table}" SET "${t.column}" = $1 WHERE "${t.column}" = $2`, [res.secure_url, item.url]);
          result.rowsUpdated += u.rowCount || 0;
        }
        result.copied++;
      } catch (err) {
        result.failed.push({ url: item.url, error: String((err && (err.message || (err.error && err.error.message))) || err) });
      }
      if (++done % 25 === 0 || done === items.length) log(`  ${done} / ${items.length} done`);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  log(`\nCopied: ${result.copied}   Database rows updated: ${result.rowsUpdated}   Failed: ${result.failed.length}`);
  result.failed.forEach(f => log(`  FAILED ${f.url}\n         ${f.error}`));
  if (result.failed.length) log('\nThe failed ones still point at the OLD account. Fix the cause (see the message), then run the tool again — it only retries what is left.');
  return result;
}

// Quick check that the old photos can be fetched by the new account (they must be public). Tries a few samples.
async function checkReachable(items, fetchImpl, log, sample = 5) {
  let bad = 0;
  for (const item of items.slice(0, sample)) {
    try { const r = await fetchImpl(item.url, { method: 'HEAD' }); if (!r.ok) { bad++; log(`  NOT reachable (${r.status}): ${item.url}`); } }
    catch (e) { bad++; log(`  NOT reachable (${e.message}): ${item.url}`); }
  }
  log(bad ? `\n${bad} of ${Math.min(sample, items.length)} sample photos could not be fetched from the old account — keep the OLD account active and check its settings.` : `Sample check: ${Math.min(sample, items.length)} of ${Math.min(sample, items.length)} old photos are reachable.`);
}

async function main() {
  require('dotenv').config();
  const apply = process.argv.includes('--apply');
  const oldCloud = process.env.OLD_CLOUD_NAME, newCloud = process.env.CLOUDINARY_CLOUD_NAME;
  const pool = require('../db/pool');
  const { cloudinary } = require('../utils/cloudinary');
  try {
    const dbHost = (() => { try { return new URL(process.env.DATABASE_URL).host; } catch (e) { return `${process.env.PGHOST || '(unknown)'}`; } })();
    console.log(`Database:   ${dbHost}      <- this must be your NEW database`);
    console.log(`Old cloud:  ${oldCloud || '(OLD_CLOUD_NAME not set)'}`);
    console.log(`New cloud:  ${newCloud || '(CLOUDINARY_CLOUD_NAME not set)'}      <- this must be your NEW Cloudinary account\n`);
    if (!apply && typeof fetch === 'function' && oldCloud) {
      const plan = await planMigration(pool, oldCloud);
      await checkReachable(plan.items, fetch, console.log);
      console.log('');
    }
    const r = await migrate({ pool, uploader: cloudinary.uploader, oldCloud, newCloud, apply });
    process.exitCode = r.failed.length ? 1 : 0;
  } catch (err) {
    console.error('\nStopped: ' + (err.message || err));
    process.exitCode = 1;
  } finally {
    if (pool.end) await pool.end().catch(() => {});
  }
}

module.exports = { migrate, planMigration, findUrlColumns, uploadWithRetry, checkReachable };
if (require.main === module) main();
