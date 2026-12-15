'use strict';
const esbuild = require('esbuild');
const fs = require('node:fs/promises');
const path = require('node:path');
(async () => {
  const options = { bundle: true, platform: 'node', target: 'node22', format: 'cjs', legalComments: 'eof', logLevel: 'info', metafile: true };
  const extension = await esbuild.build({ ...options, entryPoints: ['src/extension.js'], outfile: 'dist/extension.js', external: ['vscode'] });
  const server = await esbuild.build({ ...options, entryPoints: ['src/mcp-server.js'], outfile: 'dist/mcp-server.js' });
  const packages = new Set([...Object.keys(extension.metafile.inputs), ...Object.keys(server.metafile.inputs)].map(file => file.match(/^(node_modules\/(?:@[^/]+\/)?[^/]+)/)?.[1]).filter(Boolean));
  const notices = ['Third-party components bundled in 1C: Git MCP.\n'];
  for (const directory of [...packages].sort()) {
    const pkg = JSON.parse(await fs.readFile(path.join(directory, 'package.json'), 'utf8'));
    const files = await fs.readdir(directory);
    const license = files.find(file => /^licen[cs]e(?:\.(?:md|txt))?$/i.test(file));
    notices.push(`\n--- ${pkg.name} ${pkg.version} (${pkg.license || 'see package'}) ---\n${license ? await fs.readFile(path.join(directory, license), 'utf8') : 'License information: ' + JSON.stringify(pkg.repository || pkg.homepage || '')}\n`);
  }
  await fs.writeFile('dist/THIRD_PARTY_NOTICES.txt', notices.join('\n'));
})().catch(error => { console.error(error); process.exitCode = 1; });
