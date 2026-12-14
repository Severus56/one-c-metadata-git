'use strict';
const fs = require('node:fs');
const path = require('node:path');
const publisher = process.argv[2];
if (!publisher || !/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(publisher) || publisher === 'alpha-soft-local') {
  throw new Error('Использование: npm run publisher:set -- <зарегистрированный Publisher ID>');
}
const root = path.join(__dirname, '..');
const file = path.join(root, 'package.json');
const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
manifest.publisher = publisher;
fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + '\n');
console.log(`Publisher ID: ${publisher}. Его принадлежность проверяется в Visual Studio Marketplace.`);
