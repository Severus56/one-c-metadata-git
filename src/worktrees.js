'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const core = require('./core');
const { readSource } = require('./projects');
const viewLocks = new Map();

const defaultRoot = () => path.join(os.homedir(), '.codex', 'worktrees');
const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 10);
const slug = value => value.normalize('NFKC').replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 45) || 'project';
async function exists(file) { try { await fs.lstat(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } }

function parseWorktrees(raw) {
  const entries = [];
  let entry;
  for (const token of raw.split('\0')) {
    if (token.startsWith('worktree ')) { entry = { path: token.slice(9) }; entries.push(entry); }
    else if (entry && token.startsWith('branch refs/heads/')) entry.branch = token.slice(18);
    else if (entry && token.startsWith('HEAD ')) entry.head = token.slice(5);
    else if (entry && token.startsWith('locked')) entry.locked = true;
  }
  return entries;
}

async function repositoryInfo(ctx) {
  const common = await fs.realpath((await core.git(ctx.repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'], ctx.executable)).trim());
  const worktrees = parseWorktrees(await core.git(ctx.repo, ['worktree', 'list', '--porcelain', '-z'], ctx.executable));
  const main = await fs.realpath(worktrees[0].path);
  return { common, main, worktrees, id: hash(process.platform === 'win32' ? common.toLowerCase() : common) };
}

async function discoverEdtProjects(ctx) {
  const info = await repositoryInfo(ctx);
  const projects = [];
  for (const dir of await fs.readdir(info.main, { withFileTypes: true })) {
    if (!dir.isDirectory() || dir.name.startsWith('.')) continue;
    const file = path.join(info.main, dir.name, 'src', 'Configuration', 'Configuration.mdo');
    if (!await exists(file)) continue;
    const source = await readSource(file);
    if (source) projects.push({ ...source, scope: dir.name, project: path.join(info.main, dir.name) });
  }
  if (!projects.length) throw new Error('В корне репозитория не найдены проекты EDT. Эта команда поддерживает проекты <проект>/src/Configuration/Configuration.mdo.');
  return { info, projects: projects.sort((a, b) => Number(b.sourceKind === 'main') - Number(a.sourceKind === 'main') || a.label.localeCompare(b.label, 'ru')) };
}

async function createProjectWorktree(ctx, branch, options = {}) {
  if (ctx.scope === '.' || path.basename(ctx.metadataRoot) !== 'src' || !await exists(path.join(ctx.project, 'src/Configuration/Configuration.mdo'))) {
    throw new Error('Для worktree выберите отдельный проект EDT в подкаталоге репозитория.');
  }
  const validated = (await core.git(ctx.repo, ['check-ref-format', '--branch', branch], ctx.executable)).trim();
  if (validated !== branch) throw new Error('Укажите буквальное имя ветки без сокращений Git.');
  if (branch.startsWith('-')) throw new Error('Некорректное имя ветки.');
  if ((await core.git(ctx.repo, ['branch', '--show-current'], ctx.executable)).trim() !== ctx.branch) throw new Error('Исходная ветка изменилась. Повторите команду.');
  await core.ensureClean(ctx);
  const info = await repositoryInfo(ctx);
  const requestedRoot = path.resolve(options.root || defaultRoot());
  await fs.mkdir(requestedRoot, { recursive: true });
  const root = await fs.realpath(requestedRoot);
  const target = path.join(root, `1c-${slug(ctx.label)}-${hash(`${info.common}\0${ctx.scope}\0${branch}`)}`, path.basename(info.main));
  if (core.isWithin(info.main, target)) throw new Error('Worktree должен находиться вне исходной рабочей папки.');
  const occupied = info.worktrees.find(entry => entry.branch === branch);
  if (occupied) {
    // Branch renaming does not move its worktree. Identify our checkout by its
    // project marker, rather than recomputing its path from the new branch name.
    const actual = await fs.realpath(occupied.path);
    const markerPath = path.resolve(actual, (await core.git(actual, ['rev-parse', '--git-path', 'one-c-project.json'], ctx.executable)).trim());
    if (await exists(markerPath)) {
      const marker = JSON.parse(await fs.readFile(markerPath, 'utf8'));
      if (marker.scope === ctx.scope && marker.common === info.common) return result(actual, true);
    }
    throw new Error(`Ветка «${branch}» уже открыта в ${occupied.path}. Выберите другое имя ветки.`);
  }
  if (await exists(target)) throw new Error(`Каталог уже существует: ${target}. Его содержимое не изменено.`);
  let branchExists;
  try { await core.git(ctx.repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], ctx.executable); branchExists = true; }
  catch (error) { if (error.exitCode !== 1) throw error; branchExists = false; }
  const base = (await core.git(ctx.repo, ['rev-parse', 'HEAD'], ctx.executable)).trim();
  const tracked = await core.git(ctx.repo, ['ls-tree', '--name-only', base, '--', ...core.scopeArgs(ctx.scope)], ctx.executable);
  if (!tracked.trim()) throw new Error('Проект ещё не сохранён в коммите. Сначала зафиксируйте его.');
  await fs.mkdir(path.dirname(target), { recursive: true });
  await core.git(ctx.repo, ['worktree', 'add', '--no-checkout', ...(branchExists ? [] : ['-b', branch]), target, branchExists ? branch : base], ctx.executable);
  try {
    await core.git(target, ['sparse-checkout', 'set', '--cone', '--', ctx.scope], ctx.executable);
    await core.git(target, ['checkout', branch], ctx.executable);
    if (!await exists(path.join(target, ctx.scope, 'src/Configuration/Configuration.mdo'))) throw new Error('В выбранной ветке отсутствует проект EDT.');
    const markerPath = (await core.git(target, ['rev-parse', '--git-path', 'one-c-project.json'], ctx.executable)).trim();
    await fs.writeFile(path.resolve(target, markerPath), JSON.stringify({ scope: ctx.scope, common: info.common }, null, 2));
    return result(target, false);
  } catch (error) {
    throw new Error(`${error.message}\nНовая рабочая папка сохранена: ${target}. Исходная папка не изменена.`);
  }
  function result(repo, reused) { return { repo, project: path.join(repo, ctx.scope), metadataRoot: path.join(repo, ctx.scope, 'src'), branch, scope: ctx.scope, reused, common: info.common }; }
}

async function buildMetadataView(ctx, selections = [], options = {}) {
  const { info, projects } = await discoverEdtProjects(ctx);
  const requestedRoot = path.resolve(options.root || defaultRoot());
  await fs.mkdir(requestedRoot, { recursive: true });
  const root = await fs.realpath(requestedRoot);
  const lockKey = `${root}\0${info.id}`;
  const previous = viewLocks.get(lockKey) || Promise.resolve();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  viewLocks.set(lockKey, gate);
  await previous;
  try {
  const view = path.join(root, '1c-metadata-views', `${slug(path.basename(info.main))}-${info.id}`);
  const manifestPath = path.join(view, '.one-c-git-view.json');
  let manifest;
  if (await exists(view)) {
    if (!await exists(manifestPath)) throw new Error(`Каталог не принадлежит дополнению: ${view}`);
    manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    if (manifest.common !== info.common || manifest.version !== 1) throw new Error('Некорректный манифест рабочей области worktree.');
  } else {
    await fs.mkdir(view, { recursive: true });
    manifest = { version: 1, common: info.common, main: info.main, projects: {} };
    await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), { flag: 'wx' });
  }
  for (const selection of selections) {
    if (!projects.some(project => project.scope === selection.scope)) throw new Error(`Проект отсутствует в исходной рабочей папке: ${selection.scope}`);
    if (selection.common !== info.common) throw new Error('Выбран worktree другого репозитория.');
    manifest.projects[selection.scope] = { metadataRoot: await fs.realpath(selection.metadataRoot), repo: selection.repo };
  }
  manifest.roots = projects.map(source => source.scope);
  // Each facade directory is physical; only its src is a junction. Platform Tools
  // discovers its EDT marker without needing to enumerate directory symlinks.
  for (const source of projects) {
    const target = await fs.realpath(manifest.projects[source.scope]?.metadataRoot || source.metadataRootAbs);
    const wrapper = path.join(view, source.scope);
    if (!core.isWithin(view, wrapper) || path.dirname(wrapper) !== view) throw new Error('Недопустимый каталог проекта.');
    await fs.mkdir(wrapper, { recursive: true });
    const link = path.join(wrapper, 'src');
    if (await exists(link)) {
      const stat = await fs.lstat(link);
      if (!stat.isSymbolicLink()) throw new Error(`Каталог не является управляемой ссылкой: ${link}`);
      const current = await fs.realpath(link);
      if (current !== target) {
        // Only a junction is replaced. Never remove a real directory or its contents.
        await fs.unlink(link);
        await fs.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
      }
    } else await fs.symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    const projectFile = path.join(path.dirname(target), '.project');
    if (await exists(projectFile) && !await exists(path.join(wrapper, '.project'))) await fs.copyFile(projectFile, path.join(wrapper, '.project'));
    const settings = path.join(path.dirname(target), '.settings');
    const settingsLink = path.join(wrapper, '.settings');
    if (await exists(settings)) {
      if (await exists(settingsLink) && (await fs.realpath(settingsLink)) !== (await fs.realpath(settings))) {
        if (!(await fs.lstat(settingsLink)).isSymbolicLink()) throw new Error(`Каталог настроек не является управляемой ссылкой: ${settingsLink}`);
        await fs.unlink(settingsLink);
      }
      if (!await exists(settingsLink)) await fs.symlink(settings, settingsLink, process.platform === 'win32' ? 'junction' : 'dir');
    }
  }
  // A lightweight project marker makes the composite folder a Platform Tools project.
  if (!await exists(path.join(view, 'packagedef'))) await fs.writeFile(path.join(view, 'packagedef'), '// Рабочая область проектов 1С из Git worktree.\n');
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  return { path: view, manifest, sources: projects.map(source => ({ ...source, metadataRootAbs: path.join(view, source.scope, 'src'), configurationXmlAbs: path.join(view, source.scope, 'src/Configuration/Configuration.mdo') })) };
  } finally {
    release();
    if (viewLocks.get(lockKey) === gate) viewLocks.delete(lockKey);
  }
}

module.exports = { createProjectWorktree, buildMetadataView, discoverEdtProjects, repositoryInfo, parseWorktrees, slug, defaultRoot };
