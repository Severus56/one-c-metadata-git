'use strict';
const core = require('./core');

async function optionalConfig(ctx, key) {
  try { return (await core.git(ctx.repo, ['config', '--get', key], ctx.executable)).trim(); }
  catch (error) { if (error.exitCode === 1) return undefined; throw error; }
}

async function getPushState(ctx) {
  const branch = (await core.git(ctx.repo, ['branch', '--show-current'], ctx.executable)).trim();
  if (!branch) throw new Error('Сначала переключитесь на именованную ветку.');
  if (branch !== ctx.branch) throw new Error('Текущая ветка изменилась. Повторите отправку.');
  try { await core.git(ctx.repo, ['rev-parse', '--verify', '--quiet', 'HEAD'], ctx.executable); }
  catch (error) {
    if (error.exitCode === 1) throw new Error('В репозитории пока нет ни одного коммита. Создайте первый коммит перед публикацией ветки.');
    throw error;
  }
  const remote = await optionalConfig(ctx, `branch.${branch}.remote`);
  const ref = await optionalConfig(ctx, `branch.${branch}.merge`);
  const upstream = remote && ref?.startsWith('refs/heads/') ? { remote, ref } : undefined;
  return { branch, upstream };
}

async function sendBranch(ctx, repository, target) {
  await getPushState(ctx); // Recheck after the remote picker and confirmation.
  const remote = repository.state.remotes.find(item => item.name === target.remote && !item.isReadOnly);
  if (!remote) throw new Error('Выбранный remote недоступен для отправки. Проверьте настройки Git.');
  if (!target.ref.startsWith('refs/heads/')) throw new Error('Можно отправлять только ветки refs/heads/.');
  await core.git(ctx.repo, ['check-ref-format', target.ref], ctx.executable);
  const refspec = `refs/heads/${ctx.branch}:${target.ref}`;
  // Explicit refspec creates a remote branch even with zero new commits and no upstream.
  // VS Code supplies its credential handling; no force and no implicit commit/stage.
  await repository.push(target.remote, refspec, target.setUpstream === true);
  await repository.status();
  if (target.setUpstream) {
    const updated = await getPushState(ctx);
    if (updated.upstream?.remote !== target.remote || updated.upstream?.ref !== target.ref) {
      throw new Error('Отправка завершена, но upstream не настроен. Проверьте привязку ветки в панели Git.');
    }
  }
}

module.exports = { getPushState, sendBranch };
