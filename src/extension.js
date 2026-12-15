'use strict';
const vscode = require('vscode');
const path = require('node:path');
const core = require('./core');
const { registerProjects } = require('./projects');
const { registerStatus } = require('./status');
const { registerBridgeMaintenance } = require('./bridge-maintenance');
const { getPushState, sendBranch } = require('./push');
const { worktreeCommands } = require('./worktree-commands');
const { registerAgentIntegration } = require('./agent-integration');
const busy = new Set();
let output;
let api;
const documents = new Map();
let documentSequence = 0;

async function gitApi() {
  if (!api) {
    const extension = vscode.extensions.getExtension('vscode.git');
    if (!extension) throw new Error('Включите встроенное расширение Git в VS Code.');
    const exports = extension.isActive ? extension.exports : await extension.activate();
    api = exports.getAPI(1);
  }
  return api;
}

async function context(node) {
  const git = await gitApi();
  return core.resolveContext(node, git.git.path);
}

async function apiRepo(ctx) {
  const git = await gitApi();
  let repo = git.getRepository(vscode.Uri.file(ctx.project));
  if (!repo) repo = await git.openRepository(vscode.Uri.file(ctx.repo));
  if (!repo) throw new Error('Встроенный Git не смог открыть репозиторий. Откройте его папку в VS Code.');
  return repo;
}

async function remoteFor(repo, writableOnly = false) {
  const remotes = repo.state.remotes.filter(remote => !writableOnly || !remote.isReadOnly);
  if (!remotes.length) throw new Error('В репозитории не настроен remote.');
  if (remotes.length === 1) return remotes[0];
  const choice = await vscode.window.showQuickPick(remotes.map(remote => ({ label: remote.name, remote })), {
    title: 'Выберите удалённый репозиторий', placeHolder: 'Куда обращаться'
  });
  return choice?.remote;
}

async function document(content, language = 'plaintext', title = '1С Git') {
  const uri = vscode.Uri.from({ scheme: 'one-c-git', path: `/${++documentSequence}/${title}${language === 'diff' ? '.diff' : '.txt'}` });
  documents.set(uri.toString(), content);
  if (documents.size > 16) documents.delete(documents.keys().next().value);
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.languages.setTextDocumentLanguage(doc, language);
  await vscode.window.showTextDocument(doc, { preview: true });
}

async function confirmRepository(ctx, action) {
  const button = action;
  return await vscode.window.showWarningMessage(
    `${action}: ${path.basename(ctx.repo)}, ветка ${ctx.branch || 'detached HEAD'}`,
    { modal: true, detail: 'Операция относится к ветке этой рабочей папки Git. Другие worktree сохраняют свои ветки.' }, button
  ) === button;
}

async function showChanges(ctx) {
  const items = await core.changes(ctx);
  if (!items.length) return vscode.window.showInformationMessage(`«${ctx.label}»: изменений нет.`);
  const selected = await vscode.window.showQuickPick(items.map(item => ({
    label: `${item.status}  ${item.path}`, description: item.oldPath ? `из ${item.oldPath}` : '', item
  })), { title: `Изменения: ${ctx.label} (${ctx.branch})`, matchOnDescription: true });
  if (!selected) return;
  const item = selected.item;
  const file = vscode.Uri.file(path.join(ctx.repo, item.path));
  if (item.status === '??') return vscode.commands.executeCommand('vscode.open', file);
  const diff = await core.git(ctx.repo, ['diff', 'HEAD', '--', ...[item.path, item.oldPath].filter(Boolean).map(core.scopeArgs).flat()], ctx.executable);
  if (diff) return document(diff, 'diff', `Изменения ${path.basename(item.path)}`);
  return vscode.commands.executeCommand('vscode.open', file);
}

async function commit(ctx) {
  const items = await core.changes(ctx);
  if (!items.length) return vscode.window.showInformationMessage(`«${ctx.label}»: изменений нет.`);
  const decision = await vscode.window.showQuickPick([
    { label: 'Продолжить к коммиту', proceed: true },
    { label: 'Посмотреть список файлов', proceed: false }
  ], { title: `Коммит «${ctx.label}»: ${items.length} файлов`,
    placeHolder: `Ветка ${ctx.branch}; каталог ${ctx.scope}. Чужие изменения в индексе не попадут в коммит.` });
  if (!decision) return;
  if (!decision.proceed) {
    await document(items.map(item => `${item.status}  ${item.path}${item.oldPath ? ` ← ${item.oldPath}` : ''}`).join('\n'));
    return;
  }
  const message = await vscode.window.showInputBox({ title: `Коммит проекта «${ctx.label}»`,
    prompt: `Ветка ${ctx.branch} · ${items.length} файлов · ${ctx.scope}`,
    placeHolder: 'Описание изменений', validateInput: value => value.trim() ? undefined : 'Введите сообщение коммита' });
  if (!message) return;
  output.appendLine(await core.commitProject(ctx, message));
  await (await apiRepo(ctx)).status();
  vscode.window.showInformationMessage(`Изменения «${ctx.label}» зафиксированы.`);
}

