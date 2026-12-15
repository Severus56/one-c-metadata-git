'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const core = require('../src/core');
const { readSource, registerProjects } = require('../src/projects');
const { createProjectWorktree, buildMetadataView, repositoryInfo, parseWorktrees } = require('../src/worktrees');
const { sendBranch } = require('../src/push');
const { worktreeCommands } = require('../src/worktree-commands');

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'one-c-worktrees-'));
  const repo = path.join(dir, 'repo');
  const root = path.join(dir, 'managed-worktrees');
  await fs.mkdir(repo);
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await core.git(repo, ['init', '-b', 'main']);
  await core.git(repo, ['config', 'user.name', 'Test']);
  await core.git(repo, ['config', 'user.email', 'test@example.invalid']);
  await core.git(repo, ['config', 'commit.gpgsign', 'false']);
  await core.git(repo, ['config', 'core.autocrlf', 'false']);
  const sources = [];
  for (const [label, extension] of [['База', false], ['УНФ', true], ['Связь', true]]) {
    const project = path.join(repo, label);
    const file = path.join(project, 'src/Configuration/Configuration.mdo');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `<mdclass:Configuration><name>${label}</name>${extension ? '<extension xsi:type="mdclassExtension:ConfigurationExtension"/>' : ''}</mdclass:Configuration>`);
    await fs.writeFile(path.join(project, '.project'), '<projectDescription/>');
    await fs.writeFile(path.join(project, 'src/Module.bsl'), 'initial\n');
    sources.push(await readSource(file));
  }
  await core.git(repo, ['add', '.']);
  await core.git(repo, ['commit', '-m', 'Initial']);
  return { dir, repo, root, sources, ctx: await core.resolveContext(sources[1]) };
}

test('independent sparse worktrees share objects but keep files, commits, branches and push separate', async t => {
  const { dir, repo, root, ctx, sources } = await fixture(t);
  const a = await createProjectWorktree(ctx, 'extensions/unf', { root });
  const otherCtx = await core.resolveContext(sources[2]);
  const b = await createProjectWorktree(otherCtx, 'extensions/connection', { root });
  assert.equal((await core.git(repo, ['branch', '--show-current'])).trim(), 'main');
  assert.equal((await repositoryInfo({ repo: a.repo })).common, (await repositoryInfo({ repo: b.repo })).common);
  assert.equal(await core.git(repo, ['status', '--porcelain']), '');
  assert.equal(await core.git(a.repo, ['status', '--porcelain']), '');
  assert.equal(await core.git(b.repo, ['status', '--porcelain']), '');
  await assert.rejects(() => fs.access(path.join(a.repo, 'Связь/src/Module.bsl')));
  await assert.rejects(() => fs.access(path.join(b.repo, 'УНФ/src/Module.bsl')));
  await fs.writeFile(path.join(a.project, 'src/Module.bsl'), 'changed only in УНФ\n');
  const aCtx = await core.resolveContext({ ...sources[1], metadataRootAbs: a.metadataRoot });
  await core.commitProject(aCtx, 'Change УНФ');
  assert.equal(await fs.readFile(path.join(repo, 'УНФ/src/Module.bsl'), 'utf8'), 'initial\n');
  assert.equal(await fs.readFile(path.join(b.project, 'src/Module.bsl'), 'utf8'), 'initial\n');
  assert.equal((await core.git(b.repo, ['log', '-1', '--format=%s'])).trim(), 'Initial');
  assert.equal((await core.git(a.repo, ['log', '-1', '--format=%s'])).trim(), 'Change УНФ');
  const remote = path.join(dir, 'remote.git');
  await core.git(dir, ['init', '--bare', remote]);
  await core.git(repo, ['remote', 'add', 'origin', remote]);
  await sendBranch(aCtx, {
    state: { remotes: [{ name: 'origin' }] },
    push: (name, refspec, upstream) => core.git(a.repo, ['push', ...(upstream ? ['-u'] : []), name, refspec]), status: async () => {}
  }, { remote: 'origin', ref: 'refs/heads/extensions/unf', setUpstream: true });
  assert.equal((await core.git(remote, ['log', '-1', '--format=%s', 'refs/heads/extensions/unf'])).trim(), 'Change УНФ');
  const reopened = await createProjectWorktree(ctx, 'extensions/unf', { root });
  assert.equal(reopened.reused, true);
  assert.equal(reopened.repo, a.repo);
  await core.git(a.repo, ['branch', '-m', 'extensions/unf-renamed']);
  const renamed = await createProjectWorktree(ctx, 'extensions/unf-renamed', { root });
  assert.equal(renamed.reused, true);
  assert.equal(renamed.repo, a.repo);
  assert.equal(renamed.branch, 'extensions/unf-renamed');
});

