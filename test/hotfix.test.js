'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const core = require('../src/core');
const { readSource } = require('../src/projects');
const hotfix = require('../src/hotfix');
const { worktreeCommands } = require('../src/worktree-commands');
const { createAgentService } = require('../src/agent-service');

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'one-c-hotfix-'));
  t.after(() => fs.rm(dir, { force: true, recursive: true }));
  await fs.mkdir(path.join(dir, 'repo'));
  const repo = await fs.realpath(path.join(dir, 'repo'));
  await core.git(repo, ['init', '-b', 'main']);
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.invalid'], ['commit.gpgsign', 'false'], ['tag.gpgsign', 'false'], ['core.autocrlf', 'false']]) await core.git(repo, ['config', key, value]);
  const sources = [];
  for (const label of ['База', 'УНФ']) {
    const project = path.join(repo, label);
    const file = path.join(project, 'src/Configuration/Configuration.mdo');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `<mdclass:Configuration><name>${label}</name>${label === 'УНФ' ? '<extension xsi:type="mdclassExtension:ConfigurationExtension"/>' : ''}</mdclass:Configuration>`);
    await fs.writeFile(path.join(project, '.project'), '<projectDescription/>');
    await fs.writeFile(path.join(project, 'src/Module.bsl'), 'release\n');
    sources.push(await readSource(file));
  }
  await core.git(repo, ['add', '.']); await core.git(repo, ['commit', '-m', 'Deployed release']);
  const base = (await core.git(repo, ['rev-parse', 'HEAD'])).trim();
  await core.git(repo, ['tag', 'v2026.12.1']);
  await core.git(repo, ['tag', '-a', 'annotated-release', '-m', 'Release annotation']);
  await fs.writeFile(path.join(repo, 'База/src/Module.bsl'), 'unreleased main\n');
  await core.git(repo, ['commit', '-am', 'Next development']);
  return { dir, repo, base, sources, ctx: await core.resolveContext(sources[1]), options: { root: path.join(dir, 'worktrees') } };
}

test('hotfix pins lightweight/annotated tags and checks out the complete release while preserving dirty development', async t => {
  const { repo, ctx, options, base } = await fixture(t);
  const releases = await hotfix.listReleases(ctx);
  assert.equal(releases.length, 2);
  assert.ok(releases.every(release => release.commit === base));
  await fs.writeFile(path.join(repo, 'УНФ/src/Module.bsl'), 'unfinished work');
  const before = await core.git(repo, ['status', '--porcelain=v1', '-z']);
  const result = await hotfix.createHotfixWorktree(ctx, 'annotated-release', 'hotfix/1270', { ...options, expectedCommit: base });
  assert.equal(result.baseCommit, base);
  assert.equal((await core.git(result.repo, ['rev-parse', 'HEAD'])).trim(), base);
  assert.equal(await fs.readFile(path.join(result.repo, 'База/src/Module.bsl'), 'utf8'), 'release\n');
  assert.equal(await fs.readFile(path.join(result.repo, 'УНФ/src/Module.bsl'), 'utf8'), 'release\n');
  assert.equal((await core.git(repo, ['branch', '--show-current'])).trim(), 'main');
  assert.equal(await core.git(repo, ['status', '--porcelain=v1', '-z']), before);
  const reused = await hotfix.createHotfixWorktree(ctx, 'annotated-release', 'hotfix/1270', { ...options, expectedCommit: base });
  assert.equal(reused.reused, true);
  assert.equal(reused.repo, result.repo);
});

test('hotfix refuses changed tags, arbitrary refs, occupied branches and missing release projects before creating a worktree', async t => {
  const { ctx, options, repo, base } = await fixture(t);
  await assert.rejects(() => hotfix.createHotfixWorktree(ctx, 'main', 'hotfix/no-tag', options));
  await assert.rejects(() => hotfix.createHotfixWorktree(ctx, 'v2026.12.1', 'feature/wrong', options), /hotfix\//);
  await core.git(repo, ['branch', 'hotfix/taken']);
  await assert.rejects(() => hotfix.createHotfixWorktree(ctx, 'v2026.12.1', 'hotfix/taken', options), /уже существует/);
  await core.git(repo, ['tag', '-f', 'v2026.12.1']);
  await assert.rejects(() => hotfix.createHotfixWorktree(ctx, 'v2026.12.1', 'hotfix/stale', { ...options, expectedCommit: base }), /Тег релиза изменился/);
  await core.git(repo, ['rm', '-r', 'УНФ']); await core.git(repo, ['commit', '-m', 'Remove extension']); await core.git(repo, ['tag', 'without-unf']);
  // Keep the command context of the original project: the tagged project must exist.
  await assert.rejects(() => hotfix.createHotfixWorktree(ctx, 'without-unf', 'hotfix/missing', options));
  assert.equal((await core.git(repo, ['worktree', 'list', '--porcelain'])).match(/^worktree /gm).length, 1);
});

test('menu opens a new window with the full tagged snapshot rather than the mixed metadata facade', async t => {
  const { ctx, options, base } = await fixture(t);
  const calls = [];
  const vscode = { Uri: { file: fsPath => ({ fsPath }) }, commands: { executeCommand: async (...args) => calls.push(args) },
    window: { showQuickPick: async choices => choices.find(choice => choice.label === 'v2026.12.1'), showInputBox: async () => 'hotfix/from-menu' } };
  const commands = worktreeCommands(vscode, { appendLine() {} }, options);
  await commands.createHotfix(ctx);
  assert.equal(calls[0][0], 'vscode.openFolder');
  assert.deepEqual(calls[0][2], { forceNewWindow: true });
  assert.equal((await core.git(calls[0][1].fsPath, ['rev-parse', 'HEAD'])).trim(), base);
  const source = await readSource(path.join(calls[0][1].fsPath, 'УНФ/src/Configuration/Configuration.mdo'));
  await commands.openWorktreeView(await core.resolveContext(source));
  assert.equal(calls[1][1].fsPath, calls[0][1].fsPath);
});

test('MCP returns tagged hotfix project IDs for all release components and opens the full hotfix workspace', async t => {
  const { sources, options, base } = await fixture(t);
  const opened = [];
  const service = createAgentService({ getSources: async () => sources, getGitPath: async () => 'git', apiRepo: async () => ({ state: { remotes: [] } }), openWorkspace: async folder => opened.push(folder), worktreeOptions: options });
  const id = (await service.invoke('one_c_git_projects')).projects.find(project => project.label === 'УНФ').id;
  const releases = await service.invoke('one_c_git_releases', { projectId: id });
  assert.equal(releases.releases.find(release => release.tag === 'v2026.12.1').commit, base);
  const result = await service.invoke('one_c_git_create_hotfix', { projectId: id, expectedBranch: 'main', tag: 'v2026.12.1', expectedTagCommit: base, branch: 'hotfix/from-mcp' });
  assert.ok(result.worktree.projectId);
  const projects = (await service.invoke('one_c_git_projects')).projects.filter(project => project.repo === result.workspace);
  assert.equal(projects.length, 2);
  assert.ok(projects.every(project => project.branch === 'hotfix/from-mcp'));
  await service.invoke('one_c_git_open_workspace', { projectId: result.worktree.projectId, expectedBranch: 'hotfix/from-mcp' });
  assert.equal(opened[0], result.workspace);
});
