'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const core = require('./core');
const { repositoryInfo, defaultRoot, slug } = require('./worktrees');
const { readSource } = require('./projects');

async function optionalFile(file) {
  try { return await fs.readFile(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}
async function resolveRelease(ctx, tag) {
  await core.git(ctx.repo, ['check-ref-format', `refs/tags/${tag}`], ctx.executable);
  const ref = `refs/tags/${tag}`;
  const tagObject = (await core.git(ctx.repo, ['rev-parse', '--verify', ref], ctx.executable)).trim();
  const commit = (await core.git(ctx.repo, ['rev-parse', '--verify', `${ref}^{commit}`], ctx.executable)).trim();
  return { tag, commit, tagObject };
}
async function listReleases(ctx) {
  const raw = await core.git(ctx.repo, ['for-each-ref', '--sort=-creatordate', '--count=200', '--format=%(refname:strip=2)%00%(objectname)%00%(*objectname)%00%(objecttype)%00%(*objecttype)%00%(creatordate:iso-strict)', 'refs/tags/'], ctx.executable);
  const releases = [];
  for (const line of raw.trim().split('\n').filter(Boolean)) {
    const [tag, tagObject, peeled, type, peeledType, createdAt] = line.split('\0');
    if (type === 'commit') releases.push({ tag, tagObject, commit: tagObject, createdAt });
    else if (type === 'tag' && peeledType === 'commit') releases.push({ tag, tagObject, commit: peeled, createdAt });
    else if (type === 'tag') {
      try { releases.push({ ...await resolveRelease(ctx, tag), createdAt }); } catch { /* Tags of trees/blobs cannot start a hotfix. */ }
    }
  }
  return releases;
}
async function hotfixMetadata(ctx) {
  const file = (await core.git(ctx.repo, ['rev-parse', '--git-path', 'one-c-hotfix.json'], ctx.executable)).trim();
  const text = await optionalFile(path.resolve(ctx.repo, file));
  if (!text) return undefined;
  const value = JSON.parse(text);
  return value.version === 1 ? value : undefined;
}
async function createHotfixWorktree(ctx, tag, branch, options = {}) {
  if (!branch.startsWith('hotfix/') || branch === 'hotfix/' || (await core.git(ctx.repo, ['check-ref-format', '--branch', branch], ctx.executable)).trim() !== branch) throw new Error('Имя срочной ветки должно начинаться с hotfix/ и быть корректным именем Git.');
  if ((await core.git(ctx.repo, ['branch', '--show-current'], ctx.executable)).trim() !== ctx.branch) throw new Error('Исходная ветка изменилась. Повторите команду.');
  const release = await resolveRelease(ctx, tag);
  if (options.expectedCommit && release.commit !== options.expectedCommit) throw new Error('Тег релиза изменился после выбора. Получите список релизов повторно.');
  const scope = ctx.scope === '.' ? '' : `${ctx.scope}/`;
  await core.git(ctx.repo, ['cat-file', '-e', `${release.commit}:${scope}src/Configuration/Configuration.mdo`], ctx.executable);
  const info = await repositoryInfo(ctx);
  const occupied = info.worktrees.find(entry => entry.branch === branch);
  if (occupied) {
    const repo = await fs.realpath(occupied.path);
    const marker = await hotfixMetadata({ ...ctx, repo });
    if (marker?.common === info.common && marker.baseCommit === release.commit && marker.tag === tag) return result(repo, true);
    throw new Error(`Ветка «${branch}» уже занята в ${occupied.path}.`);
  }
  try { await core.git(ctx.repo, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], ctx.executable); }
  catch (error) { if (error.exitCode === 1) return create(); throw error; }
  throw new Error(`Ветка «${branch}» уже существует. Для hotfix нужна новая ветка.`);

  async function create() {
    const requestedRoot = path.resolve(options.root || defaultRoot());
    await fs.mkdir(requestedRoot, { recursive: true });
    const root = await fs.realpath(requestedRoot);
    const key = createHash('sha256').update(`${info.common}\0${branch}\0${release.commit}`).digest('hex').slice(0, 10);
    const target = path.join(root, `1c-hotfix-${slug(ctx.label)}-${key}`, path.basename(info.main));
    if (core.isWithin(info.main, target)) throw new Error('Worktree hotfix должен находиться вне исходной рабочей папки.');
    try { await fs.lstat(target); throw new Error(`Каталог уже существует: ${target}`); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await fs.mkdir(path.dirname(target), { recursive: true });
    // Pin the peeled commit, not a mutable tag name, and materialize the complete
    // release: a hotfix must not mix a tagged extension with a newer configuration.
    await core.git(ctx.repo, ['worktree', 'add', '-b', branch, target, release.commit], ctx.executable);
    const repo = await fs.realpath(target);
    const marker = (await core.git(repo, ['rev-parse', '--git-path', 'one-c-hotfix.json'], ctx.executable)).trim();
    await fs.writeFile(path.resolve(repo, marker), JSON.stringify({ version: 1, common: info.common, tag, baseCommit: release.commit, tagObject: release.tagObject }, null, 2));
    return result(repo, false);
  }
  function result(repo, reused) { return { repo, workspace: repo, project: path.resolve(repo, ctx.scope), metadataRoot: path.resolve(repo, ctx.scope, 'src'), branch, tag, baseCommit: release.commit, common: info.common, reused }; }
}
async function sourcesInHotfix(result) {
  const sources = [];
  const rootFile = path.join(result.repo, 'src/Configuration/Configuration.mdo');
  const rootText = await optionalFile(rootFile);
  if (rootText) sources.push(await readSource(rootFile));
  else for (const entry of await fs.readdir(result.repo, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const file = path.join(result.repo, entry.name, 'src/Configuration/Configuration.mdo');
    if (await optionalFile(file)) sources.push(await readSource(file));
  }
  return sources.filter(Boolean);
}
module.exports = { listReleases, resolveRelease, createHotfixWorktree, hotfixMetadata, sourcesInHotfix };
