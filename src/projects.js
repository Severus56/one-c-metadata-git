'use strict';
const path = require('node:path');
const fs = require('node:fs/promises');
const core = require('./core');

function xmlText(value) {
  return value.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

function metadataSource(file, text) {
  const edt = path.basename(file) === 'Configuration.mdo';
  if (edt && path.basename(path.dirname(file)) !== 'Configuration') return undefined;
  const root = edt ? path.dirname(path.dirname(file)) : path.dirname(file);
  const configuration = edt ? /<[^>]*:?Configuration\b/.test(text) : /<Configuration(?:\s|>)/.test(text);
  if (!configuration) return undefined;
  const name = text.match(edt ? /<name>([^<]+)<\/name>/ : /<Properties>[\s\S]*?<Name>([^<]+)<\/Name>/)?.[1];
  if (!name) return undefined;
  const extension = edt ? /ConfigurationExtension\b/.test(text) : /<ConfigurationExtensionPurpose>/.test(text);
  return { label: xmlText(name), sourceKind: extension ? 'extension' : 'main', metadataRootAbs: root, configurationXmlAbs: file };
}

async function readSource(file) {
  const handle = await fs.open(file, 'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return metadataSource(file, buffer.toString('utf8', 0, bytesRead));
  } finally { await handle.close(); }
}

function registerProjects(vscode, extensionContext, getGitApi, output, updateStatus = () => {}) {
  const emitter = new vscode.EventEmitter();
  const subscriptions = [];
  const repositorySubscriptions = new Map();
  let sources = [];
  let rows = [];
  let timer;
  let generation = 0;
  let scanning = false;
  let disposed = false;
  let rescanRequested = false;
  let refreshPromise;
  const provider = {
    onDidChangeTreeData: emitter.event,
    getTreeItem: item => item,
    getChildren: () => rows
  };
  const view = vscode.window.createTreeView('oneCGit.projects', { treeDataProvider: provider });
  view.message = 'Проекты одного репозитория используют общую ветку.';

  function schedule(rescan = false) {
    if (disposed) return;
    rescanRequested ||= rescan;
    clearTimeout(timer);
    timer = setTimeout(() => { void refresh(); }, 500);
  }

  function watchRepository(repository) {
    if (repositorySubscriptions.has(repository)) return;
    repositorySubscriptions.set(repository, repository.state.onDidChange(() => schedule()));
  }

  function refresh() {
    if (refreshPromise) return refreshPromise;
    refreshPromise = refreshNow().finally(() => { refreshPromise = undefined; });
    return refreshPromise;
  }
  async function refreshNow() {
    if (disposed) return;
    if (scanning) { schedule(); return; }
    scanning = true;
    const currentGeneration = ++generation;
    try {
      const api = await getGitApi();
      if (rescanRequested) {
        rescanRequested = false;
        const managedFiles = [];
        const folders = vscode.workspace.workspaceFolders || [];
        let managedFolders = 0;
        for (const folder of folders) {
          if (folder.uri.scheme !== 'file') continue;
          try {
            const manifest = JSON.parse(await fs.readFile(path.join(folder.uri.fsPath, '.one-c-git-view.json'), 'utf8'));
            if (manifest.version !== 1 || !Array.isArray(manifest.roots)) continue;
            managedFolders++;
            for (const scope of manifest.roots) {
              if (typeof scope !== 'string' || path.basename(scope) !== scope) continue;
              managedFiles.push(vscode.Uri.file(path.join(folder.uri.fsPath, scope, 'src/Configuration/Configuration.mdo')));
            }
          } catch (error) { if (error.code !== 'ENOENT') output.appendLine(`Рабочая область worktree: ${error.message}`); }
        }
        const files = [...managedFiles, ...(managedFolders && managedFolders === folders.length ? [] : await vscode.workspace.findFiles('**/{Configuration.mdo,Configuration.xml}', '**/{.git,node_modules,oscript_modules,.metadata,build,out}/**', 2000))];
        const found = await Promise.all(files.filter(uri => uri.scheme === 'file').map(async uri => {
          try { return await readSource(uri.fsPath); }
          catch (error) { output.appendLine(`Ветки проектов: ${error.message}`); return undefined; }
        }));
        const distinct = new Map();
        for (const source of found.filter(Boolean)) {
          const real = await fs.realpath(source.metadataRootAbs);
          distinct.set(process.platform === 'win32' ? real.toLowerCase() : real, source);
        }
        sources = [...distinct.values()].sort((a, b) => Number(b.sourceKind === 'main') - Number(a.sourceKind === 'main') || a.label.localeCompare(b.label, 'ru'));
      }
      const contexts = await Promise.all(sources.map(async source => {
        try { return await core.resolveContext(source, api.git.path); }
        catch (error) { return { error: error.message }; }
      }));
      const repositories = new Map();
      for (let i = 0; i < contexts.length; i++) {
        const ctx = contexts[i];
        if (ctx.error || repositories.has(ctx.repo)) continue;
        const repository = api.getRepository(vscode.Uri.file(ctx.project)) || await api.openRepository(vscode.Uri.file(ctx.repo));
        repositories.set(ctx.repo, repository);
        if (repository) watchRepository(repository);
      }
      const next = sources.map((source, i) => {
        const ctx = contexts[i];
        const row = new vscode.TreeItem(source.label, vscode.TreeItemCollapsibleState.None);
        Object.assign(row, source);
        row.id = source.configurationXmlAbs;
        row.iconPath = new vscode.ThemeIcon(source.sourceKind === 'extension' ? 'extensions' : 'database');
        if (ctx.error) {
          row.contextValue = 'oneCGitProjectNoRepo';
          row.description = 'не в Git';
          row.tooltip = `${source.metadataRootAbs}\n${ctx.error}`;
        } else {
          const head = repositories.get(ctx.repo)?.state.HEAD;
          const branch = head?.name || ctx.branch || (head?.commit ? `detached ${head.commit.slice(0, 8)}` : 'detached HEAD');
          row.description = branch;
          row.contextValue = 'oneCGitProject';
          row.tooltip = `${source.label}\nВетка: ${branch}\nРабочая папка Git: ${ctx.repo}\nПроект: ${ctx.project}\nДругие worktree сохраняют свои ветки.`;
          row.resourceUri = vscode.Uri.file(ctx.project);
        }
        return row;
      });
      if (!disposed && currentGeneration === generation) {
        rows = next;
        updateStatus(sources.flatMap((source, i) => contexts[i].error ? [] : [{ source, ctx: contexts[i], head: repositories.get(contexts[i].repo)?.state.HEAD }]));
        const valid = rows.filter(row => row.contextValue === 'oneCGitProject');
        view.message = repositories.size === 1 && valid.length
          ? `Общая ветка: ${valid[0].description}`
          : 'Проекты одного репозитория используют общую ветку.';
        emitter.fire();
      }
    } catch (error) {
      updateStatus([]);
      output.appendLine(`Ветки проектов: ${error.message}`);
      view.message = 'Не удалось прочитать проекты. Подробности — в журнале «1С: Git».';
    } finally { scanning = false; }
  }

  subscriptions.push(
    view, emitter,
    vscode.commands.registerCommand('oneCGit.refreshProjects', () => { rescanRequested = true; return refresh(); }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => schedule(true)),
    vscode.workspace.onDidSaveTextDocument(doc => {
      if (['Configuration.mdo', 'Configuration.xml'].includes(path.basename(doc.uri.fsPath))) schedule(true);
    })
  );
  const watcher = vscode.workspace.createFileSystemWatcher('**/{Configuration.mdo,Configuration.xml}');
  subscriptions.push(watcher, watcher.onDidCreate(() => schedule(true)), watcher.onDidDelete(() => schedule(true)));
  void getGitApi().then(api => {
    if (disposed) return;
    subscriptions.push(api.onDidOpenRepository(repository => { watchRepository(repository); schedule(); }));
    subscriptions.push(api.onDidCloseRepository(repository => {
      repositorySubscriptions.get(repository)?.dispose(); repositorySubscriptions.delete(repository); schedule();
    }));
  }).catch(error => output.appendLine(error.message));
  extensionContext.subscriptions.push({ dispose() {
    disposed = true; generation++; clearTimeout(timer);
    for (const sub of subscriptions) sub.dispose();
    for (const sub of repositorySubscriptions.values()) sub.dispose();
  } });
  schedule(true);
  return { async getSources() {
    if (!sources.length) rescanRequested = true;
    await refresh();
    if (rescanRequested) await refresh();
    return sources.slice();
  } };
}

module.exports = { metadataSource, readSource, registerProjects };
