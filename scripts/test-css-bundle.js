// Regression test: the Inter @import must be the first statement of the
// CSS bundle. app.js concatenates public/css/modules/*.css in sorted
// order and serves that as /css/app.css; an @import placed after any
// other rule (it sat after the :root block in 01-base-layout.css) is
// invalid CSS and browsers silently drop it, so Inter never loaded and
// the panel fell back to system fonts.
// Exits non-zero on failure so CI actually gates on it.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const dir = path.join(__dirname, '..', 'public', 'css', 'modules');
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.css')).sort();
assert(files.length > 0, 'no CSS modules found');
const bundle = files.map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');

// Strip comments, then the first statement must be the font @import and
// no other @import may appear later in the bundle.
const stripped = bundle.replace(/\/\*[\s\S]*?\*\//g, '').trimStart();
assert(
  stripped.startsWith("@import url('https://fonts.googleapis.com/css2?family=Inter"),
  'Inter @import is not the first statement of the CSS bundle; browsers will drop it'
);
const imports = stripped.match(/@import\b/g) || [];
assert.strictEqual(imports.length, 1, `expected exactly 1 @import in bundle, found ${imports.length}`);

console.log('test-css-bundle: OK (Inter @import leads the bundle, no stray @import)');
