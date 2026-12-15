'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const core = require('../src/core');
const { createAgentService } = require('../src/agent-service');
const { startAgentBridge } = require('../src/agent-bridge');
const { resolveConnection, validateDescriptor, request } = require('../src/mcp-server');
const { readSource } = require('../src/projects');
const { registerAgentIntegration } = require('../src/agent-integration');

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'one-c-agents-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const requestedRepo = path.join(dir, 'repo');
  await fs.mkdir(requestedRepo);
  const repo = await fs.realpath(requestedRepo);
  await core.git(repo, ['init', '-b', 'main']);
  for (const [key, value] of [['user.name', 'Test'], ['user.email', 'test@example.invalid'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) await core.git(repo, ['config', key, value]);
  const sources = [];
  for (const label of ['База', 'УНФ']) {
    const project = path.join(repo, label);
    const file = path.join(project, 'src/Configuration/Configuration.mdo');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `<mdclass:Configuration><name>${label}</name>${label === 'УНФ' ? '<extension xsi:type="mdclassExtension:ConfigurationExtension"/>' : ''}</mdclass:Configuration>`);
    await fs.writeFile(path.join(project, '.project'), '<projectDescription/>');
    await fs.writeFile(path.join(project, 'src/Module.bsl'), 'initial\n');
    sources.push(await readSource(file));
  }
  await core.git(repo, ['add', '.']); await core.git(repo, ['commit', '-m', 'Initial']);
  const remote = path.join(dir, 'remote.git');
  await core.git(dir, ['init', '--bare', remote]); await core.git(repo, ['remote', 'add', 'origin', remote]);
  const apiRepo = async ctx => ({
    state: { remotes: [{ name: 'origin', fetchUrl: remote, isReadOnly: false }] },
    createBranch: branch => core.git(ctx.repo, ['checkout', '-b', branch]), checkout: branch => core.git(ctx.repo, ['checkout', branch]),
    push: (name, refspec, upstream) => core.git(ctx.repo, ['push', ...(upstream ? ['-u'] : []), name, refspec]),
    fetch: name => core.git(ctx.repo, ['fetch', name]), status: async () => {}
  });
  const busy = new Set(); const opened = [];
  const service = createAgentService({ getSources: async () => sources, getGitPath: async () => 'git', apiRepo, busy,
    openWorkspace: async folder => opened.push(folder), worktreeOptions: { root: path.join(dir, 'worktrees') } });
  const projects = (await service.invoke('one_c_git_projects')).projects;
  const projectId = projects.find(project => project.label === 'УНФ').id;
  return { dir, repo, remote, sources, service, busy, opened, projects, projectId, apiRepo };
}

test('agent tools validate project IDs, schemas and expected branches before any mutation', async t => {
  const { service, repo, busy, projectId } = await fixture(t);
  await assert.rejects(() => service.invoke('one_c_git_commit', { projectId: '../outside', expectedBranch: 'main', message: 'oops' }), /не принадлежит/);
  await assert.rejects(() => service.invoke('one_c_git_commit', { projectId, expectedBranch: 'wrong', message: 'oops' }), /изменилась/);
  await assert.rejects(() => service.invoke('one_c_git_changes', { projectId, cwd: 'outside' }), /Unrecognized|unrecognized/);
  await assert.rejects(() => service.invoke('shell', { command: 'anything' }), /Неизвестный/);
  busy.add(repo);
  await assert.rejects(() => service.invoke('one_c_git_create_branch', { projectId, expectedBranch: 'main', branch: 'feature/test' }), /уже выполняется/);
  busy.clear();
  assert.equal((await core.git(repo, ['branch', '--show-current'])).trim(), 'main');
  assert.equal(await core.git(repo, ['status', '--porcelain']), '');
});

test('agent commit stays within its project and preserves another project index', async t => {
  const { repo, service, projectId } = await fixture(t);
  await fs.writeFile(path.join(repo, 'База/src/Module.bsl'), 'other staged');
  await core.git(repo, ['add', '--', 'База/src/Module.bsl']);
  await fs.writeFile(path.join(repo, 'УНФ/src/Module.bsl'), 'project changes');
  const changes = await service.invoke('one_c_git_changes', { projectId });
  assert.deepEqual(changes.changes.map(change => change.path), ['УНФ/src/Module.bsl']);
  const diff = await service.invoke('one_c_git_diff', { projectId });
  assert.match(diff.text, /project changes/);
  assert.doesNotMatch(diff.text, /other staged/);
  const result = await service.invoke('one_c_git_commit', { projectId, expectedBranch: 'main', message: 'Agent changes УНФ' });
  assert.match(result.commit, /^[a-f0-9]{40,64}$/);
  assert.equal((await core.git(repo, ['diff', '--cached', '--name-only'])).trim(), 'База/src/Module.bsl');
  assert.match((await service.invoke('one_c_git_history', { projectId, limit: 1 })).text, /Agent changes УНФ/);
});

