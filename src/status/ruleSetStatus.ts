// src/status/ruleSetStatus.ts
import * as vscode from 'vscode';
import * as path from 'path';
import { createRulesetWatcherForDir, getFirstWorkspaceRootFsPath, resolveEffectiveRuleDirForWorkspaceRoot } from '../rulesetsManager.js';

type Options = {
  onRulesChanged?: () => void;
  onSetBaseline?: () => Promise<boolean> | boolean;
};

export function activateRuleSetStatusBar(context: vscode.ExtensionContext, opts: Options = {}) {
  let current: 'create' | 'update' =
    (vscode.workspace.getConfiguration('yangeditor').get('ruleSet') as 'create' | 'update') || 'create';

  const bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 50);
  bar.command = 'yang.toggleRuleSet';
  context.subscriptions.push(bar);

  const baselineBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 49);
  baselineBar.command = 'yang.ruleSet.setBaseline';
  context.subscriptions.push(baselineBar);

  const aiBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 47);
  aiBar.command = 'yang.ai.explainUpdateRisk';
  context.subscriptions.push(aiBar);

  const render = () => {
    bar.text = `$(gear) Rule Set: baseline + ${current}`;
    bar.tooltip = 'Click to switch rule set';
    bar.show();
    const ed = vscode.window.activeTextEditor;
    const isYang = !!ed && ed.document.languageId === 'yang';
    if (current === 'update' && isYang) {
      baselineBar.text = '$(save) Set as baseline';
      baselineBar.tooltip = 'Capture current file content as baseline (click again to update)';
      baselineBar.show();
      aiBar.text = '$(lightbulb) AI change summary';
      aiBar.tooltip = 'YANG: Explain update risk for this file (AI)';
      aiBar.show();
    } else {
      baselineBar.hide();
      aiBar.hide();
    }
  };

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('yangeditor.ruleSet')) {
        current =
          (vscode.workspace.getConfiguration('yangeditor').get('ruleSet') as 'create' | 'update') || 'create';
        render();
      }
      if (e.affectsConfiguration('yangeditor.ruleDir')) {
        recreateRulesWatcher();
        // Ensure server revalidates with the new directory.
        try { opts.onRulesChanged?.(); } catch {}
      }
    }),
    vscode.window.onDidChangeActiveTextEditor(() => render())
  );

  // Watch the *effective* rulesets directory (either user-configured yangeditor.ruleDir or the default
  // .vscode/yang-lint/rulesets). This avoids hard-coding "rulesets/" and supports a dynamic ruleDir.
  let rulesWatcher: vscode.FileSystemWatcher | undefined;

  const resolveEffectiveRulesDirFsPath = (): string | null => {
    const root = getFirstWorkspaceRootFsPath();
    if (!root) return null;
    return resolveEffectiveRuleDirForWorkspaceRoot(root).effectiveFsPath;
  };

  const reload = (uri?: vscode.Uri) => {
    const name = uri?.fsPath ? path.basename(uri.fsPath) : 'rulesets';
    vscode.window.showInformationMessage(`YANG Lint: reloaded updated rules from ${name}.`);
    try { opts.onRulesChanged?.(); } catch {}
  };

  const recreateRulesWatcher = () => {
    try { rulesWatcher?.dispose(); } catch {}
    rulesWatcher = undefined;

    const dirFsPath = resolveEffectiveRulesDirFsPath();
    if (!dirFsPath) return;

    rulesWatcher = createRulesetWatcherForDir(dirFsPath);
    rulesWatcher.onDidChange(reload);
    rulesWatcher.onDidCreate(reload);
    rulesWatcher.onDidDelete(reload);
    context.subscriptions.push(rulesWatcher);
  };

  recreateRulesWatcher();


  context.subscriptions.push(
    vscode.commands.registerCommand('yang.ruleSet.refreshStatus', () => render()),
    vscode.commands.registerCommand('yang.ruleSet.setBaseline', async () => {
      try {
        // === Confirmation (English, modal) ===
        const SET_LABEL = 'Set as baseline';
        const pick = await vscode.window.showWarningMessage(
          'Set a new baseline for the current file?',
          {
            modal: true,
            detail:
              "Setting a new baseline will replace the existing baseline snapshot for this file. " +
              "Any 'update' diagnostics based on the old baseline will disappear and be recalculated."
          },
          { title: 'Cancel', isCloseAffordance: true },
          { title: SET_LABEL }
        );

        // User cancelled → do nothing and do NOT show failure toast.
        if (!pick || (pick as any).title !== SET_LABEL) {
          return;
        }

        // Proceed only when user explicitly confirms.
        const result = await (opts.onSetBaseline ? opts.onSetBaseline() : false);
        if (result) {
          vscode.window.showInformationMessage('Baseline updated.');
        } else {
          vscode.window.showErrorMessage('Failed to set baseline.');
        }
      } catch {
        vscode.window.showErrorMessage('Failed to set baseline.');
      }
    })
  );

  render();
}