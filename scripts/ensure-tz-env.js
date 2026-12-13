// Ensure .env has a TZ key (default Asia/Jakarta) without touching any
// other existing values. The short label (WIB/WITA/WIT) is derived from
// TZ at runtime, so there is no label key to maintain.
const fs = require('fs');
const path = require('path');

const envPath = path.join(__dirname, '..', '.env');
if (!fs.existsSync(envPath)) {
  console.error('No .env found. Run `node generate-secret.js` first.');
  process.exit(1);
}

let content = fs.readFileSync(envPath, 'utf8');
if (/^TZ=/m.test(content)) {
  console.log('✓ TZ already present in .env');
} else {
  if (!content.endsWith('\n')) content += '\n';
  content += 'TZ=Asia/Jakarta\n';
  fs.writeFileSync(envPath, content);
  console.log('✓ Added missing TZ to .env');
}
