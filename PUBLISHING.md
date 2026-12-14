# Первая публикация

## GitHub

Исходники предназначены для отдельного публичного репозитория `Severus56/one-c-metadata-git`.
Публикуется содержимое этого каталога, включая `src`, `test`, `scripts`, `.github`, документацию, `package.json` и lock-файл. Рабочие базы, конфигурации 1С, данные компании и каталог родительского рабочего пространства не включаются.

## Visual Studio Marketplace

1. Войдите своим Microsoft-аккаунтом на https://marketplace.visualstudio.com/manage.
2. Выберите принадлежащего вам издателя или создайте его. Требуется именно Publisher **ID**, а не отображаемое имя или GitHub-логин.
3. Выполните `npm run publisher:set -- <Publisher-ID>` и закоммитьте изменение `package.json`.
4. В управлении издателем создайте политику **Trusted Publishing**:
   - Repository owner: `Severus56`
   - Repository: `one-c-metadata-git`
   - Workflow: `publish.yml`
   - Environment: оставьте пустым (workflow не использует environment).
5. В GitHub → Actions запустите **Publish to Visual Studio Marketplace** из основной ветки.
6. После успеха проверьте страницу `https://marketplace.visualstudio.com/items?itemName=<Publisher-ID>.one-c-metadata-git` и установку на чистом профиле VS Code.

Скрипт `publish:check` блокирует публикацию с временным `alpha-soft-local`. Права на указанный ID и политику проверяет сам Marketplace. Workflow использует OIDC и не требует сохранять PAT в GitHub Secrets.

Вместо автоматизации можно собрать `npm run package` после установки правильного Publisher ID и загрузить VSIX через управление Marketplace.

Publisher ID является частью идентификатора расширения. После перехода с локальной сборки `alpha-soft-local.one-c-metadata-git` удалите её перед установкой магазинной версии с другим ID, чтобы два дополнения не регистрировали одинаковые команды.

Перед следующей публикацией увеличьте `version` в `package.json`, обновите `CHANGELOG.md` и дождитесь успешного CI. Уже опубликованную версию нельзя заменить тем же номером.

Документация Microsoft: https://code.visualstudio.com/api/working-with-extensions/publishing-extension