test('agent creates worktree, publishes it and opens its metadata workspace without UI dialogs', async t => {
  const { repo, remote, service, projectId, opened } = await fixture(t);
  const created = await service.invoke('one_c_git_create_worktree', { projectId, expectedBranch: 'main', branch: 'extensions/УНФ' });
  const id = created.worktree.projectId;
  assert.equal((await service.invoke('one_c_git_status', { projectId: id })).branch, 'extensions/УНФ');
  assert.equal((await core.git(repo, ['branch', '--show-current'])).trim(), 'main');
  await service.invoke('one_c_git_publish_branch', { projectId: id, expectedBranch: 'extensions/УНФ', remote: 'origin' });
  assert.equal((await core.git(remote, ['rev-parse', 'refs/heads/extensions/УНФ'])).trim(), (await core.git(repo, ['rev-parse', 'HEAD'])).trim());
  await service.invoke('one_c_git_push', { projectId: id, expectedBranch: 'extensions/УНФ' });
  await service.invoke('one_c_git_fetch', { projectId: id, expectedBranch: 'extensions/УНФ' });
  await service.invoke('one_c_git_pull', { projectId: id, expectedBranch: 'extensions/УНФ' });
  await service.invoke('one_c_git_open_workspace', { projectId: id, expectedBranch: 'extensions/УНФ' });
  assert.equal(opened[0], created.workspace);
  await service.invoke('one_c_git_create_branch', { projectId: id, expectedBranch: 'extensions/УНФ', branch: 'feature/next' });
  await service.invoke('one_c_git_checkout', { projectId: id, expectedBranch: 'feature/next', branch: 'extensions/УНФ' });
  const branches = await service.invoke('one_c_git_branches', { projectId: id });
  assert.ok(branches.branches.includes('feature/next'));
});

test('local bridge rejects unauthenticated, browser-origin, untrusted and invalid requests', async t => {
  const { dir, service } = await fixture(t);
  let trusted = true;
  const bridge = await startAgentBridge({ registry: path.join(dir, 'registry'), version: 'test', workspaces: [dir], invoke: service.invoke, isTrusted: () => trusted });
  t.after(() => bridge.dispose());
  const url = `${bridge.descriptor.endpoint}/call`;
  assert.equal((await fetch(url, { method: 'POST' })).status, 403);
  const headers = { Authorization: `Bearer ${bridge.descriptor.token}`, 'Content-Type': 'application/json' };
  assert.equal((await fetch(url, { method: 'POST', headers: { ...headers, Origin: 'https://other.invalid' }, body: '{}' })).status, 403);
  trusted = false;
  assert.equal((await fetch(url, { method: 'POST', headers, body: '{}' })).status, 403);
  trusted = true;
  const invalid = await (await fetch(url, { method: 'POST', headers, body: '{' })).json();
  assert.ok(invalid.error);
  assert.equal((await fetch(url, { method: 'POST', headers, body: 'x'.repeat(270000) })).status, 413);
  const list = await request(bridge.descriptor, '/call', { name: 'one_c_git_projects' });
  assert.equal(list.result.projects.length, 2);
  assert.throws(() => validateDescriptor({ endpoint: 'http://example.com:123', token: bridge.descriptor.token }), /Недопустимое/);
  assert.throws(() => validateDescriptor({ endpoint: 'http://127.0.0.1:123', token: 'bad' }), /Недопустимое/);
});

test('bundled stdio MCP works with the official SDK client end to end', async t => {
  const { dir, repo, service, projectId } = await fixture(t);
  const registry = path.join(dir, 'registry');
  const bridge = await startAgentBridge({ registry, version: '0.5.0', workspaces: [repo], invoke: service.invoke, isTrusted: () => true });
  t.after(() => bridge.dispose());
  const found = await resolveConnection({ registry, workspace: repo });
  assert.equal(found.endpoint, bridge.descriptor.endpoint);
  const client = new Client({ name: 'agent-integration-test', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.resolve(__dirname, '../dist/mcp-server.js'), '--connection', bridge.file], stderr: 'pipe' });
  await client.connect(transport);
  t.after(() => client.close());
  const list = await client.listTools();
  assert.equal(list.tools.length, 18);
  assert.equal(list.tools.find(tool => tool.name === 'one_c_git_projects').annotations.readOnlyHint, true);
  assert.equal(list.tools.find(tool => tool.name === 'one_c_git_commit').annotations.readOnlyHint, false);
  const status = await client.callTool({ name: 'one_c_git_status', arguments: { projectId } });
  assert.equal(status.structuredContent.branch, 'main');
  const stale = await client.callTool({ name: 'one_c_git_create_branch', arguments: { projectId, expectedBranch: 'wrong', branch: 'feature/mcp' } });
  assert.equal(stale.isError, true);
  const created = await client.callTool({ name: 'one_c_git_create_branch', arguments: { projectId, expectedBranch: 'main', branch: 'feature/mcp' } });
  assert.equal(created.structuredContent.branch, 'feature/mcp');
  assert.equal((await core.git(repo, ['branch', '--show-current'])).trim(), 'feature/mcp');
});

