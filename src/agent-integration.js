'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { startAgentBridge } = require('./agent-bridge');
const { createAgentService } = require('./agent-service');

function registerAgentIntegration(vscode, extensionContext, { inventory, gitApi, apiRepo, busy, output, showDocument }) {
  const registry = path.join(extensionContext.globalStorageUri.fsPath, 'mcp');
  const serverPath = path.join(extensionContext.extensionPath, 'dist', 'mcp-server.js');
  const launcher = path.join(registry, 'launcher.cjs');
  const version = extensionContext.extension.packageJSON.version;
  let disposed = false;
  const service = createAgentService({
    getSources: () => inventory.getSources(), getGitPath: async () => (await gitApi()).git.path, apiRepo, busy,
    openWorkspace: folder => vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(folder), { forceNewWindow: true }),
    log: message => output.appendLine(message)
  });
  const ready = (async () => {
    await fs.mkdir(registry, { recursive: true, mode: 0o700 });
    // A stable bundled launcher keeps external client configurations valid after an update.
    const temporary = path.join(registry, `launcher-${process.pid}-${Date.now()}.tmp`);
    await fs.copyFile(serverPath, temporary);
    await fs.rename(temporary, launcher);
    const bridge = await startAgentBridge({ registry, version,
      workspaces: (vscode.workspace.workspaceFolders || []).filter(folder => folder.uri.scheme === 'file').map(folder => folder.uri.fsPath),
      invoke: (name, args) => service.invoke(name, args), isTrusted: () => vscode.workspace.isTrusted, log: message => output.appendLine(message)
    });
    if (disposed) await bridge.dispose();
    else output.appendLine('MCP: локальный канал готов. В VS Code доступен сервер «1С: Git MCP».');
    return bridge;
  })();
  // Keep the rejection handled even when a client never asks for definitions.
  void ready.catch(error => output.appendLine(`MCP: ${error.message}`));
  extensionContext.subscriptions.push({ dispose() { disposed = true; void ready.then(bridge => bridge.dispose()).catch(() => {}); } });
  extensionContext.subscriptions.push(vscode.commands.registerCommand('oneCGit.mcpConfig', async () => {
    try {
      const bridge = await ready;
      const folder = vscode.workspace.workspaceFolders?.find(folder => folder.uri.scheme === 'file');
      if (!folder) throw new Error('Откройте папку проекта в этом окне.');
      const config = { mcpServers: { 'one-c-git': { command: 'node', args: [launcher, '--registry', registry, '--workspace', folder.uri.fsPath] } } };
      const exact = { mcpServers: { 'one-c-git': { command: 'node', args: [launcher, '--connection', bridge.file] } } };
      const toml = `[mcp_servers.one-c-git]\ncommand = "node"\nargs = ${JSON.stringify(config.mcpServers['one-c-git'].args)}\n`;
      await showDocument(`# 1С: Git MCP\n\nVS Code обнаруживает сервер автоматически: MCP: List Servers → 1С: Git MCP.\n\nДля Cursor / Claude Desktop и других stdio-клиентов (Node.js 22+):\n\n${JSON.stringify(config, null, 2)}\n\nДля Codex (~/.codex/config.toml):\n\n${toml}\nЕсли та же папка открыта в нескольких окнах, используйте привязку к текущему окну (действует до его перезагрузки):\n\n${JSON.stringify(exact, null, 2)}\n\nОкно VS Code должно оставаться открытым и доверенным. Начните с one_c_git_projects, затем one_c_git_status. Изменяющие инструменты требуют projectId и expectedBranch.\n`, 'markdown', 'Подключение MCP 1С Git');
    } catch (error) { void vscode.window.showErrorMessage(`1С: Git MCP — ${error.message}`); }
  }));
  if (vscode.lm?.registerMcpServerDefinitionProvider && vscode.McpStdioServerDefinition) {
    const changed = new vscode.EventEmitter();
    const provider = { onDidChangeMcpServerDefinitions: changed.event, async provideMcpServerDefinitions() {
      if (disposed || !vscode.workspace.isTrusted) return [];
      const bridge = await ready;
      if (disposed) return [];
      return [new vscode.McpStdioServerDefinition('1С: Git MCP', process.execPath, [serverPath, '--connection', bridge.file], { ELECTRON_RUN_AS_NODE: '1' }, version)];
    } };
    extensionContext.subscriptions.push(changed, vscode.lm.registerMcpServerDefinitionProvider('oneCGit.mcp', provider));
    void ready.then(() => { if (!disposed) changed.fire(); }).catch(() => {});
  }
  return { async getConnectionFile() { return (await ready).file; } };
}
module.exports = { registerAgentIntegration };
