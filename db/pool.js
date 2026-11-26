const { Pool } = require('pg');
require('dotenv').config();

// Neon (and most managed Postgres hosts) give you a single connection string —
// simplest to just use that if provided. Falls back to individual PG* vars.
const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: process.env.PGSSL_STRICT === 'true' },
      max: 10,
    statement_timeout: 20000,        // no single query may run longer than 20 s
    idle_in_transaction_session_timeout: 30000,
      idleTimeoutMillis: 30000
    })
  : new Pool({
      host: process.env.PGHOST,
      port: process.env.PGPORT || 5432,
      database: process.env.PGDATABASE,
      user: process.env.PGUSER,
      password: process.env.PGPASSWORD,
      ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: process.env.PGSSL_STRICT === 'true' } : false,
      max: 10,
    statement_timeout: 20000,        // no single query may run longer than 20 s
    idle_in_transaction_session_timeout: 30000,
      idleTimeoutMillis: 30000
    });

pool.on('error', (err) => {
  console.error('Unexpected error on idle Postgres client', err);
});

module.exports = pool;
