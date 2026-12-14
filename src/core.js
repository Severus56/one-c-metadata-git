'use strict';
const path = require('node:path');
const fs = require('node:fs/promises');
const { execFile } = require('node:child_process');

function gitEnvironment(input = process.env) {
  const env = { ...input, GIT_TERMINAL_PROMPT: '0' };
  // Some launchers inherit COUNT/KEY without VALUE. Git refuses every command in that case.
  if (env.GIT_CONFIG_COUNT !== undefined) {
    const count = Number(env.GIT_CONFIG_COUNT);
    const pairs = [];
    if (Number.isInteger(count) && count >= 0 && count <= 1000) {
      for (let i = 0; i < count; i++) {
        const key = env[`GIT_CONFIG_KEY_${i}`];
        const value = env[`GIT_CONFIG_VALUE_${i}`];
        if (typeof key === 'string' && key && typeof value === 'string') pairs.push([key, value]);
      }
    }
    for (const key of Object.keys(env)) if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(key)) delete env[key];
    env.GIT_CONFIG_COUNT = String(pairs.length);
    pairs.forEach(([key, value], i) => { env[`GIT_CONFIG_KEY_${i}`] = key; env[`GIT_CONFIG_VALUE_${i}`] = value; });
  }
  return env;
}

function git(cwd, args, executable = 'git') {
  return new Promise((resolve, reject) => {
    execFile(executable, ['-c', 'core.longpaths=true', '-c', 'core.quotepath=false', '-C', cwd, ...args], {
      encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024,
      env: gitEnvironment()
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = stderr.trim() || stdout.trim() || error.message;
        const failure = new Error(detail);
        failure.exitCode = error.code;
        reject(failure);
      } else resolve(stdout);
    });
  });
}

async function exists(file) {
  try { await fs.access(file); return true; } catch { return false; }
}

function isWithin(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
}

async function resolveContext(node, executable = 'git') {
  if (!node || !['main', 'extension'].includes(node.sourceKind) || typeof node.metadataRootAbs !== 'string') {
    throw new Error('Нажмите правой кнопкой на конфигурацию или расширение в дереве «1С: Метаданные».');
  }
  // Git expands junctions and Windows 8.3 paths; compare the same canonical paths.
  const metadataRoot = await fs.realpath(path.resolve(node.metadataRootAbs));
  const repo = await fs.realpath((await git(metadataRoot, ['rev-parse', '--show-toplevel'], executable)).trim());
  let project = metadataRoot;
  // EDT stores metadata in <project>/src; include its .project and .settings as well.
  for (let cursor = metadataRoot; isWithin(repo, cursor); cursor = path.dirname(cursor)) {
    if (await exists(path.join(cursor, '.project'))) { project = cursor; break; }
    if (path.resolve(cursor) === path.resolve(repo)) break;
  }
  if (!isWithin(repo, project)) throw new Error('Каталог проекта находится за пределами репозитория.');
  const scope = path.relative(repo, project).split(path.sep).join('/') || '.';
  const branch = (await git(repo, ['branch', '--show-current'], executable)).trim();
  const label = typeof node.label === 'string' ? node.label : node.label?.label || path.basename(project);
  return { repo, project, metadataRoot, scope, branch, label, executable };
}

function literalScope(scope) { return `:(literal)${scope}`; }
function scopeArgs(scope) { return scope === '.' ? ['.'] : [literalScope(scope)]; }

function parseStatus(text) {
  const tokens = text.split('\0');
  const result = [];
  for (let i = 0; i < tokens.length; i++) {
    if (!tokens[i]) continue;
    const status = tokens[i].slice(0, 2);
    const file = tokens[i].slice(3);
    const oldPath = /[RC]/.test(status) ? tokens[++i] : undefined;
    result.push({ status, path: file, oldPath });
  }
  return result;
}

async function changes(ctx, wholeRepository = false) {
  return parseStatus(await git(ctx.repo, [
    'status', '--porcelain=v1', '-z', '--untracked-files=all',
    ...(wholeRepository ? [] : ['--', ...scopeArgs(ctx.scope)])
  ], ctx.executable));
}

async function commitProject(ctx, message) {
  if (!message.trim()) throw new Error('Введите сообщение коммита.');
  if (!ctx.branch) throw new Error('Для коммита сначала переключитесь на именованную ветку.');
  if ((await git(ctx.repo, ['branch', '--show-current'], ctx.executable)).trim() !== ctx.branch) {
    throw new Error('Текущая ветка изменилась. Повторите команду коммита.');
  }
  const pending = await changes(ctx);
  if (!pending.length) throw new Error('В выбранном проекте нет изменений.');
  if (pending.some(item => /U/.test(item.status) || ['AA', 'DD'].includes(item.status))) {
    throw new Error('Сначала разрешите конфликты выбранного проекта.');
  }
  // A rename across project boundaries cannot safely be committed as a project-only change.
  for (const item of await changes(ctx, true)) {
    if (item.oldPath) {
      const currentInside = isWithin(ctx.project, path.resolve(ctx.repo, item.path));
      const previousInside = isWithin(ctx.project, path.resolve(ctx.repo, item.oldPath));
      if (currentInside !== previousInside) throw new Error('Есть перенос файлов между проектами. Выполните общий коммит через панель Git.');
    }
  }
  await git(ctx.repo, ['add', '-A', '--', ...scopeArgs(ctx.scope)], ctx.executable);
  // --only excludes staged changes belonging to other projects, without clearing their index.
  return git(ctx.repo, ['commit', '--only', '-m', message.trim(), '--', ...scopeArgs(ctx.scope)], ctx.executable);
}

async function ensureClean(ctx) {
  if ((await changes(ctx, true)).length) {
    throw new Error('В репозитории есть незакоммиченные изменения. Сначала сохраните их коммитом или stash через панель Git.');
  }
  for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']) {
    const location = (await git(ctx.repo, ['rev-parse', '--git-path', marker], ctx.executable)).trim();
    if (await exists(path.resolve(ctx.repo, location))) throw new Error('В репозитории не завершена операция Git. Завершите её через панель Git.');
  }
}

function remoteWebUrl(remote) {
  let url = remote.trim();
  const scp = url.match(/^[^/@\s]+@([^/:\s]+):(.+)$/);
  if (scp) url = `https://${scp[1]}/${scp[2]}`;
  else {
    const parsed = new URL(url);
    if (!['http:', 'https:', 'ssh:'].includes(parsed.protocol)) throw new Error('Для этого remote нет веб-адреса.');
    if (parsed.protocol === 'ssh:') return `https://${parsed.hostname}${parsed.pathname}`.replace(/\/+$/, '').replace(/\.git$/, '');
    parsed.username = ''; parsed.password = '';
    url = parsed.toString();
  }
  return url.replace(/\/+$/, '').replace(/\.git$/, '');
}

module.exports = { git, gitEnvironment, resolveContext, isWithin, scopeArgs, parseStatus, changes, commitProject, ensureClean, remoteWebUrl };
