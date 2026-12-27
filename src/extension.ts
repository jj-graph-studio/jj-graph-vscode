import * as vscode from 'vscode';
import { registerBigGraph } from './bigGraph';
import { registerDescribe } from './describe';
import { registerDiff } from './diff';
import { isWorkspaceFileUri } from './jjClient';
import { registerMiniGraph } from './miniGraph';
import { hasJjDirectory } from './repository';
import { registerScm } from './scm';
import { registerSelection } from './selection';

export function activate(context: vscode.ExtensionContext): void {
  registerDiff(context);
  const openDescribe = registerDescribe(context);

  let refreshMini: () => void = () => {};
  let refreshScm: () => void = () => {};
  let bigGraph: { refreshOthers(origin?: unknown): void } = { refreshOthers() {} };
  let updateStatus: () => Promise<void> = async () => {};

  const refreshGraphs = (_cwd: string, origin?: unknown) => {
    refreshScm();
    refreshMini();
    bigGraph.refreshOthers(origin);
    void updateStatus();
  };

  bigGraph = registerBigGraph(context, openDescribe, refreshGraphs);
  refreshMini = registerMiniGraph(context, openDescribe, refreshGraphs);
  refreshScm = registerScm(context, refreshGraphs, openDescribe);
  registerSelection(context, refreshGraphs);

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, -100);
  status.name = 'JJ Graph Studio';
  status.text = '$(git-graph) JJ Graph';
  status.tooltip = 'Open JJ Graph Studio';
  status.command = 'jjGraphStudio.open';
  context.subscriptions.push(status);

  updateStatus = async () => {
    const folders = (vscode.workspace.workspaceFolders || []).filter((f) => isWorkspaceFileUri(f.uri));
    for (const folder of folders) {
      if (await hasJjDirectory(folder.uri.fsPath)) {
        status.show();
        return;
      }
    }
    status.hide();
  };

  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => void updateStatus()));
  void updateStatus();
}
