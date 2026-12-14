'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const core = require('../src/core');

test('malformed launcher Git config is dropped, valid entries and empty values remain', () => {
  const input = { GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_0: 'safe.directory',
    GIT_CONFIG_KEY_1: 'core.editor', GIT_CONFIG_VALUE_1: '',
    GIT_CONFIG_KEY_2: 'user.name', GIT_CONFIG_VALUE_2: 'Test', OTHER: 'kept' };
  const env = core.gitEnvironment(input);
  assert.equal(env.GIT_CONFIG_COUNT, '2');
  assert.equal(env.GIT_CONFIG_KEY_0, 'core.editor');
  assert.equal(env.GIT_CONFIG_VALUE_0, '');
  assert.equal(env.GIT_CONFIG_KEY_1, 'user.name');
  assert.equal(env.GIT_CONFIG_VALUE_1, 'Test');
  assert.equal(env.OTHER, 'kept');
  assert.equal(input.GIT_CONFIG_COUNT, '3');
});

async function fixture(t) {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'one-c-git-test-'));
  t.after(() => fs.rm(repo, { recursive: true, force: true }));
  await core.git(repo, ['init', '-b', 'main']);
  await core.git(repo, ['config', 'user.name', 'Test']);
  await core.git(repo, ['config', 'user.email', 'test@example.invalid']);
  await core.git(repo, ['config', 'commit.gpgsign', 'false']);
  for (const project of ['Основная', 'Расширение [1]']) {
    await fs.mkdir(path.join(repo, project, 'src'), { recursive: true });
    await fs.writeFile(path.join(repo, project, '.project'), '<projectDescription/>');
    await fs.writeFile(path.join(repo, project, 'src', 'Module.bsl'), 'initial\n');
  }
  await core.git(repo, ['add', '.']);
  await core.git(repo, ['commit', '-m', 'Initial']);
  const ctx = await core.resolveContext({ sourceKind: 'extension', label: 'Расширение', metadataRootAbs: path.join(repo, 'Расширение [1]', 'src') });
  return { repo, ctx };
}

test('EDT project scope includes project settings, but not neighbouring projects', async t => {
  const { repo, ctx } = await fixture(t);
  assert.equal(ctx.scope, 'Расширение [1]');
  await fs.writeFile(path.join(ctx.project, '.project'), 'updated settings');
  await fs.writeFile(path.join(repo, 'Основная', 'src', 'Module.bsl'), 'other project');
  assert.deepEqual((await core.changes(ctx)).map(x => x.path), ['Расширение [1]/.project']);
});

test('repository opened through a junction or symlink resolves to its canonical project', async t => {
  const { repo, ctx } = await fixture(t);
  const alias = repo + '-alias';
  await fs.symlink(repo, alias, process.platform === 'win32' ? 'junction' : 'dir');
  t.after(() => fs.unlink(alias));
  const viaAlias = await core.resolveContext({ sourceKind: 'extension', label: 'Alias', metadataRootAbs: path.join(alias, 'Расширение [1]', 'src') });
  assert.equal(viaAlias.repo, ctx.repo);
  assert.equal(viaAlias.project, ctx.project);
  assert.equal(viaAlias.scope, 'Расширение [1]');
});

test('project-only commit keeps other staged files and handles add/delete/rename', async t => {
  const { repo, ctx } = await fixture(t);
  const other = 'Основная/src/Module.bsl';
  await fs.writeFile(path.join(repo, other), 'staged other project');
  await core.git(repo, ['add', '--', other]);
  await fs.rename(path.join(ctx.project, 'src', 'Module.bsl'), path.join(ctx.project, 'src', 'Renamed.bsl'));
  await fs.writeFile(path.join(ctx.project, 'src', 'New file.bsl'), 'new extension file');
  await fs.writeFile(path.join(ctx.project, '.project'), 'project settings');
  await core.commitProject(ctx, 'Only extension');
  const committed = await core.git(repo, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']);
  assert.match(committed, /Расширение \[1\]\/src\/New file.bsl/);
  assert.ok(!committed.includes('Основная'));
  assert.equal(await core.git(repo, ['show', `HEAD:${other}`]), 'initial\n');
  assert.equal(await core.git(repo, ['show', `:${other}`]), 'staged other project');
  assert.deepEqual(await core.changes(ctx), []);
  const staged = await core.git(repo, ['diff', '--cached', '--name-only']);
  assert.equal(staged.trim(), other);
});

test('dirty repository is rejected before branch changes', async t => {
  const { repo, ctx } = await fixture(t);
  await core.ensureClean(ctx);
  await fs.writeFile(path.join(repo, 'Основная', 'src', 'Module.bsl'), 'dirty');
  await assert.rejects(() => core.ensureClean(ctx), /незакоммиченные/);
});

test('staged move across projects cannot become a partial commit', async t => {
  const { repo, ctx } = await fixture(t);
  await core.git(repo, ['mv', 'Основная/src/Module.bsl', 'Расширение [1]/src/Moved.bsl']);
  await assert.rejects(() => core.commitProject(ctx, 'unsafe'), /между проектами/);
});

test('command fails clearly for incompatible metadata tree item', async () => {
  await assert.rejects(() => core.resolveContext({}), /дереве/);
});

test('web URL supports self-hosted GitLab and strips passwords', () => {
  assert.equal(core.remoteWebUrl('git@gitlab.example.com:group/project.git'), 'https://gitlab.example.com/group/project');
  assert.equal(core.remoteWebUrl('ssh://git@gitlab.example.com:2222/group/project.git'), 'https://gitlab.example.com/group/project');
  assert.equal(core.remoteWebUrl('https://user:token@gitlab.example.com/group/project.git/'), 'https://gitlab.example.com/group/project');
  assert.throws(() => core.remoteWebUrl('file:///tmp/project'), /веб-адреса/);
});