async function history(ctx) {
  const log = await core.git(ctx.repo, ['log', '-40', '--format=%H%x00%h%x00%s%x00%an%x00%aI%x00', '--', ...core.scopeArgs(ctx.scope)], ctx.executable);
  const parts = log.split('\0');
  const entries = [];
  for (let i = 0; i + 4 < parts.length; i += 5) {
    entries.push({ label: `${parts[i + 1]} ${parts[i + 2]}`, description: `${parts[i + 3]} · ${parts[i + 4].slice(0, 10)}`, hash: parts[i].trim() });
  }
  if (!entries.length) return vscode.window.showInformationMessage('В истории выбранного проекта пока нет коммитов.');
  const selected = await vscode.window.showQuickPick(entries, { title: `История: ${ctx.label}`, matchOnDescription: true });
  if (selected) await document(await core.git(ctx.repo, ['show', '--format=fuller', '--stat', '--patch', selected.hash, '--', ...core.scopeArgs(ctx.scope)], ctx.executable), 'diff', `История ${ctx.label} ${selected.hash.slice(0, 8)}`);
}

async function status(ctx) {
  const state = await core.git(ctx.repo, ['status', '--short', '--branch', '--untracked-files=no'], ctx.executable);
  await document(`Проект: ${ctx.label}\nКаталог проекта: ${ctx.project}\nРепозиторий: ${ctx.repo}\n\n${state}\nВетки, push и pull относятся ко всему репозиторию.\n`);
}

async function createBranch(ctx) {
  await core.ensureClean(ctx);
  const name = await vscode.window.showInputBox({ title: 'Создать ветку всего репозитория и переключиться',
    prompt: `${path.basename(ctx.repo)} · текущая ветка ${ctx.branch}`, value: 'feature/',
    validateInput: async value => {
      try { await core.git(ctx.repo, ['check-ref-format', '--branch', value], ctx.executable); }
      catch { return 'Некорректное имя ветки'; }
    } });
  if (!name) return;
  await core.ensureClean(ctx);
  await (await apiRepo(ctx)).createBranch(name, true);
  void vscode.window.showInformationMessage(`Ветка ${name} создана локально. Для первой отправки выберите «Опубликовать ветку (первый push)…» в меню групповой разработки.`);
}

async function checkout(ctx) {
  await core.ensureClean(ctx);
  const raw = await core.git(ctx.repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/'], ctx.executable);
  const branches = raw.trim().split('\n').filter(name => name && name !== ctx.branch);
  if (!branches.length) return vscode.window.showInformationMessage('Других локальных веток нет. Создайте ветку или получите удалённые через панель Git.');
  const name = await vscode.window.showQuickPick(branches, { title: `Переключить ВЕСЬ репозиторий ${path.basename(ctx.repo)}` });
  if (!name) return;
  await core.ensureClean(ctx);
  await (await apiRepo(ctx)).checkout(name);
  vscode.window.showInformationMessage(`Репозиторий переключён на ${name}.`);
}

async function push(ctx) {
  const state = await getPushState(ctx);
  if (!state.upstream) return publishBranch(ctx);
  const repo = await apiRepo(ctx);
  const target = { ...state.upstream, setUpstream: false };
  const name = target.ref.slice('refs/heads/'.length);
  if (!await confirmRepository(ctx, `Отправить ${ctx.branch} → ${target.remote}/${name}`)) return;
  await sendBranch(ctx, repo, target);
  vscode.window.showInformationMessage(`Ветка ${ctx.branch} отправлена в ${target.remote}/${name}.`);
}

async function publishBranch(ctx) {
  await getPushState(ctx);
  const repo = await apiRepo(ctx);
  const remote = await remoteFor(repo, true);
  if (!remote) return;
  if (!await confirmRepository(ctx, `Опубликовать ${ctx.branch} → ${remote.name}/${ctx.branch}`)) return;
  await sendBranch(ctx, repo, { remote: remote.name, ref: `refs/heads/${ctx.branch}`, setUpstream: true });
  vscode.window.showInformationMessage(`Ветка опубликована: ${remote.name}/${ctx.branch}. Upstream настроен.`);
}

async function fetch(ctx) {
  const repo = await apiRepo(ctx);
  const remote = await remoteFor(repo);
  if (remote) {
    await repo.fetch(remote.name);
    vscode.window.showInformationMessage(`Получены изменения из ${remote.name}. Рабочие файлы не менялись.`);
  }
}

async function pull(ctx) {
  await core.ensureClean(ctx);
  const upstream = (await core.git(ctx.repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], ctx.executable)).trim();
  if (!await confirmRepository(ctx, `Обновить ${ctx.branch} из ${upstream}`)) return;
  const repo = await apiRepo(ctx);
  await repo.fetch();
  await core.ensureClean(ctx);
  if ((await core.git(ctx.repo, ['branch', '--show-current'], ctx.executable)).trim() !== ctx.branch) throw new Error('Ветка изменилась во время fetch. Повторите команду.');
  output.appendLine(await core.git(ctx.repo, ['merge', '--ff-only', '@{upstream}'], ctx.executable));
  await repo.status();
  vscode.window.showInformationMessage(`Ветка ${ctx.branch} обновлена без создания merge-коммита.`);
}

