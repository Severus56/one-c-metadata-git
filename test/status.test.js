'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { registerStatus, projectForFile } = require('../src/status');

test('active file belongs to the deepest project, never a similarly named sibling', () => {
  const root = path.resolve('workspace');
  const projects = ['Extension', 'Extension/nested'].map(name => ({ ctx: { project: path.join(root, name) } }));
  assert.equal(projectForFile(path.join(root, 'Extension/nested/Module.bsl'), projects), projects[1]);
  assert.equal(projectForFile(path.join(root, 'Extension-other/Module.bsl'), projects), undefined);
  assert.equal(projectForFile(path.join(root, 'readme.md'), projects), undefined);
});

test('right status item follows active project, branch and upstream; clicks keep chosen project context', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'one-c-status-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const projects = [];
  for (const label of ['База', 'УНФ']) {
    const project = path.join(root, label);
    await fs.mkdir(project);
    const file = path.join(project, 'Module.bsl');
    await fs.writeFile(file, '');
    projects.push({ source: { label, metadataRootAbs: project, sourceKind: label === 'База' ? 'main' : 'extension' },
      ctx: { project: await fs.realpath(project), repo: root, branch: 'main' }, head: { name: 'main' }, file });
  }
  let editorListener;
  let metadataListener;
  let metadataUri;
  let tabListener;
  let click;
  let resolveChoice;
  const executions = [];
  const disposable = { dispose() {} };
  const item = { visible: false, hide() { this.visible = false; }, show() { this.visible = true; }, dispose() {} };
  const vscode = {
    extensions: { getExtension: () => ({ exports: {
      getActiveMetadataUri: () => metadataUri,
      onDidChangeActiveMetadataUri: fn => { metadataListener = fn; return disposable; }
    } }) },
    StatusBarAlignment: { Right: 2 },
    window: {
      createStatusBarItem: (id, alignment) => { assert.equal(alignment, 2); return item; },
      onDidChangeActiveTextEditor: fn => { editorListener = fn; return disposable; },
      tabGroups: {
        activeTabGroup: {},
        onDidChangeTabs: fn => { tabListener = fn; return disposable; },
        onDidChangeTabGroups: () => disposable
      },
      showQuickPick: () => new Promise(resolve => { resolveChoice = resolve; })
    },
    commands: {
      registerCommand: (id, handler) => { if (id === 'oneCGit.activeProjectActions') click = handler; return disposable; },
      executeCommand: async (...args) => executions.push(args)
    }
  };
  const context = { subscriptions: [], extension: { packageJSON: require('../package.json') } };
  const update = registerStatus(vscode, context, { appendLine: message => assert.fail(message) });
  t.after(() => context.subscriptions.forEach(sub => sub.dispose()));
  const settle = () => new Promise(resolve => setTimeout(resolve, 30));
  const open = file => { vscode.window.activeTextEditor = { document: { uri: { scheme: 'file', fsPath: file } } }; editorListener(); };
  update(projects);
  open(projects[1].file);
  await settle();
  assert.equal(item.visible, true);
  assert.equal(item.text, '1С: УНФ · $(git-branch) main');
  assert.match(item.tooltip, /Upstream: не настроен/);
  projects[1].head = { name: 'feature/payment', upstream: { remote: 'origin', name: 'feature/payment' } };
  update(projects);
  await settle();
  assert.match(item.text, /feature\/payment/);
  assert.match(item.tooltip, /origin\/feature\/payment/);
  const pendingClick = click();
  open(projects[0].file);
  await settle();
  assert.match(item.text, /^1С: База/);
  resolveChoice({ command: 'oneCGit.publishBranch' });
  await pendingClick;
  assert.deepEqual(executions[0], ['oneCGit.publishBranch', projects[1].source]);
  open(path.join(root, 'missing.bsl'));
  await settle();
  assert.equal(item.visible, true);
  assert.match(item.text, /откройте объект/);
  // Rapid editor changes must not let an older async path lookup restore stale text.
  open(projects[0].file);
  vscode.window.activeTextEditor = undefined;
  editorListener();
  await settle();
  assert.equal(item.visible, true);
  assert.match(item.text, /откройте объект/);
  projects[0].ctx.branch = '';
  projects[0].head = { commit: 'abcdef0123456789' };
  open(projects[0].file);
  await settle();
  assert.match(item.text, /detached abcdef01/);
  // Metadata property panels have no text editor and no URI in TabInputWebview.
  vscode.window.activeTextEditor = undefined;
  vscode.window.tabGroups.activeTabGroup.activeTab = { input: { viewType: '1cMetadataObjectProperties' } };
  metadataUri = { scheme: 'file', fsPath: projects[1].file };
  metadataListener();
  await settle();
  assert.match(item.text, /^1С: УНФ/);
  metadataUri = { scheme: 'file', fsPath: projects[0].file };
  metadataListener();
  await settle();
  assert.match(item.text, /^1С: База/);
  // The actual custom/diff tab wins over a stale text editor or bridge event.
  vscode.window.tabGroups.activeTabGroup.activeTab = { input: { uri: { scheme: 'file', fsPath: projects[1].file } } };
  tabListener();
  await settle();
  assert.match(item.text, /^1С: УНФ/);
  vscode.window.tabGroups.activeTabGroup.activeTab = { input: { modified: { scheme: 'file', fsPath: projects[0].file } } };
  tabListener();
  await settle();
  assert.match(item.text, /^1С: База/);
  vscode.window.tabGroups.activeTabGroup.activeTab = { input: { viewType: '1cMetadataObjectProperties' } };
  metadataUri = undefined;
  update.setBridgeState({ kind: 'reload', message: 'Сохраните изменения и перезагрузите окно.' });
  await settle();
  assert.match(item.text, /перезагрузите окно/);
  assert.equal(item.visible, true);
  update.setBridgeState({ kind: 'unsupported', message: 'Модули и XML работают.' });
  await settle();
  assert.match(item.text, /карточки не подключены/);
  assert.match(item.tooltip, /Модули и XML работают/);
});
