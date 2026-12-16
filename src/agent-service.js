'use strict';
const { createHash } = require('node:crypto');
const core = require('./core');
const { parseCall } = require('./agent-tools');
const worktrees = require('./worktrees');
const { getPushState, sendBranch } = require('./push');
const hotfix = require('./hotfix');

const projectId = ctx => createHash('sha256').update(process.platform === 'win32' ? ctx.metadataRoot.toLowerCase() : ctx.metadataRoot).digest('hex').slice(0, 20);
const limitOutput = value => ({ text: value.slice(0, 512 * 1024), truncated: value.length > 512 * 1024 });
function createAgentService({ getSources, getGitPath, apiRepo, openWorkspace, busy = new Set(), worktreeOptions = {}, log = () => {} }) {
  const created = new Map();
  async function inventory() {
    const sources = [...await getSources(), ...created.values()];
    const executable = await getGitPath();
    const entries = new Map();
    for (const source of sources) {
      try {
        const ctx = await core.resolveContext(source, executable);
        entries.set(projectId(ctx), { source, ctx });
      } catch (error) { log(`MCP: ${error.message}`); }
    }
    return entries;
  }
  function summary(id, { source, ctx }) { return { id, label: ctx.label, sourceKind: source.sourceKind, branch: ctx.branch, repo: ctx.repo, project: ctx.project, metadataRoot: ctx.metadataRoot, scope: ctx.scope }; }
  async function invoke(name, input) {
    const { tool, args } = parseCall(name, input);
    const entries = await inventory();
    if (name === 'one_c_git_projects') return { projects: [...entries].map(([id, entry]) => summary(id, entry)) };
    const requests = args.items || [args];
    const chosen = requests.map(request => {
      const entry = entries.get(request.projectId);
      if (!entry) throw new Error('Проект не принадлежит этому окну или созданным в нём worktree. Вызовите one_c_git_projects.');
      if (!tool.readOnly && entry.ctx.branch !== request.expectedBranch) throw new Error(`Ветка проекта «${entry.ctx.label}» изменилась: ожидалась ${request.expectedBranch}, сейчас ${entry.ctx.branch || 'detached HEAD'}. Получите status повторно.`);
      return entry;
    });
    const keys = [...new Set(chosen.map(entry => entry.ctx.repo))];
    if (!tool.readOnly && keys.some(key => busy.has(key))) throw new Error('В этой рабочей папке уже выполняется команда «1С: Git». Повторите после её завершения.');
    if (!tool.readOnly) keys.forEach(key => busy.add(key));
    try { return await execute(name.replace('one_c_git_', ''), args, chosen); }
    finally { if (!tool.readOnly) keys.forEach(key => busy.delete(key)); }
  }
  async function literalBranch(ctx, branch) {
    if (branch.startsWith('-') || (await core.git(ctx.repo, ['check-ref-format', '--branch', branch], ctx.executable)).trim() !== branch) throw new Error('Укажите буквальное корректное имя ветки.');
  }
  async function chooseRemote(ctx, name, writable = false) {
    const repo = await apiRepo(ctx);
    const remotes = repo.state.remotes.filter(remote => !writable || !remote.isReadOnly);
    const remote = name ? remotes.find(remote => remote.name === name) : remotes.length === 1 ? remotes[0] : undefined;
    if (!remote) throw new Error(`Укажите доступный remote. Варианты: ${remotes.map(remote => remote.name).join(', ') || 'нет'}`);
    return { repo, remote };
  }
  async function createWorktree(entry, branch) {
    const result = await worktrees.createProjectWorktree(entry.ctx, branch, worktreeOptions);
    const source = { ...entry.source, metadataRootAbs: result.metadataRoot };
    const ctx = await core.resolveContext(source, entry.ctx.executable);
    const id = projectId(ctx);
    created.set(id, source);
    return { ...result, projectId: id };
  }
  async function execute(action, args, entries) {
    const { ctx } = entries[0];
    switch (action) {
      case 'status': {
        const repo = await apiRepo(ctx);
        let hasHead = true;
        try { await core.git(ctx.repo, ['rev-parse', '--verify', '--quiet', 'HEAD'], ctx.executable); }
        catch (error) { if (error.exitCode !== 1) throw error; hasHead = false; }
        return { ...summary(projectId(ctx), entries[0]), changes: await core.changes(ctx),
          repositoryStatus: limitOutput(await core.git(ctx.repo, ['status', '--short', '--branch', '--untracked-files=no'], ctx.executable)),
          remotes: repo.state.remotes.map(remote => ({ name: remote.name, readOnly: !!remote.isReadOnly })),
          hasHead, upstream: ctx.branch && hasHead ? (await getPushState(ctx)).upstream || null : null };
      }
      case 'changes': return { changes: await core.changes(ctx) };
      case 'diff': return limitOutput(await core.git(ctx.repo, ['diff', 'HEAD', '--', ...core.scopeArgs(ctx.scope)], ctx.executable));
      case 'history': return limitOutput(await core.git(ctx.repo, ['log', `-${args.limit}`, '--format=%H %aI %an%n%s', '--', ...core.scopeArgs(ctx.scope)], ctx.executable));
      case 'branches': return { branches: (await core.git(ctx.repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/'], ctx.executable)).trim().split('\n').filter(Boolean), worktrees: (await worktrees.repositoryInfo(ctx)).worktrees };
      case 'worktrees': return { worktrees: (await worktrees.repositoryInfo(ctx)).worktrees };
      case 'releases': return { releases: await hotfix.listReleases(ctx) };
      case 'create_hotfix': {
        const result = await hotfix.createHotfixWorktree(ctx, args.tag, args.branch, { ...worktreeOptions, expectedCommit: args.expectedTagCommit });
        let selectedId;
        for (const source of await hotfix.sourcesInHotfix(result)) {
          const context = await core.resolveContext(source, ctx.executable);
          const id = projectId(context);
          created.set(id, source);
          if (context.metadataRoot === result.metadataRoot) selectedId = id;
        }
        return { worktree: { ...result, projectId: selectedId }, workspace: result.repo };
      }
      case 'commit': {
        const output = await core.commitProject(ctx, args.message);
        await (await apiRepo(ctx)).status();
        return { ...limitOutput(output), commit: (await core.git(ctx.repo, ['rev-parse', 'HEAD'], ctx.executable)).trim() };
      }
      case 'create_branch':
      case 'checkout': {
        await core.ensureClean(ctx);
        await literalBranch(ctx, args.branch);
        const repo = await apiRepo(ctx);
        if ((await core.git(ctx.repo, ['branch', '--show-current'], ctx.executable)).trim() !== ctx.branch) throw new Error('Ветка изменилась во время выполнения команды. Повторите status.');
        if (action === 'create_branch') await repo.createBranch(args.branch, true);
        else { await core.git(ctx.repo, ['show-ref', '--verify', '--quiet', `refs/heads/${args.branch}`], ctx.executable); await repo.checkout(args.branch); }
        return { branch: (await core.git(ctx.repo, ['branch', '--show-current'], ctx.executable)).trim(), repo: ctx.repo };
      }
      case 'create_worktree': {
        const result = await createWorktree(entries[0], args.branch);
        const view = await worktrees.buildMetadataView(ctx, [result], worktreeOptions);
        return { worktree: result, workspace: view.path };
      }
      case 'split_worktrees': {
        const common = await Promise.all(entries.map(entry => worktrees.repositoryInfo(entry.ctx)));
        if (common.some(info => info.common !== common[0].common)) throw new Error('Для общей рабочей области выберите проекты одного репозитория.');
        const results = [];
        for (let i = 0; i < entries.length; i++) results.push(await createWorktree(entries[i], args.items[i].branch));
        return { worktrees: results, workspace: (await worktrees.buildMetadataView(ctx, results, worktreeOptions)).path };
      }
      case 'publish_branch':
      case 'push': {
        const state = await getPushState(ctx);
        let target;
        let repo;
        if (action === 'push' && state.upstream) {
          if (args.remote && args.remote !== state.upstream.remote) throw new Error('Remote не совпадает с upstream. Для новой привязки используйте publish_branch.');
          repo = await apiRepo(ctx); target = { ...state.upstream, setUpstream: false };
        } else {
          const chosen = await chooseRemote(ctx, args.remote, true);
          repo = chosen.repo; target = { remote: chosen.remote.name, ref: `refs/heads/${ctx.branch}`, setUpstream: true };
        }
        await sendBranch(ctx, repo, target);
        return { branch: ctx.branch, remote: target.remote, remoteBranch: target.ref.slice(11), upstreamSet: target.setUpstream };
      }
      case 'fetch': {
        const { repo, remote } = await chooseRemote(ctx, args.remote);
        await repo.fetch(remote.name); return { remote: remote.name, fetched: true };
      }
      case 'pull': {
        await core.ensureClean(ctx);
        const state = await getPushState(ctx);
        if (!state.upstream) throw new Error('У ветки не настроен upstream.');
        const { repo, remote } = await chooseRemote(ctx, state.upstream.remote);
        await repo.fetch(remote.name);
        await core.ensureClean(ctx);
        const latest = await getPushState(ctx);
        if (JSON.stringify(latest.upstream) !== JSON.stringify(state.upstream)) throw new Error('Upstream изменился во время fetch. Повторите команду.');
        const output = await core.git(ctx.repo, ['merge', '--ff-only', '@{upstream}'], ctx.executable);
        await repo.status(); return { branch: ctx.branch, ...limitOutput(output) };
      }
      case 'remote': {
        const { remote } = await chooseRemote(ctx, args.remote);
        return { remote: remote.name, url: core.remoteWebUrl(remote.fetchUrl || remote.pushUrl || '') };
      }
      case 'open_workspace': {
        if (await hotfix.hotfixMetadata(ctx)) { await openWorkspace(ctx.repo); return { workspace: ctx.repo, opened: true }; }
        const view = await worktrees.buildMetadataView(ctx, [], worktreeOptions);
        await openWorkspace(view.path); return { workspace: view.path, opened: true };
      }
      default: throw new Error('Операция не поддерживается.');
    }
  }
  return { invoke };
}
module.exports = { createAgentService };
