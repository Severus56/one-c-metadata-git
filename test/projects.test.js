'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { metadataSource } = require('../src/projects');
const { registerProjects } = require('../src/projects');
const { git } = require('../src/core');
const fs = require('node:fs/promises');
const os = require('node:os');

test('menu contributions are gated so an unloaded legacy build cannot duplicate new actions', () => {
  const manifest = require('../package.json');
  assert.ok(manifest.activationEvents.includes('onStartupFinished'));
  assert.match(manifest.contributes.menus['view/item/context'][0].when, /oneCGit.menuEnabled/);
  assert.ok(manifest.contributes.menus['oneCGit.team'].every(item => item.when === 'oneCGit.menuEnabled'));
  assert.equal(new Set(manifest.contributes.menus['oneCGit.team'].map(item => item.command)).size, 11);
  assert.ok(manifest.contributes.menus['oneCGit.team'].some(item => item.command === 'oneCGit.publishBranch'));
});

test('branch overview reads project identity and refreshes after a branch change', async t => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'one-c-branches-'));
  t.after(() => fs.rm(repo, { recursive: true, force: true }));
  const metadataRoot = path.join(repo, 'Extension', 'src');
  const file = path.join(metadataRoot, 'Configuration', 'Configuration.mdo');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(path.join(repo, 'Extension', '.project'), '<projectDescription/>');
  await fs.writeFile(file, '<mdclass:Configuration><name>Обмен</name><extension xsi:type="mdclassExtension:ConfigurationExtension"/></mdclass:Configuration>');
  await git(repo, ['init', '-b', 'main']);
  await git(repo, ['config', 'user.name', 'Test']);
  await git(repo, ['config', 'user.email', 'test@example.invalid']);
  await git(repo, ['config', 'commit.gpgsign', 'false']);
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-m', 'Initial']);

  class Emitter {
    constructor() { this.listeners = new Set(); this.event = fn => { this.listeners.add(fn); return { dispose: () => this.listeners.delete(fn) }; }; }
    fire(value) { for (const fn of this.listeners) fn(value); }
    dispose() { this.listeners.clear(); }
  }
  const change = new Emitter();
  const repository = { state: { HEAD: { name: 'main' }, onDidChange: change.event } };
  const noopEvent = () => ({ dispose() {} });
  const context = { subscriptions: [] };
  let provider;
  const vscode = {
    EventEmitter: Emitter,
    TreeItem: class { constructor(label) { this.label = label; } },
    ThemeIcon: class {}, TreeItemCollapsibleState: { None: 0 },
    Uri: { file: fsPath => ({ fsPath, scheme: 'file' }) },
    window: { createTreeView: (id, opts) => { provider = opts.treeDataProvider; return { dispose() {} }; } },
    commands: { registerCommand: () => ({ dispose() {} }) },
    workspace: {
      findFiles: async () => [{ fsPath: file, scheme: 'file' }],
      onDidChangeWorkspaceFolders: noopEvent, onDidSaveTextDocument: noopEvent,
      createFileSystemWatcher: () => ({ onDidCreate: noopEvent, onDidDelete: noopEvent, dispose() {} })
    }
  };
  const api = { git: { path: 'git' }, getRepository: () => repository, onDidOpenRepository: noopEvent, onDidCloseRepository: noopEvent };
  registerProjects(vscode, context, async () => api, { appendLine() {} });
  t.after(() => context.subscriptions.forEach(sub => sub.dispose()));
  async function waitForBranch(branch) {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const rows = provider.getChildren();
      if (rows[0]?.description === branch) return rows[0];
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail(`Branch ${branch} did not appear: ${JSON.stringify(provider.getChildren())}`);
  }
  const row = await waitForBranch('main');
  assert.equal(row.label, 'Обмен');
  assert.equal(row.sourceKind, 'extension');
  assert.equal(row.contextValue, 'oneCGitProject');
  await git(repo, ['checkout', '-b', 'feature/exchange']);
  repository.state.HEAD.name = 'feature/exchange';
  change.fire();
  assert.equal((await waitForBranch('feature/exchange')).label, 'Обмен');
});

test('EDT extension row preserves metadata command arguments and display name', () => {
  const file = path.join('workspace', 'Extension', 'src', 'Configuration', 'Configuration.mdo');
  const item = metadataSource(file, '<mdclass:Configuration><name>Обмен &amp; Печать</name><extension xsi:type="mdclassExtension:ConfigurationExtension"/></mdclass:Configuration>');
  assert.equal(item.label, 'Обмен & Печать');
  assert.equal(item.sourceKind, 'extension');
  assert.equal(item.metadataRootAbs, path.join('workspace', 'Extension', 'src'));
  assert.equal(item.configurationXmlAbs, file);
});

test('Designer configuration and extension are classified without treating nested objects as roots', () => {
  const file = path.join('workspace', 'cf', 'Configuration.xml');
  const base = '<MetaDataObject><Configuration uuid="1"><Properties><Name>База</Name>';
  assert.equal(metadataSource(file, base).sourceKind, 'main');
  assert.equal(metadataSource(file, base + '<ConfigurationExtensionPurpose>Customization</ConfigurationExtensionPurpose>').sourceKind, 'extension');
  assert.equal(metadataSource(file, '<MetaDataObject><Catalog><Properties><Name>Номенклатура</Name></Properties></Catalog>'), undefined);
});