test('composite EDT tree resolves each src junction to its actual worktree and can retarget one project', async t => {
  const { repo, root, ctx, sources } = await fixture(t);
  const a = await createProjectWorktree(ctx, 'extensions/unf', { root });
  const b = await createProjectWorktree(await core.resolveContext(sources[2]), 'extensions/connection', { root });
  const view = await buildMetadataView(ctx, [a, b], { root });
  assert.equal(view.sources.length, 3);
  const contexts = await Promise.all(view.sources.map(source => core.resolveContext(source)));
  assert.deepEqual(contexts.map(context => context.branch), ['main', 'extensions/connection', 'extensions/unf']);
  const unf = contexts.find(context => context.label === 'УНФ');
  assert.equal(unf.repo, a.repo);
  const reopened = await buildMetadataView(unf, [], { root });
  assert.equal(reopened.path, view.path);
  assert.equal(await fs.realpath(path.join(view.path, 'УНФ/src')), a.metadataRoot);
  const next = await createProjectWorktree(ctx, 'extensions/unf-second', { root });
  await buildMetadataView(ctx, [next], { root });
  assert.equal(await fs.realpath(path.join(view.path, 'УНФ/src')), next.metadataRoot);
  assert.equal(await fs.realpath(path.join(view.path, 'Связь/src')), b.metadataRoot);
  assert.equal(await core.git(repo, ['status', '--porcelain']), '');
  // The old worktree and its branch are preserved when another branch is opened.
  assert.equal((await core.git(a.repo, ['branch', '--show-current'])).trim(), 'extensions/unf');
});

test('worktree safeguards refuse dirty sources, occupied branches and foreign facade directories', async t => {
  const { root, repo, ctx } = await fixture(t);
  await assert.rejects(() => createProjectWorktree(ctx, 'main', { root }), /уже открыта/);
  await fs.writeFile(path.join(ctx.project, 'src/Module.bsl'), 'uncommitted');
  await assert.rejects(() => createProjectWorktree(ctx, 'extensions/unf', { root }), /незакоммиченные/);
  assert.equal(parseWorktrees(await core.git(repo, ['worktree', 'list', '--porcelain', '-z'])).length, 1);
  await fs.writeFile(path.join(ctx.project, 'src/Module.bsl'), 'initial\n');
  const view = await buildMetadataView(ctx, [], { root });
  await fs.unlink(path.join(view.path, '.one-c-git-view.json'));
  await assert.rejects(() => buildMetadataView(ctx, [], { root }), /не принадлежит/);
});

test('project overview reads composite manifest without relying on search traversing junctions', async t => {
  const { root, ctx } = await fixture(t);
  const a = await createProjectWorktree(ctx, 'extensions/unf', { root });
  const view = await buildMetadataView(ctx, [a], { root });
  const noop = () => ({ dispose() {} });
  class Emitter { constructor() { this.event = noop; } fire() {} dispose() {} }
  let provider;
  let last;
  const extensionContext = { subscriptions: [] };
  const vscode = {
    EventEmitter: Emitter, TreeItem: class { constructor(label) { this.label = label; } }, ThemeIcon: class {}, TreeItemCollapsibleState: { None: 0 },
    Uri: { file: fsPath => ({ fsPath, scheme: 'file' }) },
    window: { createTreeView: (id, opts) => { provider = opts.treeDataProvider; return { dispose() {} }; } },
    commands: { registerCommand: noop },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: view.path, scheme: 'file' } }],
      findFiles: async () => assert.fail('Managed view must use its explicit project roots'),
      onDidChangeWorkspaceFolders: noop, onDidSaveTextDocument: noop,
      createFileSystemWatcher: () => ({ onDidCreate: noop, onDidDelete: noop, dispose() {} })
    }
  };
  const api = { git: { path: 'git' }, getRepository: () => ({ state: { onDidChange: noop } }), onDidOpenRepository: noop, onDidCloseRepository: noop };
  registerProjects(vscode, extensionContext, async () => api, { appendLine: text => assert.fail(text) }, projects => { last = projects; });
  t.after(() => extensionContext.subscriptions.forEach(sub => sub.dispose()));
  for (let i = 0; i < 160 && !last; i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(last.length, 3);
  assert.equal(provider.getChildren().find(row => row.label === 'УНФ').description, 'extensions/unf');
});

test('menu creates selected worktree and opens composite metadata workspace in a new window', async t => {
  const { root, repo, ctx } = await fixture(t);
  const calls = [];
  const vscode = {
    Uri: { file: fsPath => ({ fsPath, scheme: 'file' }) },
    commands: { executeCommand: async (...args) => { calls.push(args); } },
    window: { showInputBox: async options => { assert.equal(options.value, 'extensions/УНФ'); return 'extensions/from-menu'; } }
  };
  await worktreeCommands(vscode, { appendLine() {} }, { root }).createWorktree(ctx);
  assert.equal(calls[0][0], 'vscode.openFolder');
  assert.deepEqual(calls[0][2], { forceNewWindow: true });
  const file = path.join(calls[0][1].fsPath, 'УНФ/src/Configuration/Configuration.mdo');
  const resolved = await core.resolveContext(await readSource(file));
  assert.equal(resolved.branch, 'extensions/from-menu');
  assert.equal((await core.git(repo, ['branch', '--show-current'])).trim(), 'main');
});
