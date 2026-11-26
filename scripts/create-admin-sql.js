// Prints the SQL that creates your FIRST admin login. Run it once, paste the
// output into the Neon SQL Editor. Every other user is added later from the
// admin portal's Users screen.
//
//   node scripts/create-admin-sql.js 'ravi.admin' 'Ravi Adiwal' 'YourStrongPassword'
//
// (Use single quotes in PowerShell so characters like $ are kept as typed.
//  Avoid a single quote inside the password.)
const bcrypt = require('bcryptjs');

const [username, fullName, password] = process.argv.slice(2);
const usage = "Usage: node scripts/create-admin-sql.js 'username' 'Full Name' 'Password'";

if (!username || !fullName || !password) { console.error(usage); process.exit(1); }
if (!/^[A-Za-z0-9._-]{3,50}$/.test(username)) {
  console.error('Username must be 3-50 characters: letters, numbers, dot, dash or underscore.'); process.exit(1);
}
if (password.length < 8) { console.error('Password must be at least 8 characters.'); process.exit(1); }

const q = (s) => s.replace(/'/g, "''");
const hash = bcrypt.hashSync(password, 10);
console.log(`INSERT INTO users (username, password_hash, full_name, role)\nVALUES ('${q(username)}', '${hash}', '${q(fullName)}', 'admin');`);
