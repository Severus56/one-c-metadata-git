'use strict';
const { apply } = require('../scripts/platform-editor-bridge');

function registerBridgeMaintenance(vscode, extensionContext, output, setState) {
  let running = false;
  let disposed = false;
  const checked = new Set();
  async function check() {
    const extension = vscode.extensions.getExtension('yellow-hammer.1c-platform-tools');
    if (disposed || running || !extension?.extensionPath) return;
    if (extension.exports?.getActiveMetadataUri) { setState({ kind: 'ready' }); return; }
    const key = `${extension.extensionPath}:${extension.packageJSON.version}`;
    if (checked.has(key)) return;
    checked.add(key);
    running = true;
    try {
      const result = await apply(extension.extensionPath);
      output.appendLine(`Связь с карточками: ${result}`);
      if (disposed) return;
      setState({ kind: 'reload', message: 'Связь с карточками установлена. Сохраните изменения и перезагрузите окно VS Code.' });
      const choice = await vscode.window.showInformationMessage('1С: Git — связь с карточками готова. Сохраните изменения и перезагрузите окно, чтобы появился проект активной карточки.', 'Перезагрузить окно');
      if (!disposed && choice) await vscode.commands.executeCommand('workbench.action.reloadWindow');
    } catch (error) {
      output.appendLine(`Связь с карточками: ${error.message}`);
      if (!disposed) setState({ kind: 'unsupported', message: 'Эта версия Platform Tools не поддерживает связь с карточками. Модули и XML работают. Подробности — в журнале «1С: Git».' });
    } finally { running = false; }
  }
  extensionContext.subscriptions.push({ dispose() { disposed = true; } });
  if (vscode.extensions.onDidChange) extensionContext.subscriptions.push(vscode.extensions.onDidChange(() => { void check(); }));
  void check();
}
module.exports = { registerBridgeMaintenance };
