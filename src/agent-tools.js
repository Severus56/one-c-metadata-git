'use strict';
const { z } = require('zod');
const projectId = z.string().min(1).max(64).describe('ID проекта из one_c_git_projects; путь вместо ID не принимается.');
const branch = z.string().min(1).max(240);
const project = { projectId };
const mutation = { projectId, expectedBranch: branch.describe('Текущая ветка из последнего status/projects. При несовпадении операция отклоняется.') };
const remote = z.string().min(1).max(200).optional();
const specs = [
  ['projects', 'Проекты открытого окна, их ID, ветки и рабочие папки.', {}, true],
  ['status', 'Состояние выбранного проекта и его рабочей папки Git.', project, true],
  ['changes', 'Изменённые файлы только выбранного проекта.', project, true],
  ['diff', 'Diff выбранного проекта относительно HEAD, включая индекс. Ограниченный вывод.', project, true],
  ['history', 'Последние коммиты выбранного проекта.', { ...project, limit: z.number().int().min(1).max(100).default(40) }, true],
  ['branches', 'Локальные ветки и рабочие папки, в которых они заняты.', project, true],
  ['worktrees', 'Рабочие папки общего Git-репозитория.', project, true],
  ['releases', 'До 200 локальных релизных тегов с точными коммитами. При отсутствии тега сначала получите его через Git.', project, true],
  ['create_hotfix', 'Новая hotfix-ветка и полный worktree выбранного релизного тега. Никаких изменений из текущей ветки; окно не открывается.', { ...mutation, tag: branch, expectedTagCommit: z.string().regex(/^[a-f0-9]{40,64}$/), branch }, false],
  ['commit', 'Зафиксировать текущие изменения только выбранного проекта. Чужой индекс сохраняется.', { ...mutation, message: z.string().trim().min(1).max(4096) }, false],
  ['create_branch', 'Создать ветку и переключить выбранную рабочую папку. Нужен чистый каталог.', { ...mutation, branch }, false],
  ['checkout', 'Переключить выбранную рабочую папку на существующую локальную ветку. Нужен чистый каталог.', { ...mutation, branch }, false],
  ['create_worktree', 'Создать sparse worktree проекта EDT и составную папку метаданных. Новое окно не открывается.', { ...mutation, branch }, false],
  ['split_worktrees', 'Создать отдельные worktree выбранных проектов одного репозитория и общую папку метаданных.', { items: z.array(z.object({ ...mutation, branch }).strict()).min(1).max(50) }, false],
  ['publish_branch', 'Первый push текущей ветки и настройка upstream. Без force.', { ...mutation, remote }, false],
  ['push', 'Отправить текущую ветку в её upstream; без upstream требуется remote. Без force.', { ...mutation, remote }, false],
  ['fetch', 'Получить удалённые ссылки. Рабочие файлы не меняются.', { ...mutation, remote }, false],
  ['pull', 'Получить upstream и обновить ветку только fast-forward. Нужен чистый каталог.', mutation, false],
  ['remote', 'Получить веб-адрес Git-сервера без учётных данных.', { ...project, remote }, true],
  ['open_workspace', 'Открыть составную рабочую папку worktree в новом окне VS Code.', mutation, false]
];
const tools = specs.map(([name, description, shape, readOnly]) => ({ name: `one_c_git_${name}`, description, schema: z.object(shape).strict(), readOnly }));
const byName = new Map(tools.map(tool => [tool.name, tool]));
function parseCall(name, args) {
  const tool = byName.get(name);
  if (!tool) throw new Error(`Неизвестный MCP-инструмент: ${name}`);
  return { tool, args: tool.schema.parse(args ?? {}) };
}
module.exports = { tools, parseCall };
