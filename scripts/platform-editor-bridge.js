'use strict';
// Compatibility bridge. Every required source anchor must match exactly once.
const fs = require('node:fs/promises');
const path = require('node:path');
const { Script } = require('node:vm');

function patchPlatformSource(original) {
  if (original.includes('// oneCGit active metadata bridge v1')) return original;
  let source = original;
  const vscodeAlias = original.match(/var (vscode\d+) = __toESM\(require\("vscode"\)\);\s*var panels2 =/)?.[1] || 'vscode106';
  const pathAlias = original.match(/file = (path\d+)\.join\(move.to, inside\);/)?.[1] || 'path132';
  function replaceOnce(before, after) {
    if (source.split(before).length !== 2) throw new Error('Unsupported Platform Tools bundle: patch anchor missing or ambiguous. Nothing written.');
    source = source.replace(before, after);
  }
  replaceOnce('var panels2 = /* @__PURE__ */ new Map();', `var panels2 = /* @__PURE__ */ new Map();
// oneCGit active metadata bridge v1
var oneCGitPanelTargets = new WeakMap();
var oneCGitPanelChanges = new ${vscodeAlias}.EventEmitter();
function oneCGitTrackPanel(panel, target) {
  oneCGitPanelTargets.set(panel, target);
  const changes = panel.onDidChangeViewState(() => oneCGitPanelChanges.fire());
  panel.onDidDispose(() => { changes.dispose(); oneCGitPanelTargets.delete(panel); oneCGitPanelChanges.fire(); });
  oneCGitPanelChanges.fire();
}
function oneCGitActiveMetadataUri() {
  for (const panel of panels2.values()) {
    const target = oneCGitPanelTargets.get(panel);
    if (panel.active && target) return ${vscodeAlias}.Uri.file(target);
  }
  return undefined;
}`);
  replaceOnce('function trackOpenPanel(kind, target, panel2) {\n  const key = keyOf(kind, target);\n  panels2.set(key, panel2);', 'function trackOpenPanel(kind, target, panel2) {\n  const key = keyOf(kind, target);\n  panels2.set(key, panel2);\n  oneCGitTrackPanel(panel2, target);');
  replaceOnce('function trackOpenContentPanel(kind, target, panel2, retarget) {\n  let file = target;', 'function trackOpenContentPanel(kind, target, panel2, retarget) {\n  oneCGitTrackPanel(panel2, target);\n  let file = target;');
  replaceOnce(`file = ${pathAlias}.join(move.to, inside);\n    panels2.set(keyOf(kind, file), panel2);`, `file = ${pathAlias}.join(move.to, inside);\n    panels2.set(keyOf(kind, file), panel2);\n    oneCGitPanelTargets.set(panel2, file);\n    oneCGitPanelChanges.fire();`);
  replaceOnce('getMcpWindow: () => registration.windowId()', 'getMcpWindow: () => registration.windowId(),\n    getActiveMetadataUri: oneCGitActiveMetadataUri,\n    onDidChangeActiveMetadataUri: oneCGitPanelChanges.event');
  return source;
}

async function apply(extensionDir) {
  if (!extensionDir) throw new Error('Pass the installed yellow-hammer.1c-platform-tools directory.');
  const manifest = JSON.parse(await fs.readFile(path.join(extensionDir, 'package.json'), 'utf8'));
  if (manifest.publisher !== 'yellow-hammer' || manifest.name !== '1c-platform-tools') throw new Error('Expected 1C: Platform Tools.');
  const file = path.join(extensionDir, 'out', 'extension.js');
  const original = await fs.readFile(file, 'utf8');
  const patched = patchPlatformSource(original);
  if (patched === original) return 'Bridge already installed.';
  new Script(patched, { filename: file });
  if (await fs.readFile(file, 'utf8') !== original) throw new Error('Platform Tools changed while preparing the patch. Nothing written.');
  const backup = `${file}.before-one-c-git-bridge`;
  await fs.writeFile(backup, original, { flag: 'wx' });
  await fs.writeFile(file, patched);
  return `Bridge installed. Original saved to ${backup}. Reload VS Code.`;
}
if (require.main === module) apply(process.argv[2]).then(console.log).catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { patchPlatformSource, apply };
