'use strict';
const path = require('node:path');
const fs = require('node:fs/promises');

function projectForFile(file, projects) {
  return projects.filter(({ ctx }) => {
    const relative = path.relative(ctx.project, file);
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  }).sort((a, b) => b.ctx.project.length - a.ctx.project.length)[0];
}

function registerStatus(vscode, extensionContext, output) {
  const platform = vscode.extensions?.getExtension('yellow-hammer.1c-platform-tools')?.exports;
  const item = vscode.window.createStatusBarItem('oneCGit.activeProject', vscode.StatusBarAlignment.Right, 100);
  item.name = '1С: проект и ветка';
  item.command = 'oneCGit.activeProjectActions';
  let projects = [];
  let selected;
  let generation = 0;
  let disposed = false;
  let bridgeState = { kind: platform?.getActiveMetadataUri ? 'ready' : 'checking' };
  function showFallback() {
    const descriptions = { checking: 'подключение карточек…', ready: 'откройте объект', reload: 'перезагрузите окно', unsupported: 'карточки не подключены' };
    item.text = `$(git-branch) 1С: Git · ${descriptions[bridgeState.kind]}`;
    item.tooltip = bridgeState.message || 'Откройте модуль или карточку объекта 1С. Нажмите для выбора проекта и Git-действий.';
    item.accessibilityInformation = { label: item.tooltip };
    item.show();
  }
  async function refresh() {
    const current = ++generation;
    selected = undefined;
    if (disposed) return;
    showFallback();
    const tab = vscode.window.tabGroups?.activeTabGroup.activeTab;
    const uri = tab
      ? tab.input?.uri || tab.input?.modified || platform?.getActiveMetadataUri?.()
      : vscode.window.activeTextEditor?.document.uri;
    if (disposed || uri?.scheme !== 'file') return;
    try {
      const file = await fs.realpath(uri.fsPath);
      if (disposed || current !== generation) return;
      selected = projectForFile(file, projects);
      if (!selected) return;
      const { source, ctx, head } = selected;
      const branch = head?.name || ctx.branch || (head?.commit ? `detached ${head.commit.slice(0, 8)}` : 'detached HEAD');
      const plain = text => text.replace(/\$\(/g, '＄(').replace(/[\r\n\t]/g, ' ');
      item.text = `1С: ${plain(source.label)} · $(git-branch) ${plain(branch)}`;
      const upstream = head?.upstream ? `${head.upstream.remote}/${head.upstream.name}` : 'не настроен — ветку можно опубликовать';
      item.tooltip = `${source.label}\nВетка: ${branch}\nUpstream: ${upstream}\nПроект: ${ctx.project}\nРепозиторий: ${ctx.repo}\nВетка общая для всех проектов этого репозитория.\nНажмите, чтобы открыть Git-действия.`;
      item.accessibilityInformation = { label: `${source.label}, ветка ${branch}. Git-действия.` };
      item.show();
    } catch (error) {
      if (!disposed && current === generation && error.code !== 'ENOENT') output.appendLine(`Индикатор ветки: ${error.message}`);
    }
  }
  extensionContext.subscriptions.push(item,
    vscode.window.onDidChangeActiveTextEditor(() => { void refresh(); }),
    vscode.commands.registerCommand('oneCGit.activeProjectActions', async () => {
      let project = selected;
      if (!project) {
        const choice = await vscode.window.showQuickPick(projects.map(entry => ({ label: entry.source.label, description: entry.ctx.branch, entry })), {
          title: '1С: Git — выберите проект', placeHolder: bridgeState.message || 'Откройте модуль или выберите проект для Git-действия'
        });
        project = choice?.entry;
      }
      if (!project || disposed) return;
      const manifest = extensionContext.extension.packageJSON;
      const commands = new Map(manifest.contributes.commands.map(command => [command.command, command.title]));
      const choices = manifest.contributes.menus['oneCGit.team'].map(entry => ({ label: commands.get(entry.command), command: entry.command }));
      const choice = await vscode.window.showQuickPick(choices, { title: `Git · ${project.source.label}`, placeHolder: 'Выберите действие' });
      if (choice && !disposed) return vscode.commands.executeCommand(choice.command, project.source);
    }),
    { dispose() { disposed = true; generation++; selected = undefined; } }
  );
  extensionContext.subscriptions.push(vscode.commands.registerCommand('oneCGit.showIndicator', async () => {
    await refresh();
    output.appendLine(`Индикатор: ${item.text}\n${item.tooltip}`);
    void vscode.window.showInformationMessage(`Индикатор «${item.text.replace(/\$\([^)]+\)/g, '').trim()}» находится справа в нижней строке состояния. Если скрыт — включите «1С: проект и ветка» через правый клик на строке состояния.`);
  }));
  if (vscode.window.tabGroups) {
    extensionContext.subscriptions.push(
      vscode.window.tabGroups.onDidChangeTabs(() => { void refresh(); }),
      vscode.window.tabGroups.onDidChangeTabGroups(() => { void refresh(); })
    );
  }
  if (platform?.onDidChangeActiveMetadataUri) {
    extensionContext.subscriptions.push(platform.onDidChangeActiveMetadataUri(() => { void refresh(); }));
  }
  showFallback();
  const update = next => { projects = next; void refresh(); };
  update.setBridgeState = next => { bridgeState = next; void refresh(); };
  return update;
}

module.exports = { projectForFile, registerStatus };
