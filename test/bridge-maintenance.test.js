'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs/promises');
const { registerBridgeMaintenance } = require('../src/bridge-maintenance');
const { apply } = require('../scripts/platform-editor-bridge');

test('bridge maintenance restores a compatible update and offers reload without reloading automatically', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'one-c-bridge-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const original = `var vscode777 = __toESM(require("vscode"));
var panels2 = /* @__PURE__ */ new Map();
function trackOpenPanel(kind, target, panel2) {
  const key = keyOf(kind, target);
  panels2.set(key, panel2);
}
function trackOpenContentPanel(kind, target, panel2, retarget) {
  let file = target;
  file = path999.join(move.to, inside);
    panels2.set(keyOf(kind, file), panel2);
}
function createExtensionApi(registration) { return { getMcpWindow: () => registration.windowId() }; }
`;
  async function version(number, source) {
    const extensionPath = path.join(root, number);
    await fs.mkdir(path.join(extensionPath, 'out'), { recursive: true });
    const packageJSON = { name: '1c-platform-tools', publisher: 'yellow-hammer', version: number };
    await fs.writeFile(path.join(extensionPath, 'package.json'), JSON.stringify(packageJSON));
    await fs.writeFile(path.join(extensionPath, 'out/extension.js'), source);
    return { extensionPath, packageJSON, exports: {} };
  }
  let extension = await version('0.9.41', original);
  let changed;
  const states = [];
  const commands = [];
  const prompts = [];
  const context = { subscriptions: [] };
  const vscode = {
    extensions: { getExtension: () => extension, onDidChange: fn => { changed = fn; return { dispose() {} }; } },
    window: { showInformationMessage: async message => { prompts.push(message); return undefined; } },
    commands: { executeCommand: async command => { commands.push(command); } }
  };
  registerBridgeMaintenance(vscode, context, { appendLine() {} }, state => states.push(state));
  t.after(() => context.subscriptions.forEach(sub => sub.dispose()));
  async function waitFor(count) {
    for (let i = 0; i < 80 && states.length < count; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(states.length, count);
  }
  await waitFor(1);
  assert.equal(states[0].kind, 'reload');
  const bundle = path.join(extension.extensionPath, 'out/extension.js');
  assert.match(await fs.readFile(bundle, 'utf8'), /new vscode777.EventEmitter/);
  assert.match(await fs.readFile(bundle, 'utf8'), /oneCGitPanelTargets.set/);
  assert.equal(await fs.readFile(`${bundle}.before-one-c-git-bridge`, 'utf8'), original);
  assert.equal(await apply(extension.extensionPath), 'Bridge already installed.');
  assert.equal(commands.length, 0);
  extension = await version('0.9.42', original);
  changed();
  await waitFor(2);
  assert.equal(states[1].kind, 'reload');
  assert.equal(prompts.length, 2);
  // An incompatible update is left byte-for-byte unchanged and is explained.
  extension = await version('0.9.43', 'const different = true;');
  changed();
  await waitFor(3);
  assert.equal(states[2].kind, 'unsupported');
  assert.equal(await fs.readFile(path.join(extension.extensionPath, 'out/extension.js'), 'utf8'), 'const different = true;');
  // A future official API is preferred without touching the vendor bundle.
  extension = await version('1.0.0', 'const official = true;');
  extension.exports.getActiveMetadataUri = () => undefined;
  changed();
  await waitFor(4);
  assert.equal(states[3].kind, 'ready');
  assert.equal(await fs.readFile(path.join(extension.extensionPath, 'out/extension.js'), 'utf8'), 'const official = true;');
});