async function openRemote(ctx) {
  const remote = await remoteFor(await apiRepo(ctx));
  if (!remote) return;
  const url = remote.fetchUrl || remote.pushUrl;
  if (!url) throw new Error('У remote нет адреса.');
  await vscode.env.openExternal(vscode.Uri.parse(core.remoteWebUrl(url)));
}

async function activate(extensionContext) {
  output = vscode.window.createOutputChannel('1С: Git');
  extensionContext.subscriptions.push(output);
  const legacy = vscode.extensions.getExtension('alpha-soft-local.one-c-metadata-git');
  if (legacy) {
    await vscode.commands.executeCommand('setContext', 'oneCGit.menuEnabled', false);
    void vscode.window.showWarningMessage('Старая локальная сборка «1С: Git» ещё загружена. Перезагрузите окно после её удаления, чтобы убрать дубли меню.', 'Перезагрузить окно').then(choice => {
      if (choice) void vscode.commands.executeCommand('workbench.action.reloadWindow');
    });
    return;
  }
  extensionContext.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider('one-c-git', {
    provideTextDocumentContent: uri => documents.get(uri.toString()) || ''
  }));
  for (const [name, handler] of Object.entries({ changes: showChanges, commit, history, status, createBranch, checkout, publishBranch, push, fetch, pull, openRemote, ...worktreeCommands(vscode, output) })) {
    extensionContext.subscriptions.push(vscode.commands.registerCommand(`oneCGit.${name}`, async node => {
      let ctx;
      try {
        if (!vscode.workspace.isTrusted) throw new Error('Откройте проект в доверенной рабочей области.');
        ctx = await context(node);
        if (busy.has(ctx.repo)) throw new Error('Дождитесь завершения предыдущей команды «1С: Git» для этого репозитория.');
        busy.add(ctx.repo);
        try {
          return await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
            title: `1С: Git · ${ctx.label} · ${ctx.branch || 'detached HEAD'}`, cancellable: false }, () => handler(ctx));
        } finally { busy.delete(ctx.repo); }
      } catch (error) {
        const message = error?.stderr || (error instanceof Error ? error.message : String(error));
        const safe = message.replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/g, '$1[скрыто]@');
        output.appendLine(`[${new Date().toISOString()}] ${name}: ${safe}`);
        const choice = await vscode.window.showErrorMessage(`1С: Git — ${safe.slice(0, 1200)}`, 'Открыть журнал');
        if (choice) output.show();
      }
    }));
  }
  const updateStatus = registerStatus(vscode, extensionContext, output);
  registerBridgeMaintenance(vscode, extensionContext, output, updateStatus.setBridgeState);
  const inventory = registerProjects(vscode, extensionContext, gitApi, output, updateStatus);
  const agentApi = registerAgentIntegration(vscode, extensionContext, { inventory, gitApi, apiRepo, busy, output, showDocument: document });
  await vscode.commands.executeCommand('setContext', 'oneCGit.menuEnabled', true);
  output.appendLine(`1С: Git ${extensionContext.extension.packageJSON.version}: меню подключено к дереву 1C: Platform Tools.`);
  return agentApi;
}

module.exports = { activate };
