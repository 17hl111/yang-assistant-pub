// src/rulesetsManager.ts
import * as vscode from 'vscode';
import * as path from 'path';
import * as os from 'os';
import { fileURLToPath } from 'url';

export const DEFAULT_RULESET_DIR_REL = path.join('.vscode', 'yang-lint', 'rulesets');
export const RULESETS_META_FILE = '.yang-lint-meta.json';

export type EffectiveRuleDir = {
  /** The directory path as a user would configure it (may be relative or absolute). */
  ruleDirSetting: string;
  /** Absolute filesystem path to the effective rulesets directory. */
  effectiveFsPath: string;
  /** True if user explicitly configured yangeditor.ruleDir. */
  usingCustomDir: boolean;
};

function normalizeSetting(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s.length ? s : null;
}

function expandHomeDir(p: string): string {
  if (!p) return p;

  // Support "~" and "~/..." on macOS/Linux.
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(os.homedir(), p.slice(2));
  }

  // Support "$HOME/...".
  if (p.startsWith('$HOME/')) {
    return path.join(os.homedir(), p.slice('$HOME/'.length));
  }

  return p;
}

function normalizeRuleDirSettingToFsPath(workspaceRoot: string, ruleDirSetting: string): string {
  let s = ruleDirSetting.trim();

  // Allow file:// URIs in settings.
  if (s.startsWith('file://')) {
    try {
      s = fileURLToPath(s);
    } catch {
      // ignore
    }
  }

  s = expandHomeDir(s);
  return path.isAbsolute(s) ? s : path.join(workspaceRoot, s);
}

export function getConfiguredRuleDirSetting(): string | null {
  const cfg = vscode.workspace.getConfiguration('yangeditor');
  const inspected = cfg.inspect<string>('ruleDir');
  const explicit =
    inspected?.workspaceFolderValue ??
    inspected?.workspaceValue ??
    inspected?.globalValue ??
    inspected?.workspaceFolderLanguageValue ??
    inspected?.workspaceLanguageValue ??
    inspected?.globalLanguageValue;
  return normalizeSetting(explicit);
}

export function resolveEffectiveRuleDirForWorkspaceRoot(workspaceRoot: string): EffectiveRuleDir {
  const configured = getConfiguredRuleDirSetting();
  const ruleDirSetting = configured ?? DEFAULT_RULESET_DIR_REL;
  const effectiveFsPath = normalizeRuleDirSettingToFsPath(workspaceRoot, ruleDirSetting);

  return {
    ruleDirSetting,
    effectiveFsPath,
    usingCustomDir: !!configured
  };
}

export function getFirstWorkspaceRootFsPath(): string | null {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath;
  return root ?? null;
}

export async function pathExists(fsPath: string): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(vscode.Uri.file(fsPath));
    return true;
  } catch {
    return false;
  }
}

export async function readJsonFile<T = any>(uri: vscode.Uri): Promise<T | null> {
  try {
    const buf = await vscode.workspace.fs.readFile(uri);
    return JSON.parse(Buffer.from(buf).toString('utf8')) as T;
  } catch {
    return null;
  }
}

export async function writeJsonFile(uri: vscode.Uri, value: any): Promise<void> {
  const buf = Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8');
  await vscode.workspace.fs.writeFile(uri, buf);
}

async function copyDir(src: vscode.Uri, dest: vscode.Uri, overwrite = true): Promise<void> {
  await vscode.workspace.fs.createDirectory(dest);
  const entries = await vscode.workspace.fs.readDirectory(src);
  for (const [name, type] of entries) {
    const srcChild = vscode.Uri.joinPath(src, name);
    const dstChild = vscode.Uri.joinPath(dest, name);
    if (type === vscode.FileType.Directory) {
      await copyDir(srcChild, dstChild, overwrite);
    } else if (type === vscode.FileType.File) {
      await vscode.workspace.fs.copy(srcChild, dstChild, { overwrite });
    }
  }
}

function timestamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export async function ensureDefaultRulesetsProvisioned(
  context: vscode.ExtensionContext,
  workspaceRoot: string
): Promise<{ defaultDir: EffectiveRuleDir; defaultUri: vscode.Uri; needsUpdatePrompt: boolean }> {
  const defaultDir: EffectiveRuleDir = {
    ruleDirSetting: DEFAULT_RULESET_DIR_REL,
    effectiveFsPath: path.join(workspaceRoot, DEFAULT_RULESET_DIR_REL),
    usingCustomDir: false
  };
  const defaultUri = vscode.Uri.file(defaultDir.effectiveFsPath);

  const bundledRulesetsUri = vscode.Uri.joinPath(context.extensionUri, 'rulesets');
  const bundledMetaUri = vscode.Uri.joinPath(bundledRulesetsUri, RULESETS_META_FILE);
  const bundledMeta = await readJsonFile<any>(bundledMetaUri);

  const targetMetaUri = vscode.Uri.joinPath(defaultUri, RULESETS_META_FILE);
  let targetMeta = await readJsonFile<any>(targetMetaUri);

  const hasDir = await pathExists(defaultDir.effectiveFsPath);
  if (!hasDir) {
    await copyDir(bundledRulesetsUri, defaultUri, true);
    await removeHelperArtifactsFromRulesetsDir(defaultUri);
    if (bundledMeta) await writeJsonFile(targetMetaUri, bundledMeta);
    return { defaultDir, defaultUri, needsUpdatePrompt: false };
  }

  // Helper files now live in .vscode/helper_function, not in rulesets.

  if (!targetMeta && bundledMeta) {
    try {
      await writeJsonFile(targetMetaUri, bundledMeta);
      targetMeta = bundledMeta;
    } catch {
      // ignore
    }
  }

  const bundledVer = bundledMeta?.rulesetsVersion ?? null;
  const targetVer = targetMeta?.rulesetsVersion ?? null;

  const needsUpdatePrompt = bundledVer && String(bundledVer) !== String(targetVer);
  return { defaultDir, defaultUri, needsUpdatePrompt: !!needsUpdatePrompt };
}

async function removeHelperArtifactsFromRulesetsDir(targetDir: vscode.Uri): Promise<void> {
  const targets = [
    'helpers.builtin.js',
    'helpers.d.ts',
    'helpers.js',
    'helper_edit.d'
  ];
  for (const name of targets) {
    try {
      await vscode.workspace.fs.delete(vscode.Uri.joinPath(targetDir, name), { recursive: true, useTrash: false });
    } catch {
      // ignore
    }
  }
}

export async function getBundledRulesetsVersion(
  context: vscode.ExtensionContext
): Promise<string | null> {
  const bundledMetaUri = vscode.Uri.joinPath(context.extensionUri, 'rulesets', RULESETS_META_FILE);
  const bundledMeta = await readJsonFile<any>(bundledMetaUri);
  if (bundledMeta?.rulesetsVersion === undefined || bundledMeta?.rulesetsVersion === null) {
    return null;
  }
  const v = String(bundledMeta.rulesetsVersion).trim();
  return v.length ? v : null;
}

export async function resetRulesetsToBundledDefaults(
  context: vscode.ExtensionContext,
  targetDirFsPath: string
): Promise<void> {
  const bundledRulesetsUri = vscode.Uri.joinPath(context.extensionUri, 'rulesets');
  const bundledMetaUri = vscode.Uri.joinPath(bundledRulesetsUri, RULESETS_META_FILE);
  const bundledMeta = await readJsonFile<any>(bundledMetaUri);

  const targetUri = vscode.Uri.file(targetDirFsPath);
  const parent = vscode.Uri.file(path.dirname(targetDirFsPath));
  await vscode.workspace.fs.createDirectory(parent);

  const targetExists = await pathExists(targetDirFsPath);
  if (targetExists) {
    const backupName = `${path.basename(targetDirFsPath)}.backup.${timestamp()}`;
    let backupUri = vscode.Uri.joinPath(parent, backupName);
    let i = 1;
    while (await pathExists(backupUri.fsPath)) {
      backupUri = vscode.Uri.joinPath(parent, `${backupName}.${i++}`);
    }
    await vscode.workspace.fs.rename(targetUri, backupUri);
  }

  await copyDir(bundledRulesetsUri, targetUri, true);
  await removeHelperArtifactsFromRulesetsDir(targetUri);
  if (bundledMeta) {
    await writeJsonFile(vscode.Uri.joinPath(targetUri, RULESETS_META_FILE), bundledMeta);
  }
}

export async function backupRulesetsToTimestampDir(targetDirFsPath: string): Promise<string> {
  const targetUri = vscode.Uri.file(targetDirFsPath);
  const parent = vscode.Uri.file(path.dirname(targetDirFsPath));
  await vscode.workspace.fs.createDirectory(parent);

  if (!(await pathExists(targetDirFsPath))) {
    throw new Error(`Rulesets folder not found: ${targetDirFsPath}`);
  }

  const backupName = `${path.basename(targetDirFsPath)}.backup.${timestamp()}`;
  const backupUri = vscode.Uri.joinPath(parent, backupName);

  if (await pathExists(backupUri.fsPath)) {
    try {
      await vscode.workspace.fs.delete(backupUri, { recursive: true, useTrash: false });
    } catch {
      // ignore
    }
  }

  await copyDir(targetUri, backupUri, true);
  return backupUri.fsPath;
}

export function createRulesetWatcherForDir(dirFsPath: string): vscode.FileSystemWatcher {
  const pattern = new vscode.RelativePattern(vscode.Uri.file(dirFsPath), '*.{yaml,yml,json}');
  return vscode.workspace.createFileSystemWatcher(pattern);
}