test('external MCP rejects ambiguous matching windows and ignores stale descriptors', async t => {
  const { dir, repo, service } = await fixture(t);
  const registry = path.join(dir, 'registry');
  const options = { registry, workspaces: [repo], version: 'test', invoke: service.invoke, isTrusted: () => true };
  const first = await startAgentBridge(options); const second = await startAgentBridge(options);
  t.after(() => first.dispose()); t.after(() => second.dispose());
  await assert.rejects(() => resolveConnection({ registry, workspace: repo }), /нескольких окнах/);
  const stale = await fs.readFile(second.file, 'utf8');
  await second.dispose();
  await fs.writeFile(path.join(registry, 'stale.json'), stale);
  assert.equal((await resolveConnection({ registry, workspace: repo })).endpoint, first.descriptor.endpoint);
});

test('agent integration registers VS Code provider and exports a stable external-client configuration', async t => {
  const { dir, repo, sources, apiRepo } = await fixture(t);
  let provider;
  let config;
  const handlers = new Map();
  const disposable = { dispose() {} };
  class Emitter { constructor() { this.event = () => disposable; } fire() {} dispose() {} }
  const vscode = {
    EventEmitter: Emitter,
    Uri: { file: fsPath => ({ fsPath, scheme: 'file' }) },
    McpStdioServerDefinition: class { constructor(label, command, args, env, version) { Object.assign(this, { label, command, args, env, version }); } },
    workspace: { isTrusted: true, workspaceFolders: [{ uri: { fsPath: repo, scheme: 'file' } }] },
    commands: { registerCommand: (id, handler) => { handlers.set(id, handler); return disposable; }, executeCommand: async () => {} },
    window: { showErrorMessage: message => assert.fail(message) },
    lm: { registerMcpServerDefinitionProvider: (id, value) => { assert.equal(id, 'oneCGit.mcp'); provider = value; return disposable; } }
  };
  const context = { extensionPath: path.resolve(__dirname, '..'), globalStorageUri: { fsPath: path.join(dir, 'storage') }, extension: { packageJSON: { version: '0.5.0' } }, subscriptions: [] };
  const api = registerAgentIntegration(vscode, context, { inventory: { getSources: async () => sources }, gitApi: async () => ({ git: { path: 'git' } }), apiRepo, busy: new Set(), output: { appendLine() {} }, showDocument: async text => { config = text; } });
  const connection = await api.getConnectionFile();
  t.after(() => context.subscriptions.forEach(sub => sub.dispose()));
  const definitions = await provider.provideMcpServerDefinitions();
  assert.equal(definitions[0].label, '1С: Git MCP');
  assert.ok(definitions[0].args.includes(connection));
  assert.equal(definitions[0].env.ELECTRON_RUN_AS_NODE, '1');
  await handlers.get('oneCGit.mcpConfig')();
  assert.match(config, /launcher\.cjs/);
  assert.match(config, /\[mcp_servers.one-c-git\]/);
  const descriptor = JSON.parse(await fs.readFile(connection, 'utf8'));
  assert.ok(!config.includes(descriptor.token));
  const launcher = path.join(context.globalStorageUri.fsPath, 'mcp/launcher.cjs');
  assert.equal(await fs.readFile(launcher, 'utf8'), await fs.readFile(path.join(context.extensionPath, 'dist/mcp-server.js'), 'utf8'));
  const response = await request(descriptor, '/call', { name: 'one_c_git_projects' });
  assert.equal(response.result.projects.length, 2);
  vscode.workspace.isTrusted = false;
  assert.deepEqual(await provider.provideMcpServerDefinitions(), []);
});

test('bulk MCP worktree action separates supplied projects and exposes their new project IDs', async t => {
  const { service, projects } = await fixture(t);
  const result = await service.invoke('one_c_git_split_worktrees', { items: projects.map(project => ({ projectId: project.id, expectedBranch: 'main', branch: `extensions/${project.label}` })) });
  assert.equal(result.worktrees.length, 2);
  for (const worktree of result.worktrees) assert.equal((await service.invoke('one_c_git_status', { projectId: worktree.projectId })).branch, worktree.branch);
  assert.ok(result.workspace);
});
