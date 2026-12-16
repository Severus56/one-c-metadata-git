'use strict';
const core = require('./core');
const worktrees = require('./worktrees');
const hotfix = require('./hotfix');

function worktreeCommands(vscode, output, options = {}) {
  async function openView(view) {
    output.appendLine(`Рабочая область worktree: ${view.path}`);
    // Keep the existing editor and its unsaved property panels intact.
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(view.path), { forceNewWindow: true });
  }
  async function createWorktree(ctx) {
    const branch = await vscode.window.showInputBox({
      title: `Отдельная ветка проекта «${ctx.label}» через worktree`,
      value: `extensions/${worktrees.slug(ctx.label)}`,
      prompt: `Из коммита ветки ${ctx.branch}. Можно указать существующую свободную локальную ветку.`,
      validateInput: async value => {
        try { await core.git(ctx.repo, ['check-ref-format', '--branch', value], ctx.executable); }
        catch { return 'Некорректное имя ветки'; }
      }
    });
    if (!branch) return;
    const target = await worktrees.createProjectWorktree(ctx, branch, options);
    output.appendLine(`Worktree ${target.reused ? 'открыт' : 'создан'}: ${target.repo}\n${ctx.label}: ${branch}`);
    const view = await worktrees.buildMetadataView(ctx, [target], options);
    await openView(view);
  }
  async function splitWorktrees(ctx) {
    const { projects } = await worktrees.discoverEdtProjects(ctx);
    const extensions = projects.filter(project => project.sourceKind === 'extension');
    if (!extensions.length) throw new Error('В репозитории не найдены расширения EDT.');
    const selections = await vscode.window.showQuickPick(extensions.map(source => ({ label: source.label, description: `extensions/${worktrees.slug(source.label)}`, source, picked: true })), {
      title: 'Отдельные worktree и ветки для расширений', canPickMany: true,
      placeHolder: 'Выберите расширения. Основная конфигурация останется в исходной рабочей папке.'
    });
    if (!selections?.length) return;
    const results = [];
    for (const selection of selections) {
      const sourceContext = await core.resolveContext(selection.source, ctx.executable);
      const target = await worktrees.createProjectWorktree(sourceContext, selection.description, options);
      output.appendLine(`${selection.label}: ${target.branch}\n${target.repo}`);
      results.push(target);
    }
    await openView(await worktrees.buildMetadataView(ctx, results, options));
  }
  async function createHotfix(ctx) {
    const releases = await hotfix.listReleases(ctx);
    if (!releases.length) throw new Error('Локальные релизные теги не найдены. Получите теги из GitLab через панель Git и повторите команду.');
    const selected = await vscode.window.showQuickPick(releases.map(release => ({ label: release.tag, description: release.commit.slice(0, 10), detail: release.createdAt, release })), {
      title: 'Выберите тег версии, установленной в рабочей базе организации', placeHolder: 'Hotfix будет создан из полного снимка этого релиза'
    });
    if (!selected) return;
    const branch = await vscode.window.showInputBox({ title: `Hotfix от ${selected.release.tag}`,
      value: `hotfix/${worktrees.slug(selected.release.tag)}-${worktrees.slug(ctx.label)}`,
      prompt: 'Новая ветка и полная рабочая папка релиза. Незакоммиченные правки исходной папки не переносятся.',
      validateInput: async value => {
        if (!value.startsWith('hotfix/')) return 'Используйте имя hotfix/<задача>';
        try { if ((await core.git(ctx.repo, ['check-ref-format', '--branch', value], ctx.executable)).trim() !== value) return 'Укажите буквальное имя ветки'; }
        catch { return 'Некорректное имя ветки'; }
      }
    });
    if (!branch) return;
    const result = await hotfix.createHotfixWorktree(ctx, selected.release.tag, branch, { ...options, expectedCommit: selected.release.commit });
    output.appendLine(`Hotfix: ${result.branch}\nТег: ${result.tag}\nКоммит: ${result.baseCommit}\n${result.repo}`);
    await openView({ path: result.repo });
  }
  async function openWorktreeView(ctx) {
    if (await hotfix.hotfixMetadata(ctx)) return openView({ path: ctx.repo });
    await openView(await worktrees.buildMetadataView(ctx, [], options));
  }
  return { createWorktree, splitWorktrees, openWorktreeView, createHotfix };
}
module.exports = { worktreeCommands };
