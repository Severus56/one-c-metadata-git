'use strict';
const manifest = require('../package.json');
if (!manifest.publisher || manifest.publisher === 'alpha-soft-local') {
  throw new Error('Перед публикацией зарегистрируйте Publisher ID и выполните npm run publisher:set -- <ID>.');
}
console.log(`Публикация: ${manifest.publisher}.${manifest.name}@${manifest.version}`);
