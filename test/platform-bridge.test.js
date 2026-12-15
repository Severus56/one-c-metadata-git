'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { patchPlatformSource } = require('../scripts/platform-editor-bridge');

const fixture = `
var panels2 = /* @__PURE__ */ new Map();
function keyOf(kind, target) { return kind + ' ' + target.toLowerCase(); }
function trackOpenPanel(kind, target, panel2) {
  const key = keyOf(kind, target);
  panels2.set(key, panel2);
  panel2.onDidDispose(() => panels2.delete(key));
}
function trackOpenContentPanel(kind, target, panel2, retarget) {
  let file = target;
  panels2.set(keyOf(kind, file), panel2);
  return move => {
    const inside = '';
    panels2.delete(keyOf(kind, file));
    file = path132.join(move.to, inside);
    panels2.set(keyOf(kind, file), panel2);
    retarget(file);
  };
}
function createExtensionApi(registration) {
  return { getMcpWindow: () => registration.windowId() };
}`;

test('bridge follows active panel by exact file, handles rename and disposal, preserves original API', () => {
  class Emitter {
    constructor() { this.listeners = new Set(); this.event = fn => { this.listeners.add(fn); return { dispose: () => this.listeners.delete(fn) }; }; }
    fire() { this.listeners.forEach(fn => fn()); }
  }
  const scope = { vscode106: { EventEmitter: Emitter, Uri: { file: fsPath => ({ fsPath }) } }, path132: require('node:path') };
  const patched = patchPlatformSource(fixture);
  assert.equal(patchPlatformSource(patched), patched);
  vm.runInNewContext(patched, scope);
  const api = scope.createExtensionApi({ windowId: () => 42 });
  assert.equal(api.getMcpWindow(), 42);
  let events = 0;
  api.onDidChangeActiveMetadataUri(() => events++);
  const makePanel = () => {
    const state = new Emitter(); const disposal = new Emitter();
    return { title: 'Справочник: Общий', active: false, onDidChangeViewState: state.event, onDidDispose: disposal.event,
      activate(active) { this.active = active; state.fire(); }, dispose() { disposal.fire(); } };
  };
  const a = makePanel(); const b = makePanel();
  scope.trackOpenPanel('objectProperties', '/workspace/A/Object.mdo', a);
  scope.trackOpenPanel('objectProperties', '/workspace/B/Object.mdo', b);
  a.activate(true);
  assert.equal(api.getActiveMetadataUri().fsPath, '/workspace/A/Object.mdo');
  a.activate(false); b.activate(true);
  assert.equal(api.getActiveMetadataUri().fsPath, '/workspace/B/Object.mdo');
  b.dispose();
  assert.equal(api.getActiveMetadataUri(), undefined);
  assert.ok(events >= 6);
  const c = makePanel();
  const rename = scope.trackOpenContentPanel('form', '/workspace/A/Form.xml', c, () => {});
  c.activate(true);
  rename({ to: '/workspace/A/Renamed.xml' });
  assert.equal(api.getActiveMetadataUri().fsPath, require('node:path').join('/workspace/A/Renamed.xml'));
});

test('bridge refuses changed/ambiguous bundles before writing anything', () => {
  assert.throws(() => patchPlatformSource('unsupported'), /Nothing written/);
  assert.throws(() => patchPlatformSource(fixture + fixture), /Nothing written/);
});
