'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { git } = require('../src/core');
const { getPushState, sendBranch } = require('../src/push');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'one-c-publish-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'work');
  const remote = path.join(root, 'remote.git');
  await fs.mkdir(repo);
  await git(root, ['init', '--bare', remote]);
  await git(repo, ['init', '-b', 'main']);
  await git(repo, ['config', 'user.name', 'Test']);
  await git(repo, ['config', 'user.email', 'test@example.invalid']);
  await git(repo, ['config', 'commit.gpgsign', 'false']);
  await git(repo, ['remote', 'add', 'origin', remote]);
  await fs.writeFile(path.join(repo, 'Module.bsl'), 'initial\n');
  await git(repo, ['add', '.']);
  await git(repo, ['commit', '-m', 'Initial']);
  const calls = [];
  const repository = {
    state: { remotes: [{ name: 'origin', isReadOnly: false }] },
    async push(name, refspec, setUpstream) {
      calls.push({ name, refspec, setUpstream });
      return git(repo, ['push', ...(setUpstream ? ['--set-upstream'] : []), name, refspec]);
    },
    async status() {}
  };
  return { root, repo, remote, repository, calls, ctx: { repo, branch: 'main', executable: 'git' } };
}

test('publish a new branch with no new commits, then push another commit using its upstream', async t => {
  const { repo, remote, repository, calls, ctx } = await fixture(t);
  await git(repo, ['push', '--set-upstream', 'origin', 'main']);
  const original = (await git(repo, ['rev-parse', 'HEAD'])).trim();
  await git(repo, ['checkout', '-b', 'feature/новая-ветка']);
  ctx.branch = 'feature/новая-ветка';
  assert.equal((await getPushState(ctx)).upstream, undefined);
  await fs.writeFile(path.join(repo, 'uncommitted.txt'), 'must stay local');
  await sendBranch(ctx, repository, { remote: 'origin', ref: `refs/heads/${ctx.branch}`, setUpstream: true });
  assert.equal((await git(remote, ['rev-parse', `refs/heads/${ctx.branch}`])).trim(), original);
  assert.deepEqual((await getPushState(ctx)).upstream, { remote: 'origin', ref: `refs/heads/${ctx.branch}` });
  assert.equal(await git(repo, ['status', '--porcelain']), '?? uncommitted.txt\n');
  assert.deepEqual(calls[0], { name: 'origin', refspec: `refs/heads/${ctx.branch}:refs/heads/${ctx.branch}`, setUpstream: true });
  await fs.writeFile(path.join(repo, 'Module.bsl'), 'next commit');
  await git(repo, ['add', 'Module.bsl']);
  await git(repo, ['commit', '-m', 'Next']);
  await sendBranch(ctx, repository, { ...(await getPushState(ctx)).upstream, setUpstream: false });
  assert.equal((await git(remote, ['rev-parse', `refs/heads/${ctx.branch}`])).trim(), (await git(repo, ['rev-parse', 'HEAD'])).trim());
  assert.equal(calls[1].setUpstream, false);
});

test('push respects an existing upstream with a different remote branch name', async t => {
  const { repo, ctx, repository, remote } = await fixture(t);
  await sendBranch(ctx, repository, { remote: 'origin', ref: 'refs/heads/team/main', setUpstream: true });
  assert.deepEqual((await getPushState(ctx)).upstream, { remote: 'origin', ref: 'refs/heads/team/main' });
  assert.equal((await git(remote, ['rev-parse', 'refs/heads/team/main'])).trim(), (await git(repo, ['rev-parse', 'HEAD'])).trim());
});

test('switching branches during the dialog prevents sending the wrong branch', async t => {
  const { repo, ctx, repository, calls } = await fixture(t);
  await git(repo, ['checkout', '-b', 'other']);
  await assert.rejects(() => sendBranch(ctx, repository, { remote: 'origin', ref: 'refs/heads/main', setUpstream: true }), /ветка изменилась/);
  assert.equal(calls.length, 0);
});

test('rejects publishing an unborn branch or a read-only remote', async t => {
  const { root, ctx, repository } = await fixture(t);
  repository.state.remotes[0].isReadOnly = true;
  await assert.rejects(() => sendBranch(ctx, repository, { remote: 'origin', ref: 'refs/heads/main', setUpstream: true }), /недоступен/);
  const empty = path.join(root, 'empty');
  await fs.mkdir(empty);
  await git(empty, ['init', '-b', 'main']);
  await assert.rejects(() => getPushState({ repo: empty, branch: 'main' }), /ни одного коммита/);
});

for (const command of ['oneCGit.publishBranch', 'oneCGit.push']) {
  test(`menu handler ${command} publishes a new branch directly without an upstream`, async t => {
    const { repo, remote, repository } = await fixture(t);
    await git(repo, ['checkout', '-b', 'feature/from-menu']);
    const handlers = new Map();
    const notifications = [];
    const gitApi = { git: { path: 'git' }, getRepository: () => repository };
    const disposable = { dispose() {} };
    const vscode = {
      extensions: { getExtension: id => id === 'vscode.git' ? { isActive: true, exports: { getAPI: () => gitApi } } : undefined },
      Uri: { file: fsPath => ({ fsPath }) }, ProgressLocation: { Notification: 1 },
      workspace: { isTrusted: true, registerTextDocumentContentProvider: () => disposable },
      commands: { registerCommand: (id, handler) => { handlers.set(id, handler); return disposable; }, executeCommand: async () => {} },
      window: {
        createOutputChannel: () => ({ appendLine() {}, dispose() {} }),
        withProgress: async (options, task) => task(),
        showWarningMessage: async (message, options, action) => action,
        showInformationMessage: async message => { notifications.push(message); },
        showErrorMessage: async message => { throw new Error(message); }
      }
    };
    const extensionFile = path.resolve(__dirname, '../src/extension.js');
    const extensionRequire = createRequire(extensionFile);
    const module = { exports: {} };
    vm.runInNewContext(await fs.readFile(extensionFile, 'utf8'), {
      module, require: id => id === 'vscode' ? vscode : id === './projects' ? { registerProjects() {} } : id === './status' ? { registerStatus: () => () => {} } : id === './agent-integration' ? { registerAgentIntegration() {} } : extensionRequire(id),
      console, Date, Set, Map
    }, { filename: extensionFile });
    const extensionContext = { subscriptions: [], extension: { packageJSON: { version: 'test' } } };
    await module.exports.activate(extensionContext);
    t.after(() => extensionContext.subscriptions.forEach(sub => sub.dispose()));
    assert.ok(handlers.has(command));
    await handlers.get(command)({ sourceKind: 'main', metadataRootAbs: repo, label: 'Test' });
    assert.equal((await git(remote, ['rev-parse', 'refs/heads/feature/from-menu'])).trim(), (await git(repo, ['rev-parse', 'HEAD'])).trim());
    assert.equal((await git(repo, ['rev-parse', '--abbrev-ref', '@{upstream}'])).trim(), 'origin/feature/from-menu');
    assert.ok(notifications.some(message => message.includes('Upstream настроен')));
  });
}
