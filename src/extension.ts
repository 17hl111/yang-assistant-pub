/* -------------------------------------------------
 * imports
 * ------------------------------------------------- */
import * as vscode from 'vscode';
import * as path from 'path';
import * as cp from 'child_process';
import * as os from 'os';
import * as fs from 'fs';
import * as crypto from 'crypto';
//import fetch from 'node-fetch';
import { loadRulesFromWorkspace } from './rulesv2/loader.js';
import {
  DEFAULT_RULESET_DIR_REL,
  ensureDefaultRulesetsProvisioned,
  getBundledRulesetsVersion,
  pathExists,
  readJsonFile,
  RULESETS_META_FILE,
  getFirstWorkspaceRootFsPath,
  resolveEffectiveRuleDirForWorkspaceRoot,
  resetRulesetsToBundledDefaults,
  backupRulesetsToTimestampDir
} from './rulesetsManager.js';
import {
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
  TransportKind
} from 'vscode-languageclient/node';
import { activateImportModels } from './importModels.js';
 // New: rule mode status bar
import { activateRuleSetStatusBar } from './status/ruleSetStatus.js';

/* -------------------------------------------------
 * constants
 * ------------------------------------------------- */
const OAS_CHANNEL = vscode.window.createOutputChannel('OAS Generator');
const AI_CHANNEL = vscode.window.createOutputChannel('YANG AI');
const DIFF_CHANNEL = vscode.window.createOutputChannel('YANG Diff Tool');

// Defaults (overridable via settings)
const DEFAULT_IMAGE = 'yang-watcher:latest';
const DEFAULT_CONTAINER_BASE = 'yang-watcher';

// Preview debounce
const PREVIEW_DEBOUNCE_MS = 800;

// workspaceState keys
const WS_KEYS = {
  lastHostDir: 'yang.oas.lastHostDir',
  lastAnnotation: 'yang.oas.lastAnnotation', // boolean
};
const LINT_WS_KEY = 'yang.linting.enabled';
const ORIGINAL_TEXT_STATE_KEY = 'yang.ai.originalText';
const AI_API_KEY_SECRET_KEY = 'yang.ai.apiKey';
const AI_MODEL_STATE_KEY = 'yang.ai.model';
// Default base URL for the AI service. Must point to an OpenAI-compatible API
// (one that exposes /v1/models and /v1/chat/completions). Override via the
// "yang.ai.baseUrl" setting to use any compatible provider.
const DEFAULT_AI_API_BASE = 'https://api.openai.com';
const DIFF_WHL_FILENAME = 'yang_comparator_lite-1.0.0-py3-none-any.whl';
const DIFF_TOOL_PIP_DEPS: Array<{ pip: string; module: string }> = [
  { pip: 'deepdiff', module: 'deepdiff' }
];
const DIFF_TOOL_STATE_KEYS = {
  initAsked: 'yang.diffTool.initAsked',
  disabled: 'yang.diffTool.disabled',
  whlInstalled: 'yang.diffTool.whlInstalled',
  whlFile: 'yang.diffTool.whlFile'
};
const RULESETS_VISIBLE_KEY = 'yang.rulesets.visible';
const RULESETS_EXCLUDE_PATTERNS = [
  '.vscode/yang-lint',
  '.vscode/yang-lint/**',
  '.vscode/helper_function',
  '.vscode/helper_function/**',
  '**/.vscode/yang-lint',
  '**/.vscode/yang-lint/**',
  '**/.vscode/helper_function',
  '**/.vscode/helper_function/**'
];

const HELPERS_EDIT_DIRNAME = 'helper_edit.d';
const HELPERS_EDIT_SAMPLE = 'example.js';
const HELPERS_EFFECTIVE_FILENAME = 'helpers.js';
const HELPERS_BUILTIN_FILENAME = 'helpers.builtin.js';
const HELPERS_VIEW_SCHEME = 'yang-lint-helpers-view';
const HELPERS_ROOT_DIR_REL = path.join('.vscode', 'helper_function');

function listHelperRuleDirsForRoot(root: string): string[] {
  return [path.join(root, HELPERS_ROOT_DIR_REL)];
}

function listLegacyHelperDirsForRoot(root: string): string[] {
  const dirs = new Set<string>();
  dirs.add(path.join(root, DEFAULT_RULESET_DIR_REL));
  const effective = resolveEffectiveRuleDirForWorkspaceRoot(root);
  dirs.add(effective.effectiveFsPath);
  return Array.from(dirs).filter(Boolean);
}

function listAllHiddenDirs(): string[] {
  const out = new Set<string>();
  const folders = vscode.workspace.workspaceFolders ?? [];
  for (const f of folders) {
    const root = f.uri.fsPath;
    out.add(path.join(root, '.vscode', 'yang-lint'));
    out.add(path.join(root, HELPERS_ROOT_DIR_REL));
  }
  return Array.from(out);
}

function normalizeFsPath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isPathUnderDir(filePath: string, dirPath: string): boolean {
  const file = normalizeFsPath(filePath);
  let dir = normalizeFsPath(dirPath);
  if (file === dir) return true;
  if (!dir.endsWith(path.sep)) dir += path.sep;
  return file.startsWith(dir);
}

function isUriUnderDirs(uri: vscode.Uri, dirs: string[]): boolean {
  if (uri.scheme !== 'file') return false;
  for (const d of dirs) {
    if (isPathUnderDir(uri.fsPath, d)) return true;
  }
  return false;
}

function collectOpenTabsUnderDirs(dirs: string[]): vscode.Tab[] {
  const out: vscode.Tab[] = [];
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      const input = tab.input;
      const uris: vscode.Uri[] = [];
      if (input instanceof vscode.TabInputText) uris.push(input.uri);
      else if (input instanceof vscode.TabInputCustom) uris.push(input.uri);
      else if (input instanceof vscode.TabInputNotebook) uris.push(input.uri);
      else if (input instanceof vscode.TabInputTextDiff) uris.push(input.original, input.modified);
      if (uris.some((u) => u && isUriUnderDirs(u, dirs))) out.push(tab);
    }
  }
  return out;
}

const HELPERS_EDIT_TEMPLATE = `// @ts-check
// Custom helpers for YANG lint rules.
// Export an object of helper functions.
// Example:
// module.exports = {
//   myHelper(node, file, baseline) {
//     return true;
//   }
// };

/** @type {import('../helpers')} */
const helpers = {
  // Add overrides or new helpers here.
};

module.exports = helpers;
`;

const HELPERS_D_TS = `// Type hints for helper_edit.d/*.js
export type FileCtx = { uri: string; text: string; lines: string[] };
export type Position = { line: number; character: number };
export type Range = { start: Position; end: Position };
export type NodeCtx = { kind: string; name?: string; line: number; range: Range; text: string };
export type BaselineCtx = FileCtx | null;
export type HelperFn = (node: NodeCtx, file: FileCtx, baseline?: BaselineCtx) => any;
declare const helpers: Record<string, HelperFn>;
export = helpers;
`;

type OriginalTextMap = Record<string, string>;
type Mode = 'create' | 'update';

/* -------------------------------------------------
 * globals
 * ------------------------------------------------- */
let client: LanguageClient;
let lintingEnabled = true;

let previewPanel: vscode.WebviewPanel | null = null;
let previewWatcher: vscode.FileSystemWatcher | null = null;
let previewPath: string | null = null;
let previewDebounceTimer: NodeJS.Timeout | undefined;

let aiSummaryPanel: vscode.WebviewPanel | null = null;
let aiSummaryContent: { html: string; title: string } | null = null;

let diffReportPanel: vscode.WebviewPanel | null = null;
let diffReportSummaryPanel: vscode.WebviewPanel | null = null;
let diffReportPanelListenerAttached = false;

let ruleListPanel: vscode.WebviewPanel | null = null;
let ruleListLastUri: vscode.Uri | null = null;
let commandCenterPanel: vscode.WebviewPanel | null = null;

let statusItem: vscode.StatusBarItem;
let statusLogItem: vscode.StatusBarItem;
let statusTimer: NodeJS.Timeout | undefined;
let lintStatusItem: vscode.StatusBarItem;

let cachedPythonCmd: string | null = null;

// hold ExtensionContext for deactivate cleanup
let extCtx: vscode.ExtensionContext | null = null;

function getWorkspaceRootForUri(uri?: vscode.Uri): string | null {
  const wsFolder = uri ? vscode.workspace.getWorkspaceFolder(uri) : undefined;
  if (wsFolder) return wsFolder.uri.fsPath;
  const first = vscode.workspace.workspaceFolders?.[0];
  return first ? first.uri.fsPath : null;
}

/* -------------------------------------------------
 * AI API key + model + original text storage
 * ------------------------------------------------- */
function getOriginalText(context: vscode.ExtensionContext, uri: string): string | undefined {
  const map = (context.workspaceState.get<OriginalTextMap>(ORIGINAL_TEXT_STATE_KEY) || {}) as OriginalTextMap;
  return map[uri]; 
  // 这里面的ORIGINAL_TEXT_STATE_KEY不是OriginalTextMap中的一个key，而是整个workspace这一层的key，对应的value就是整个的map
}

async function setOriginalText(context: vscode.ExtensionContext, uri: string, text: string) {
  const existing = (context.workspaceState.get<OriginalTextMap>(ORIGINAL_TEXT_STATE_KEY) || {}) as OriginalTextMap;
  const next: OriginalTextMap = { ...existing, [uri]: text };
  await context.workspaceState.update(ORIGINAL_TEXT_STATE_KEY, next);
}

async function getAiApiKey(context: vscode.ExtensionContext): Promise<string | undefined> {
  try {
    return await context.secrets.get(AI_API_KEY_SECRET_KEY);
  } catch {
    return undefined;
  }
}

async function setAiApiKey(context: vscode.ExtensionContext, key: string): Promise<void> {
  await context.secrets.store(AI_API_KEY_SECRET_KEY, key);
}

async function getAiModel(context: vscode.ExtensionContext): Promise<string | undefined> {
  try {
    return context.globalState.get<string>(AI_MODEL_STATE_KEY);
  } catch {
    return undefined;
  }
}

async function setAiModel(context: vscode.ExtensionContext, model?: string): Promise<void> {
  await context.globalState.update(AI_MODEL_STATE_KEY, model);
}

// Resolve the effective AI service base URL (OpenAI-compatible).
// Reads the "yang.ai.baseUrl" setting and falls back to the default.
function getAiApiBase(): string {
  const cfg = vscode.workspace.getConfiguration('yang.ai');
  const raw = String(cfg.get('baseUrl', '') ?? '').trim();
  const base = raw || DEFAULT_AI_API_BASE;
  return base.replace(/\/+$/, '');
}

/* -------------------------------------------------
 * lint toggle helper
 * ------------------------------------------------- */
function renderLintStatusBar() {
  if (!lintStatusItem) return;
  lintStatusItem.text = lintingEnabled ? '$(check) YANG Lint: On' : '$(circle-slash) YANG Lint: Off';
  lintStatusItem.tooltip = lintingEnabled
    ? 'Click to temporarily disable YANG lint diagnostics'
    : 'Click to re-enable YANG lint diagnostics';
  lintStatusItem.command = 'yang.toggleLinting';
  lintStatusItem.show();
}

async function applyLintingEnabled(context: vscode.ExtensionContext, enabled: boolean, notify = true) {
  lintingEnabled = enabled;
  renderLintStatusBar();
  try { await context.workspaceState.update(LINT_WS_KEY, enabled); } catch {}
  try {
    await client?.sendNotification('yang/lintingEnabled', { enabled });
  } catch { /* ignore */ }
  if (notify) {
    vscode.window.showInformationMessage(enabled ? 'YANG linting enabled.' : 'YANG linting temporarily disabled.');
  }
}

/* -------------------------------------------------
 * utils
 * ------------------------------------------------- */

// spawn and stream into output
function spawnAsync(
  cmd: string,
  args: string[],
  options: cp.SpawnOptions & { cwd?: string } = {}
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = cp.spawn(cmd, args, { ...options, shell: false });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', d => { const s = d.toString(); stdout += s; OAS_CHANNEL.append(s); });
    child.stderr?.on('data', d => { const s = d.toString(); stderr += s; OAS_CHANNEL.append(s); });
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
}

function spawnAsyncToChannel(
  channel: vscode.OutputChannel,
  cmd: string,
  args: string[],
  options: cp.SpawnOptions & { cwd?: string } = {},
  logOutput = true
): Promise<{ code: number | null; stdout: string; stderr: string; error?: Error }> {
  return new Promise((resolve) => {
    const child = cp.spawn(cmd, args, { ...options, shell: false });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', d => {
      const s = d.toString();
      stdout += s;
      if (logOutput) channel.append(s);
    });
    child.stderr?.on('data', d => {
      const s = d.toString();
      stderr += s;
      if (logOutput) channel.append(s);
    });
    child.on('error', err => {
      if (logOutput) channel.appendLine(`[error] ${err.message}`);
      resolve({ code: null, stdout, stderr, error: err });
    });
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
}

// Windows path -> /c/... for docker -v
function toPosix(p: string): string {
  if (os.platform() !== 'win32') return p;
  const abs = path.resolve(p);
  const drive = abs.slice(0, 2); // "C:"
  const rest = abs.slice(2).replace(/\\/g, '/');
  return `/${drive[0].toLowerCase()}${rest}`;
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

/* -------------------------------------------------
 * settings / image / build
 * ------------------------------------------------- */
function getOasNames(): { imageName: string; containerBase: string } {
  const cfg = vscode.workspace.getConfiguration('yang.oas');
  const imageName = String(cfg.get('imageName', '')).trim() || DEFAULT_IMAGE;
  const containerBase = String(cfg.get('containerName', '')).trim() || DEFAULT_CONTAINER_BASE;
  return { imageName, containerBase };
}

async function imageExists(imageName: string): Promise<boolean> {
  const res = await spawnAsync('docker', ['image', 'inspect', imageName]);
  return res.code === 0;
}

async function buildImage(imageName: string, dockerContextFsPath: string): Promise<boolean> {
  OAS_CHANNEL.appendLine(`==> Building image: ${imageName}`);
  OAS_CHANNEL.appendLine(`cwd: ${dockerContextFsPath}`);
  const buildRes = await spawnAsync('docker', ['build', '-t', imageName, '.'], { cwd: dockerContextFsPath });
  if (buildRes.code !== 0) {
    vscode.window.showErrorMessage('Build image failed. See "OAS Generator" output for details.');
    return false;
  }
  vscode.window.showInformationMessage(`Image built successfully: ${imageName}`);
  return true;
}

/* -------------------------------------------------
 * container naming & labels
 * ------------------------------------------------- */
function shortHash(s: string): string {
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, 6);
}

function computeWsHashFromContext(context: vscode.ExtensionContext): string | null {
  const fromState = context.workspaceState.get<string>(WS_KEYS.lastHostDir);
  const base = fromState || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  return base ? shortHash(path.resolve(base)) : null;
}

function getExtVersion(context: vscode.ExtensionContext): string {
  try {
    const anyCtx: any = context as any;
    const v = anyCtx?.extension?.packageJSON?.version;
    return typeof v === 'string' ? v : 'unknown';
  } catch { return 'unknown'; }
}

async function promptDefaultRulesetsUpdateIfNeeded(context: vscode.ExtensionContext, root?: string) {
  if (!isRulesetsVisible(context)) return;
  const docUri = vscode.window.activeTextEditor?.document?.uri;
  const workspaceRoot = root || getWorkspaceRootForUri(docUri) || getFirstWorkspaceRootFsPath();
  if (!workspaceRoot) return;

  const effective = resolveEffectiveRuleDirForWorkspaceRoot(workspaceRoot);
  if (effective.usingCustomDir) return;

  try { await ensureDefaultRulesetsProvisioned(context, workspaceRoot); } catch {}

  const bundledVersion = await getBundledRulesetsVersion(context);
  if (!bundledVersion) return;

  const targetMetaUri = vscode.Uri.joinPath(vscode.Uri.file(effective.effectiveFsPath), RULESETS_META_FILE);
  const targetMeta = await readJsonFile<any>(targetMetaUri);
  const targetVersion = targetMeta?.rulesetsVersion ?? null;

  if (String(targetVersion) === String(bundledVersion)) return;

  const msg =
    `YANG Lint: bundled rulesets have been updated (v${bundledVersion}). ` +
    `Reset will overwrite the current effective rulesets at:\n${effective.effectiveFsPath}`;
  const choice = await vscode.window.showWarningMessage(
    msg,
    { modal: true },
    'Reset now',
    'Later'
  );
  if (choice === 'Reset now') {
    try {
      await vscode.commands.executeCommand('yang.resetRulesetsToDefault');
    } catch {}
  }
}

/* -------------------------------------------------
 * path hygiene
 * ------------------------------------------------- */
function detectPathIssues(p: string): string[] {
  const issues: string[] = [];
  if (/ {2,}/.test(p)) issues.push('contains consecutive spaces');
  if (/\s$/.test(p)) issues.push('has a trailing space');
  if (/[\u0000-\u001F\u007F]/.test(p)) issues.push('contains invisible/control characters (e.g., tab/CR/LF)');
  if (/[^\x00-\x7F]/.test(p)) issues.push('contains non-ASCII characters');
  return issues;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isRulesetsVisible(context: vscode.ExtensionContext): boolean {
  return context.workspaceState.get<boolean>(RULESETS_VISIBLE_KEY, true);
}

async function applyRulesetsVisibility(context: vscode.ExtensionContext, visible: boolean) {
  const cfg = vscode.workspace.getConfiguration();
  const current = (cfg.get<Record<string, boolean>>('files.exclude') || {}) as Record<string, boolean>;
  const next = { ...current };
  if (visible) {
    for (const p of RULESETS_EXCLUDE_PATTERNS) delete next[p];
  } else {
    for (const p of RULESETS_EXCLUDE_PATTERNS) next[p] = true;
  }
  await cfg.update('files.exclude', next, vscode.ConfigurationTarget.Workspace);
  await context.workspaceState.update(RULESETS_VISIBLE_KEY, visible);
}

async function promptHostModulesDirWithValidation(defaultPath: string): Promise<string | undefined> {
  let last = defaultPath;
  for (;;) {
    const input = await vscode.window.showInputBox({
      title: 'HOST_MODULES_DIR (absolute host path to mount)',
      value: last,
      ignoreFocusOut: true
    });
    if (!input) return undefined;

    const issues = detectPathIssues(input);
    if (issues.length === 0) return input;

    const msg =
      `The selected path has the following issues: ${issues.join(', ')}.\n` +
      `Path: ${input}\n\n` +
      `Click "Continue" to use it anyway, or press "Cancel" to re-enter the path.`;

    const choice = await vscode.window.showWarningMessage(msg, { modal: true }, 'Continue');
    if (choice === 'Continue') return input;

    last = input; // go back to re-enter
  }
}

/* -------------------------------------------------
 * helpers.js support
 * ------------------------------------------------- */

type HelperMap = Record<string, (...args: any[]) => any>;

type HelperLoadResult = {
  helpers: HelperMap;
  errors: string[];
  files: string[];
};

function filterHelperExports(mod: any): HelperMap {
  const out: HelperMap = {};
  if (!mod || typeof mod !== 'object') return out;
  const candidate =
    (mod.coreHelpers && typeof mod.coreHelpers === 'object') ? mod.coreHelpers :
    (mod.helpers && typeof mod.helpers === 'object') ? mod.helpers :
    mod;
  for (const [name, val] of Object.entries(candidate)) {
    if (typeof val === 'function') out[name] = val as any;
  }
  return out;
}

function loadHelperModule(p: string): { helpers: HelperMap; error?: string } {
  try {
    try { delete require.cache[require.resolve(p)]; } catch { /* ignore */ }
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    let mod = require(p);
    if (mod && typeof mod === 'object' && mod.default && typeof mod.default === 'object') {
      mod = mod.default;
    }
    return { helpers: filterHelperExports(mod) };
  } catch (err: any) {
    return { helpers: {}, error: err?.message || String(err) };
  }
}

async function loadHelpersFromDir(dirFsPath: string): Promise<HelperLoadResult> {
  const out: HelperLoadResult = { helpers: {}, errors: [], files: [] };
  if (!(await pathExists(dirFsPath))) return out;

  let entries: Array<[string, vscode.FileType]> = [];
  try {
    entries = await vscode.workspace.fs.readDirectory(vscode.Uri.file(dirFsPath));
  } catch {
    return out;
  }

  for (const [name, type] of entries) {
    if (type !== vscode.FileType.File) continue;
    if (!name.endsWith('.js')) continue;
    const full = path.join(dirFsPath, name);
    const res = loadHelperModule(full);
    if (res.error) out.errors.push(`${name}: ${res.error}`);
    out.files.push(name);
    out.helpers = { ...out.helpers, ...res.helpers };
  }

  return out;
}

async function buildEffectiveHelpersContent(
  context: vscode.ExtensionContext,
  helperDirFsPath: string,
  requireEdit = true
): Promise<string> {
  const editDir = path.join(helperDirFsPath, HELPERS_EDIT_DIRNAME);
  if (requireEdit && !(await pathExists(editDir))) return '';

  const builtinPath = path.join(helperDirFsPath, HELPERS_BUILTIN_FILENAME);
  if (!(await pathExists(builtinPath))) {
    const bundledBuiltin = vscode.Uri.joinPath(context.extensionUri, 'rulesets', HELPERS_BUILTIN_FILENAME);
    try {
      await vscode.workspace.fs.copy(bundledBuiltin, vscode.Uri.file(builtinPath), { overwrite: false });
    } catch {
      // ignore
    }
  }

  const builtin = loadHelperModule(builtinPath);
  const user = await loadHelpersFromDir(editDir);

  const customEnabled = vscode.workspace.getConfiguration('yangeditor').get<boolean>('customHelpersEnabled') === true;
  const merged = customEnabled ? { ...builtin.helpers, ...user.helpers } : { ...builtin.helpers };
  const keys = Object.keys(merged).sort();

  const notes: string[] = [];
  if (!customEnabled) {
    notes.push('// NOTE: yangeditor.customHelpersEnabled=false; user helpers are ignored.');
  }
  if (builtin.error) notes.push(`// NOTE: builtin helpers load error: ${builtin.error}`);
  if (user.errors.length) notes.push(`// NOTE: user helper load errors: ${user.errors.join('; ')}`);

  const toFnSource = (fn: any) => {
    try { return String(fn); } catch { return 'function(){ /* source unavailable */ }'; }
  };
  const formatKey = (k: string) => (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k));
  const entries = keys.map((k) => {
    const src = toFnSource(merged[k]).replace(/\n/g, '\n  ');
    return `  ${formatKey(k)}: ${src},`;
  });

  const content = [
    '// AUTO-GENERATED FILE. DO NOT EDIT DIRECTLY.',
    '// @ts-nocheck',
    '// This file reflects the effective helper set (built-in + user overrides).',
    `// Edit .vscode/helper_function/${HELPERS_EDIT_DIRNAME}/*.js to change or add helpers.`,
    ...notes,
    '',
    'const effective = {',
    ...(entries.length ? entries : ['  // (none)']),
    '};',
    '',
    'module.exports = effective;',
    ''
  ].join('\n');

  return content;
}

async function readEffectiveHelpersContent(
  context: vscode.ExtensionContext,
  helperDirFsPath: string
): Promise<string> {
  const content = await buildEffectiveHelpersContent(context, helperDirFsPath, false);
  return content || '// Effective helpers not found.';
}

async function readBuiltinHelpersContent(
  context: vscode.ExtensionContext,
  helperDirFsPath: string
): Promise<string> {
  const p = path.join(helperDirFsPath, HELPERS_BUILTIN_FILENAME);
  try {
    const buf = await vscode.workspace.fs.readFile(vscode.Uri.file(p));
    return Buffer.from(buf).toString('utf8');
  } catch {
    const fallback = vscode.Uri.joinPath(context.extensionUri, 'rulesets', HELPERS_BUILTIN_FILENAME);
    try {
      const buf = await vscode.workspace.fs.readFile(fallback);
      return Buffer.from(buf).toString('utf8');
    } catch {
      return '// Built-in helpers not found.';
    }
  }
}

async function ensureHelpersFiles(context: vscode.ExtensionContext, workspaceRoot: string) {
  const helperDirFsPath = path.join(workspaceRoot, HELPERS_ROOT_DIR_REL);
  const dirUri = vscode.Uri.file(helperDirFsPath);
  try { await vscode.workspace.fs.createDirectory(dirUri); } catch {}

  const editDirUri = vscode.Uri.joinPath(dirUri, HELPERS_EDIT_DIRNAME);
  try { await vscode.workspace.fs.createDirectory(editDirUri); } catch {}

  let hasAny = false;
  const existing = new Set<string>();
  try {
    const entries = await vscode.workspace.fs.readDirectory(editDirUri);
    for (const [name, type] of entries) {
      if (type !== vscode.FileType.File || !name.endsWith('.js')) continue;
      existing.add(name);
      hasAny = true;
    }
  } catch {
    hasAny = false;
  }

  for (const legacyDir of listLegacyHelperDirsForRoot(workspaceRoot)) {
    const legacyEditDir = path.join(legacyDir, HELPERS_EDIT_DIRNAME);
    if (!(await pathExists(legacyEditDir))) continue;
    try {
      const entries = await vscode.workspace.fs.readDirectory(vscode.Uri.file(legacyEditDir));
      for (const [name, type] of entries) {
        if (type !== vscode.FileType.File || !name.endsWith('.js')) continue;
        if (existing.has(name)) continue;
        const src = vscode.Uri.file(path.join(legacyEditDir, name));
        const dst = vscode.Uri.joinPath(editDirUri, name);
        try { await vscode.workspace.fs.copy(src, dst, { overwrite: false }); } catch {}
        existing.add(name);
        hasAny = true;
      }
    } catch {
      // ignore legacy copy errors
    }
  }

  if (!hasAny) {
    const sampleUri = vscode.Uri.joinPath(editDirUri, HELPERS_EDIT_SAMPLE);
    if (!(await pathExists(sampleUri.fsPath))) {
      await vscode.workspace.fs.writeFile(sampleUri, Buffer.from(HELPERS_EDIT_TEMPLATE, 'utf8'));
    }
  }

  const dtsUri = vscode.Uri.joinPath(dirUri, 'helpers.d.ts');
  if (!(await pathExists(dtsUri.fsPath))) {
    await vscode.workspace.fs.writeFile(dtsUri, Buffer.from(HELPERS_D_TS, 'utf8'));
  }

  const builtinUri = vscode.Uri.joinPath(dirUri, HELPERS_BUILTIN_FILENAME);
  if (!(await pathExists(builtinUri.fsPath))) {
    const bundledBuiltin = vscode.Uri.joinPath(context.extensionUri, 'rulesets', HELPERS_BUILTIN_FILENAME);
    try { await vscode.workspace.fs.copy(bundledBuiltin, builtinUri, { overwrite: false }); } catch {}
  }

  // Do not write helpers.js to disk; effective helpers are provided via read-only view.
  const effectiveUri = vscode.Uri.joinPath(dirUri, HELPERS_EFFECTIVE_FILENAME);
  try {
    const buf = await vscode.workspace.fs.readFile(effectiveUri);
    const text = Buffer.from(buf).toString('utf8');
    if (text.startsWith('// AUTO-GENERATED FILE. DO NOT EDIT DIRECTLY.')) {
      await vscode.workspace.fs.delete(effectiveUri);
    }
  } catch {
    // ignore
  }

  // Remove legacy helper artifacts from ruleset folders.
  for (const legacyDir of listLegacyHelperDirsForRoot(workspaceRoot)) {
    const targets = [
      path.join(legacyDir, HELPERS_BUILTIN_FILENAME),
      path.join(legacyDir, 'helpers.d.ts'),
      path.join(legacyDir, HELPERS_EFFECTIVE_FILENAME),
      path.join(legacyDir, HELPERS_EDIT_DIRNAME)
    ];
    for (const t of targets) {
      try { await vscode.workspace.fs.delete(vscode.Uri.file(t), { recursive: true, useTrash: false }); } catch {}
    }
  }
}

const helperEditWatchers = new Map<string, vscode.FileSystemWatcher>();
const readonlyWatchers = new Map<string, vscode.FileSystemWatcher>();
const readonlyWriteGuard = new Set<string>();

function refreshHelperEditWatchers(context: vscode.ExtensionContext) {
  for (const watcher of helperEditWatchers.values()) {
    try { watcher.dispose(); } catch {}
  }
  helperEditWatchers.clear();

  const folders = vscode.workspace.workspaceFolders ?? [];
  for (const f of folders) {
    const root = f.uri.fsPath;
    const ruleDirs = listHelperRuleDirsForRoot(root);
    for (const dir of ruleDirs) {
      const pattern = new vscode.RelativePattern(
        vscode.Uri.file(dir),
        `${HELPERS_EDIT_DIRNAME}/*.js`
      );
      const watcher = vscode.workspace.createFileSystemWatcher(pattern);

      const onChange = async () => {
        try {
          await buildEffectiveHelpersContent(context, dir, true);
          try { client?.sendNotification('workspace/didChangeConfiguration', { settings: {} }); } catch {}
          try {
            const emitter: vscode.EventEmitter<vscode.Uri> | undefined = (registerHelpersViewProvider as any)._emitter;
            if (emitter) {
              const uri = vscode.Uri.parse(`${HELPERS_VIEW_SCHEME}:/effective?dir=${encodeURIComponent(dir)}`);
              emitter.fire(uri);
            }
          } catch {}
          vscode.window.setStatusBarMessage('YANG Lint: helpers updated.', 2000);
        } catch (err) {
          console.warn('[yang-lint] failed to rebuild helpers view:', err);
        }
      };

      watcher.onDidChange(onChange);
      watcher.onDidCreate(onChange);
      watcher.onDidDelete(onChange);
      context.subscriptions.push(watcher);
      helperEditWatchers.set(`${dir}:edit`, watcher);
    }
  }
}

function refreshReadonlyHelperWatchers(context: vscode.ExtensionContext) {
  for (const watcher of readonlyWatchers.values()) {
    try { watcher.dispose(); } catch {}
  }
  readonlyWatchers.clear();

  const folders = vscode.workspace.workspaceFolders ?? [];
  for (const f of folders) {
    const root = f.uri.fsPath;
    const ruleDirs = listHelperRuleDirsForRoot(root);
    for (const dir of ruleDirs) {
      const dirUri = vscode.Uri.file(dir);

      const watchFile = (filename: string, onRestore: () => Promise<void>) => {
        const pattern = new vscode.RelativePattern(dirUri, filename);
        const watcher = vscode.workspace.createFileSystemWatcher(pattern);
        const handler = async () => {
          const key = path.join(dir, filename);
          if (readonlyWriteGuard.has(key)) return;
          try {
            readonlyWriteGuard.add(key);
            await onRestore();
          } catch (err) {
            console.warn('[yang-lint] failed to restore read-only helper file:', err);
          } finally {
            setTimeout(() => readonlyWriteGuard.delete(key), 50);
          }
        };
        watcher.onDidChange(handler);
        watcher.onDidCreate(handler);
        watcher.onDidDelete(handler);
        context.subscriptions.push(watcher);
        readonlyWatchers.set(`${dir}:${filename}`, watcher);
      };

      watchFile(HELPERS_BUILTIN_FILENAME, async () => {
        const bundled = vscode.Uri.joinPath(context.extensionUri, 'rulesets', HELPERS_BUILTIN_FILENAME);
        const target = vscode.Uri.file(path.join(dir, HELPERS_BUILTIN_FILENAME));
        try {
          const srcBuf = await vscode.workspace.fs.readFile(bundled);
          try {
            const dstBuf = await vscode.workspace.fs.readFile(target);
            if (Buffer.compare(Buffer.from(srcBuf), Buffer.from(dstBuf)) === 0) return;
          } catch {
            // ignore
          }
          await vscode.workspace.fs.writeFile(target, srcBuf);
        } catch {}
      });
    }
  }
}

function registerHelpersViewProvider(context: vscode.ExtensionContext) {
  const emitter = new vscode.EventEmitter<vscode.Uri>();
  context.subscriptions.push(emitter);
  const provider: vscode.TextDocumentContentProvider = {
    onDidChange: emitter.event,
    provideTextDocumentContent: async (uri) => {
      const docUri = vscode.window.activeTextEditor?.document?.uri;
      const root = getWorkspaceRootForUri(docUri) || getFirstWorkspaceRootFsPath();
      if (!root) return '// No workspace is open.';
      const params = new URLSearchParams(uri.query);
      const dir = params.get('dir');
      const helperDir = path.join(root, HELPERS_ROOT_DIR_REL);
      const targetDir = dir && path.isAbsolute(dir) ? dir : helperDir;
      if (uri.path === '/effective') {
        return await readEffectiveHelpersContent(context, targetDir);
      }
      if (uri.path === '/builtin') {
        return await readBuiltinHelpersContent(context, targetDir);
      }
      return '// Unknown helpers view.';
    }
  };
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(HELPERS_VIEW_SCHEME, provider)
  );

  // expose for refresh
  (registerHelpersViewProvider as any)._emitter = emitter;
}

async function ensureHelpersForAllRuleDirs(context: vscode.ExtensionContext) {
  const folders = vscode.workspace.workspaceFolders ?? [];
  for (const f of folders) {
    try { await ensureHelpersFiles(context, f.uri.fsPath); } catch {}
  }
}

async function openHelpersFileCommand(context: vscode.ExtensionContext) {
  const docUri = vscode.window.activeTextEditor?.document?.uri;
  const root = await pickHelpersWorkspaceRoot(docUri);
  if (!root) {
    vscode.window.showErrorMessage('No workspace is open.');
    return;
  }

  if (!isRulesetsVisible(context)) {
    const pick = await vscode.window.showWarningMessage(
      'YANG Lint rulesets are currently hidden for this workspace. Show them now?',
      { modal: true },
      'Show'
    );
    if (pick !== 'Show') return;
    await applyRulesetsVisibility(context, true);
  }

  try {
    await ensureHelpersFiles(context, root);
    refreshHelperEditWatchers(context);
    refreshReadonlyHelperWatchers(context);
  } catch {}

  const editDir = path.join(root, HELPERS_ROOT_DIR_REL, HELPERS_EDIT_DIRNAME);
  let targetPath = path.join(editDir, HELPERS_EDIT_SAMPLE);
  try {
    const entries = await vscode.workspace.fs.readDirectory(vscode.Uri.file(editDir));
    const first = entries.find(([name, type]) => type === vscode.FileType.File && name.endsWith('.js'));
    if (first) targetPath = path.join(editDir, first[0]);
  } catch {
    // ignore
  }

  const helpersUri = vscode.Uri.file(targetPath);
  try {
    const doc = await vscode.workspace.openTextDocument(helpersUri);
    await vscode.window.showTextDocument(doc, { preview: false });
  } catch (err: any) {
    vscode.window.showErrorMessage(`Failed to open ${HELPERS_EDIT_DIRNAME}: ${err?.message || err}`);
  }
}

async function pickHelpersWorkspaceRoot(docUri: vscode.Uri | undefined): Promise<string | null> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (!folders.length) return null;
  const byDoc = docUri ? getWorkspaceRootForUri(docUri) : null;
  if (byDoc) return byDoc;
  if (folders.length === 1) return folders[0].uri.fsPath;
  const pick = await vscode.window.showQuickPick(
    folders.map((f) => ({ label: f.name, description: f.uri.fsPath, root: f.uri.fsPath })),
    { placeHolder: 'Select workspace' }
  );
  return pick?.root ?? null;
}

async function openEffectiveHelpersReadOnlyCommand(context: vscode.ExtensionContext) {
  const docUri = vscode.window.activeTextEditor?.document?.uri;
  const root = await pickHelpersWorkspaceRoot(docUri);
  if (!root) return;
  const dir = path.join(root, HELPERS_ROOT_DIR_REL);
  const uri = vscode.Uri.parse(`${HELPERS_VIEW_SCHEME}:/effective?dir=${encodeURIComponent(dir)}`);
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(doc, { preview: false });
}

async function openBuiltinHelpersReadOnlyCommand(context: vscode.ExtensionContext) {
  const docUri = vscode.window.activeTextEditor?.document?.uri;
  const root = await pickHelpersWorkspaceRoot(docUri);
  if (!root) return;
  const dir = path.join(root, HELPERS_ROOT_DIR_REL);
  const uri = vscode.Uri.parse(`${HELPERS_VIEW_SCHEME}:/builtin?dir=${encodeURIComponent(dir)}`);
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(doc, { preview: false });
}

async function openBuiltinHelpersCommand(context: vscode.ExtensionContext) {
  await openBuiltinHelpersReadOnlyCommand(context);
}

/* -------------------------------------------------
 * file stability (mtime + size)
 * ------------------------------------------------- */
async function waitForStableFile(uri: vscode.Uri, timeoutMs = 20_000, pollMs = 200): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const s1 = await vscode.workspace.fs.stat(uri);
      if (s1.size > 0) {
        await sleep(pollMs);
        const s2 = await vscode.workspace.fs.stat(uri);
        if (s1.mtime === s2.mtime && s1.size === s2.size) return true;
      }
    } catch {
      // not exists yet
    }
    await sleep(pollMs);
  }
  return false;
}

/* -------------------------------------------------
 * preview (A: theme-aware UI, action bar, wrap toggle, skeleton)
 * ------------------------------------------------- */
function disposePreviewWatcher() {
  try { previewWatcher?.dispose(); } catch {}
  previewWatcher = null;
}

function debounced(fn: () => void, ms: number) {
  if (previewDebounceTimer) clearTimeout(previewDebounceTimer);
  previewDebounceTimer = setTimeout(fn, ms);
}

function setPreviewWatcher(filePath: string, render: () => void) {
  disposePreviewWatcher();
  previewWatcher = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(path.dirname(filePath), path.basename(filePath))
  );
  const trigger = () => debounced(render, PREVIEW_DEBOUNCE_MS);
  previewWatcher.onDidChange(trigger);
  previewWatcher.onDidCreate(trigger);
  previewWatcher.onDidDelete(trigger);
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB','MB','GB','TB']; let i = -1; let v = n;
  do { v /= 1024; i++; } while (v >= 1024 && i < units.length - 1);
  return `${v.toFixed(v >= 10 ? 0 : 1)} ${units[i]}`;
}
function fmtMtime(ms: number): string {
  try {
    const d = new Date(ms);
    return `${d.toLocaleString()}`;
  } catch { return `${ms}`; }
}

async function getContainerStatus(context: vscode.ExtensionContext): Promise<'Up'|'Exited'> {
  const wsHash = computeWsHashFromContext(context);
  if (!wsHash) return 'Exited';
  try {
    const psRes = await spawnAsync('docker', [
      'ps',
      '--filter', 'label=app=yang-oas',
      '--filter', `label=ws=${wsHash}`,
      '--format', '{{.Names}}\t{{.Status}}'
    ]);
    const up = psRes.stdout.split('\n').some(line => /\tUp\b/.test(line));
    return up ? 'Up' : 'Exited';
  } catch { return 'Exited'; }
}

function loadingHtml(filePath: string) {
  return `
  <!doctype html>
  <html>
  <head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
    <style>
      :root{
        --fg: var(--vscode-editor-foreground);
        --bg: var(--vscode-editor-background);
        --muted: var(--vscode-descriptionForeground);
        --border: var(--vscode-editorWidget-border);
        --badge-bg: var(--vscode-badge-background);
        --badge-fg: var(--vscode-badge-foreground);
        --link: var(--vscode-textLink-foreground);
      }
      *{box-sizing:border-box}
      body{margin:0;background:var(--bg);color:var(--fg);font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,"Liberation Mono","Courier New",monospace}
      .top{display:flex;gap:8px;align-items:center;justify-content:space-between;padding:8px 10px;border-bottom:1px solid var(--border)}
      .meta{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
      .badge{padding:2px 6px;border-radius:10px;background:var(--badge-bg);color:var(--badge-fg);font-size:12px}
      .dot{width:8px;height:8px;border-radius:50%;display:inline-block;margin-right:6px}
      .dot.up{background:#2ea043} .dot.exited{background:#d22}
      .actions{display:flex;gap:6px}
      button{border:1px solid var(--border);background:transparent;color:var(--fg);padding:4px 8px;border-radius:6px}
      .center{display:flex;align-items:center;justify-content:center;min-height:120px;color:var(--muted);gap:10px}
      .spin{width:16px;height:16px;border:2px solid var(--muted);border-top-color:transparent;border-radius:50%;animation:sp 1s linear infinite}
      @keyframes sp{to{transform:rotate(1turn)}}
      .path{color:var(--muted);word-break:break-all}
    </style>
  </head>
  <body>
    <div class="top">
      <div class="meta">
        <span class="badge">Loading...</span>
        <span class="badge">Preview</span>
        <span class="path">${escapeHtml(filePath)}</span>
        <span class="badge"><span id="dot" class="dot up"></span><span id="cstat">Up</span></span>
      </div>
      <div class="actions">
        <button disabled>Open in Explorer</button>
        <button disabled>Open Log</button>
        <button disabled>Switch Target</button>
        <button disabled>Wrap</button>
      </div>
    </div>
    <div class="content">
      <div class="center"><span class="spin"></span> Waiting for stable output...</div>
    </div>
    <script>
      const vscode = acquireVsCodeApi();
      window.addEventListener('message', (e) => {
        const m = e.data;
        if (m && m.type === 'containerStatus') {
          const s = m.status === 'Up' ? 'Up' : 'Exited';
          const dot = document.getElementById('dot');
          const txt = document.getElementById('cstat');
          if (dot && txt) {
            dot.className = 'dot ' + (s === 'Up' ? 'up' : 'exited');
            txt.textContent = s;
          }
        }
      });
    </script>
  </body>
  </html>`;
}

async function renderPreview(filePath: string, title: string, context: vscode.ExtensionContext) {
  let size = 0;
  let mtime = 0;
  try {
    const s = await vscode.workspace.fs.stat(vscode.Uri.file(filePath));
    size = s.size;
    mtime = s.mtime;
  } catch { /* ignore */ }

  let text = '';
  let parseOk = true;
  try {
    const buf = await vscode.workspace.fs.readFile(vscode.Uri.file(filePath));
    text = new TextDecoder('utf-8').decode(buf);
    if (text.trim().length === 0) parseOk = false;
    else JSON.parse(text); // validate JSON
  } catch {
    parseOk = false;
  }

  const containerStatus = await getContainerStatus(context);
  const statusDotClass = containerStatus === 'Up' ? 'dot up' : 'dot exited';

  const html = `
  <!doctype html>
  <html>
  <head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
    <style>
      :root{
        --fg: var(--vscode-editor-foreground);
        --bg: var(--vscode-editor-background);
        --muted: var(--vscode-descriptionForeground);
        --border: var(--vscode-editorWidget-border);
        --badge-bg: var(--vscode-badge-background);
        --badge-fg: var(--vscode-badge-foreground);
        --link: var(--vscode-textLink-foreground);
      }
      *{box-sizing:border-box}
      body{margin:0;background:var(--bg);color:var(--fg);font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,"Liberation Mono","Courier New",monospace}
      .top{display:flex;gap:8px;align-items:center;justify-content:space-between;padding:8px 10px;border-bottom:1px solid var(--border)}
      .meta{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
      .badge{padding:2px 6px;border-radius:10px;background:var(--vscode-badge-background);color:var(--vscode-badge-foreground);font-size:12px}
      .dot{width:8px;height:8px;border-radius:50%;display:inline-block;margin-right:6px}
      .dot.up{background:#2ea043} .dot.exited{background:#d22}
      .path{color:var(--vscode-descriptionForeground);word-break:break-all}
      .actions{display:flex;gap:6px;flex-wrap:wrap}
      button{border:1px solid var(--vscode-editorWidget-border);background:transparent;color:var(--fg);padding:4px 8px;border-radius:6px;cursor:pointer}
      button:hover{background:rgba(255,255,255,0.06)}
      .content{padding:10px}
      pre{white-space:pre;overflow:auto}
      .wrap pre{white-space:pre-wrap}
      .empty{padding:24px;border:1px dashed var(--vscode-editorWidget-border);border-radius:12px;color:var(--vscode-descriptionForeground);text-align:center}
      .empty b{color:var(--fg)}
      .kv{display:inline-flex;gap:6px;align-items:center}
    </style>
  </head>
  <body>
    <div class="top">
      <div class="meta">
        <span class="kv"><span id="dot" class="${statusDotClass}"></span><span id="cstat">${escapeHtml(containerStatus)}</span></span>
        <span class="badge">${escapeHtml(path.basename(filePath))}</span>
        <span class="badge">${fmtBytes(size)}</span>
        <span class="badge">${fmtMtime(mtime)}</span>
        <span class="path">${escapeHtml(filePath)}</span>
      </div>
      <div class="actions">
        <button id="openExp">Open in Explorer</button>
        <button id="openLog">Open Log</button>
        <button id="switch">Switch Target</button>
        <button id="wrap">Wrap</button>
      </div>
    </div>
    <div id="root" class="content">
      ${
        parseOk
          ? `<pre>${escapeHtml(text)}</pre>`
          : `<div class="empty">
               <b>No valid output to display.</b><br/>
               The file is empty or not yet ready. Edit your YANG files or check the watcher.<br/><br/>
               <span class="kv"><span id="dot2" class="${statusDotClass}"></span><span id="cstat2">${escapeHtml(containerStatus)}</span></span>
             </div>`
      }
    </div>

    <script>
      const vscode = acquireVsCodeApi();
      const init = vscode.getState() || { wrap: true };
      const setWrap = (w) => {
        if (w) document.body.classList.add('wrap'); else document.body.classList.remove('wrap');
        const btn = document.getElementById('wrap');
        btn.textContent = w ? 'No Wrap' : 'Wrap';
        vscode.setState({ wrap: w });
      };
      setWrap(!!init.wrap);

      document.getElementById('openExp').addEventListener('click', () => vscode.postMessage({ type: 'reveal', path: '${escapeHtml(filePath)}' }));
      document.getElementById('openLog').addEventListener('click', () => vscode.postMessage({ type: 'openLog' }));
      document.getElementById('switch').addEventListener('click', () => vscode.postMessage({ type: 'switchTarget' }));
      document.getElementById('wrap').addEventListener('click', () => setWrap(!(vscode.getState()||{}).wrap));

      function applyStatus(elDot, elTxt, s){
        if (!elDot || !elTxt) return;
        elDot.className = 'dot ' + (s === 'Up' ? 'up' : 'exited');
        elTxt.textContent = s;
      }
      window.addEventListener('message', (e) => {
        const m = e.data;
        if (m && m.type === 'containerStatus') {
          const s = m.status === 'Up' ? 'Up' : 'Exited';
          applyStatus(document.getElementById('dot'), document.getElementById('cstat'), s);
          applyStatus(document.getElementById('dot2'), document.getElementById('cstat2'), s);
        }
      });
    </script>
  </body>
  </html>`;

  previewPanel!.webview.html = html;
  previewPanel!.title = title;
}

async function showOrUpdatePreview(filePath: string, title: string, context: vscode.ExtensionContext) {
  const doRenderStable = async () => {
    const ok = await waitForStableFile(vscode.Uri.file(filePath), 5000, 200);
    await renderPreview(filePath, title, context);
    if (!ok) {
      // already rendered; watcher will re-trigger if needed
    }
  };

  if (!previewPanel) {
    previewPanel = vscode.window.createWebviewPanel(
      'oasPreview',
      title,
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: true, retainContextWhenHidden: true }
    );
    previewPanel.webview.onDidReceiveMessage(async (msg) => {
      try {
        if (msg?.type === 'reveal' && typeof msg.path === 'string') {
          await vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(msg.path));
        } else if (msg?.type === 'openLog') {
          await openWatcherLogCommand(extCtx!);
        } else if (msg?.type === 'switchTarget') {
          await switchAnnotationCommand(extCtx!);
        }
      } catch { /* ignore */ }
    });
    previewPanel.onDidDispose(() => {
      disposePreviewWatcher();
      previewPanel = null;
      previewPath = null;
    });
  }
  previewPath = filePath;

  previewPanel!.webview.html = loadingHtml(filePath);

  setPreviewWatcher(filePath, () => { doRenderStable().catch(() => {}); });
  await doRenderStable();
}

/* -------------------------------------------------
 * status bar + webview status push
 * ------------------------------------------------- */
async function updateStatusBar(context: vscode.ExtensionContext) {
  const wsHash = computeWsHashFromContext(context);
  let status: 'Up' | 'Exited' = 'Exited';
  if (wsHash) {
    try {
      const psRes = await spawnAsync('docker', [
        'ps',
        '--filter', 'label=app=yang-oas',
        '--filter', `label=ws=${wsHash}`,
        '--format', '{{.Names}}\t{{.Status}}'
      ]);
      const up = psRes.stdout.split('\n').some(line => /\tUp\b/.test(line));
      status = up ? 'Up' : 'Exited';
    } catch { status = 'Exited'; }
  }

  const annotation = !!context.workspaceState.get<boolean>(WS_KEYS.lastAnnotation, false);
  const fileLabel = annotation ? 'filtered-oas3.json' : 'oas3.json';

  statusItem.text = `$(container) OAS: ${status} | ${fileLabel}`;
  statusItem.tooltip = 'Click to switch preview (oas3.json / filtered-oas3.json)';
  statusItem.command = 'oas.switchAnnotation';
  statusItem.show();

  const hostDir = context.workspaceState.get<string>(WS_KEYS.lastHostDir);
  const logPath = hostDir ? path.join(hostDir, 'watch-yang.log') : undefined;
  statusLogItem.text = '$(output) OAS Log';
  statusLogItem.tooltip = logPath ? `Open ${logPath}` : 'Log path unknown (run generator first)';
  statusLogItem.command = 'oas.openWatcherLog';
  statusLogItem.show();

  try {
    previewPanel?.webview.postMessage({ type: 'containerStatus', status });
  } catch { /* ignore */ }
}

function startStatusPolling(context: vscode.ExtensionContext) {
  if (statusTimer) clearInterval(statusTimer);
  statusTimer = setInterval(() => { updateStatusBar(context).catch(() => {}); }, 5000);
}

/* -------------------------------------------------
 * main command (OAS watcher)
 * ------------------------------------------------- */
async function runOasGeneratorCommand(context: vscode.ExtensionContext) {
  try {
    const wsFolder = vscode.workspace.workspaceFolders?.[0];
    if (!wsFolder) {
      vscode.window.showErrorMessage('No workspace is open. Please open a workspace that contains YANG files.');
      return;
    }

    const dockerContextFsPath = path.join(context.extensionPath, 'oas_generator');
    OAS_CHANNEL.clear();
    OAS_CHANNEL.show(true);

    const { imageName, containerBase } = getOasNames();
    OAS_CHANNEL.appendLine(`==> Using image name: ${imageName}`);
    OAS_CHANNEL.appendLine(`==> Container base name: ${containerBase}`);

    const exists = await imageExists(imageName);
    if (exists) {
      const choice = await vscode.window.showQuickPick(
        [
          { label: `Use existing image (${imageName})`, action: 'use' as const },
          { label: `rebuild OAS GENERATOR image (${imageName})`, action: 'rebuild' as const }
        ],
        { placeHolder: `Image ${imageName} already exists` }
      );
      if (!choice) return;
      if (choice.action === 'rebuild') {
        const ok = await buildImage(imageName, dockerContextFsPath);
        if (!ok) return;
      } else {
        OAS_CHANNEL.appendLine(`==> Skipping build; using existing image: ${imageName}`);
      }
    } else {
      const ok = await buildImage(imageName, dockerContextFsPath);
      if (!ok) return;
    }

    const defaultHostModulesDir = wsFolder.uri.fsPath;
    const hostModulesDir = await promptHostModulesDirWithValidation(defaultHostModulesDir);
    if (!hostModulesDir) return;

    const modulesSubdir = await vscode.window.showInputBox({
      title: 'MODULES_SUBDIR (relative path under /workdir that contains .yang files, e.g., arp)',
      value: 'arp',
      ignoreFocusOut: true
    });
    if (!modulesSubdir) return;

    const modelFileName = await vscode.window.showInputBox({
      title: 'MODEL_FILE_NAME (main .yang file name, e.g., ipNetToMediaTable.yang)',
      placeHolder: 'e.g. ipNetToMediaTable.yang',
      ignoreFocusOut: true,
      validateInput: (v) => v.trim().endsWith('.yang') ? null : 'A .yang file is required'
    });
    if (!modelFileName) return;

    const annotationPick = await vscode.window.showQuickPick(
      [{ label: 'true' }, { label: 'false' }],
      { title: 'ANNOTATION (turn on annotation-driven filter? filtered-oas3.json will be updated)', placeHolder: 'true or false', ignoreFocusOut: true }
    );
    if (!annotationPick) return;
    const annotationVal = annotationPick.label as 'true' | 'false';

    await context.workspaceState.update(WS_KEYS.lastHostDir, hostModulesDir);
    await context.workspaceState.update(WS_KEYS.lastAnnotation, annotationVal === 'true');

    const wsHash = shortHash(path.resolve(hostModulesDir));
    const effectiveContainerName = `${DEFAULT_CONTAINER_BASE}-${wsHash}`;
    OAS_CHANNEL.appendLine(`==> Effective container name: ${effectiveContainerName}`);
    const extVersion = getExtVersion(context);

    await spawnAsync('docker', ['ps', '-aq',
      '--filter', 'label=app=yang-oas',
      '--filter', `label=ws=${wsHash}`
    ]).then(async ({ stdout }) => {
      const ids = stdout.split('\n').map(s => s.trim()).filter(Boolean);
      if (ids.length) await spawnAsync('docker', ['rm', '-f', ...ids], {});
    }).catch(() => {});
    await spawnAsync('docker', ['rm', '-f', effectiveContainerName], {});

    const volHost = toPosix(path.resolve(hostModulesDir));
    const envs = [
      '-e', 'WATCH_DIR=/workdir',
      '-e', `MODULES=/workdir/${modulesSubdir}`,
      '-e', `MODEL_FILE=/workdir/${modulesSubdir}/${modelFileName}`,
      '-e', `MODEL_FILE_NAME=${modelFileName}`,
      '-e', 'OUTPUT=/workdir/output/swagger.json',
      '-e', 'OAS_OUTPUT=/workdir/output/oas3.json',
      '-e', `ANNOTATION=${annotationVal}`,
    ];
    const labels = [
      '--label', 'app=yang-oas',
      '--label', `ws=${wsHash}`,
      '--label', 'ext=yang-lint-ext',
      '--label', `ext_version=${extVersion}`,
      '--label', `image=${getOasNames().imageName}`,
      '--label', `container_base=${getOasNames().containerBase}`,
    ];
    const runArgs = [
      'run', '-d',
      '--name', effectiveContainerName,
      ...labels,
      '-v', `${volHost}:/workdir:rw`,
      '-w', '/workdir',
      ...envs,
      getOasNames().imageName
    ];

    OAS_CHANNEL.appendLine(`==> Starting container: docker ${runArgs.join(' ')}`);
    const runRes = await spawnAsync('docker', runArgs, {});
    if (runRes.code !== 0) {
      vscode.window.showErrorMessage('Failed to start container.');
      return;
    }

    const psRes = await spawnAsync('docker', [
      'ps',
      '--filter', 'label=app=yang-oas',
      '--filter', `label=ws=${wsHash}`,
      '--format', '{{.Names}}\t{{.Status}}'
    ]);
    const up = psRes.stdout.split('\n').some(line => /\tUp\b/.test(line));
    if (!up) {
      vscode.window.showWarningMessage('Container is not running.');
      return;
    }
    vscode.window.showInformationMessage('OAS watcher container started successfully. You can start modifying YANG files.');

    const targetFileName = annotationVal === 'true' ? 'filtered-oas3.json' : 'oas3.json';
    const targetFsPath = path.join(hostModulesDir, 'output', targetFileName);
    const targetUri = vscode.Uri.file(targetFsPath);

    OAS_CHANNEL.appendLine(`==> Waiting for ${targetFileName} to appear and stabilize...`);
    const appeared = await waitForStableFile(targetUri, 20_000, 200);
    if (!appeared) {
      vscode.window.showWarningMessage(`Unable to detect a stable ${targetFileName}.`);
      return;
    }

    await showOrUpdatePreview(targetFsPath, `OAS Preview - ${targetFileName}`, context);
    await updateStatusBar(context);
  } catch (err: any) {
    OAS_CHANNEL.appendLine(String(err?.stack || err));
    vscode.window.showErrorMessage('Error running OAS generator command.');
  }
}

/* -------------------------------------------------
 * extra commands
 * ------------------------------------------------- */
async function rebuildGeneratorImageCommand(context: vscode.ExtensionContext) {
  try {
    const dockerContextFsPath = path.join(context.extensionPath, 'oas_generator');
    OAS_CHANNEL.clear();
    OAS_CHANNEL.show(true);

    const { imageName } = getOasNames();
    const ok = await buildImage(imageName, dockerContextFsPath);
    if (!ok) return;

    await updateStatusBar(context);
  } catch (err: any) {
    OAS_CHANNEL.appendLine(String(err?.stack || err));
    vscode.window.showErrorMessage('Error rebuilding image.');
  }
}

async function stopContainerCommand(context: vscode.ExtensionContext) {
  const wsHash = computeWsHashFromContext(context);
  if (!wsHash) {
    vscode.window.showWarningMessage('No known workspace path. Run the generator first.');
    return;
  }
  OAS_CHANNEL.show(true);
  OAS_CHANNEL.appendLine(`==> Stopping containers with labels: app=yang-oas, ws=${wsHash}`);
  const listRes = await spawnAsync('docker', [
    'ps', '-aq',
    '--filter', 'label=app=yang-oas',
    '--filter', `label=ws=${wsHash}`
  ]);
  const ids = listRes.stdout.split('\n').map(s => s.trim()).filter(Boolean);
  if (!ids.length) {
    vscode.window.showInformationMessage('No matching OAS containers found to stop.');
  } else {
    await spawnAsync('docker', ['rm', '-f', ...ids], {});
    vscode.window.showInformationMessage(`Removed ${ids.length} OAS container(s).`);
  }
  await updateStatusBar(context);
}

async function openOutputFolderCommand(context: vscode.ExtensionContext) {
  const hostDir = context.workspaceState.get<string>(WS_KEYS.lastHostDir);
  if (!hostDir) {
    vscode.window.showWarningMessage('Output path is unknown. Run "OAS Generator: Build & Run Watcher" first.');
    return;
  }
  const outputDir = path.join(hostDir, 'output');
  const uri = vscode.Uri.file(outputDir);
  try {
    await vscode.workspace.fs.stat(uri);
  } catch {
    vscode.window.showWarningMessage(`Output folder does not exist: ${outputDir}`);
    return;
  }
  await vscode.commands.executeCommand('revealInExplorer', uri);
}

async function switchAnnotationCommand(context: vscode.ExtensionContext) {
  const hostDir = context.workspaceState.get<string>(WS_KEYS.lastHostDir);
  if (!hostDir) {
    vscode.window.showWarningMessage('Preview path is unknown. Run "OAS Generator: Build & Run Watcher" first.');
    return;
  }

  const current = !!context.workspaceState.get<boolean>(WS_KEYS.lastAnnotation, false);
  const pick = await vscode.window.showQuickPick(
    [{ label: 'true' }, { label: 'false' }],
    { title: `ANNOTATION (current: ${current ? 'true' : 'false'})`, placeHolder: 'true or false', ignoreFocusOut: true }
  );
  if (!pick) return;

  const newVal = pick.label === 'true';
  await context.workspaceState.update(WS_KEYS.lastAnnotation, newVal);

  const targetFileName = newVal ? 'filtered-oas3.json' : 'oas3.json';
  const targetFsPath = path.join(hostDir, 'output', targetFileName);
  const ok = await waitForStableFile(vscode.Uri.file(targetFsPath), 10_000, 200);
  if (!ok) {
    vscode.window.showWarningMessage(`Target preview file not found yet: ${targetFileName}`);
  }
  await showOrUpdatePreview(targetFsPath, `OAS Preview - ${targetFileName}`, context);
  await updateStatusBar(context);
}

async function openWatcherLogCommand(context: vscode.ExtensionContext) {
  const hostDir = context.workspaceState.get<string>(WS_KEYS.lastHostDir);
  if (!hostDir) {
    vscode.window.showWarningMessage('Log path is unknown. Run "OAS Generator: Build & Run Watcher" first.');
    return;
  }
  const logPath = path.join(hostDir, 'watch-yang.log');
  const uri = vscode.Uri.file(logPath);
  try {
    await vscode.workspace.fs.stat(uri);
  } catch {
    vscode.window.showWarningMessage(`Log file does not exist: ${logPath}`);
    return;
  }
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(doc, { preview: true });
}

/* -------------------------------------------------
 * AI change summary (API key + model selection + execution)
 * ------------------------------------------------- */
async function promptForAiApiKey(context: vscode.ExtensionContext): Promise<string | undefined> {
  const key = await vscode.window.showInputBox({
    title: 'Enter AI API key',
    prompt: 'Provide your API key for the AI service (OpenAI-compatible)',
    password: true,
    ignoreFocusOut: true
  });
  const trimmed = key?.trim();
  if (!trimmed) return undefined;
  await setAiApiKey(context, trimmed);
  vscode.window.showInformationMessage('AI API key saved.');
  return trimmed;
}

async function enterAiApiKeyCommand(context: vscode.ExtensionContext) {
  await promptForAiApiKey(context);
}

async function ensureAiApiKey(context: vscode.ExtensionContext): Promise<string | undefined> {
  const key = await getAiApiKey(context);
  if (key) return key;
  return await promptForAiApiKey(context);
}

function parseJsonOrThrow(text: string, sourceLabel: string): any {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON from ${sourceLabel}: ${text.slice(0, 500)}`);
  }
}

async function listAiModels(apiKey: string): Promise<string[]> {
  const res = await fetch(`${getAiApiBase()}/v1/models`, {
    method: 'GET',
    headers: {
      'Accept': 'application/json',
      Authorization: `Bearer ${apiKey}`
    }
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`AI model listing failed (${res.status}): ${text.slice(0, 500)}`);
  }
  const json = parseJsonOrThrow(text, 'AI service /v1/models');
  const models = Array.isArray(json?.data) ? json.data : [];
  const ids = models.map((m: any) => m?.id).filter(Boolean).map((id: any) => String(id));
  return Array.from(new Set(ids));
}

async function chooseAiModel(context: vscode.ExtensionContext, apiKey: string): Promise<string | undefined> {
  try {
    const models = await listAiModels(apiKey);
    if (!models.length) {
      vscode.window.showErrorMessage('No AI models available from the API.');
      return undefined;
    }
    const pick = await vscode.window.showQuickPick(models, {
      title: 'Choose AI model',
      placeHolder: `Found ${models.length} models`
    });
    if (!pick) return undefined;
    await setAiModel(context, pick);
    vscode.window.showInformationMessage(`AI model set to ${pick}.`);
    return pick;
  } catch (err: any) {
    const msg = err?.message || String(err);
    vscode.window.showErrorMessage(`Failed to load AI models: ${msg}`);
    return undefined;
  }
}

async function chooseAiModelCommand(context: vscode.ExtensionContext) {
  const key = await ensureAiApiKey(context);
  if (!key) return;
  await chooseAiModel(context, key);
}

async function ensureAiModel(context: vscode.ExtensionContext, apiKey: string): Promise<string | undefined> {
  const model = await getAiModel(context);
  if (model) return model;
  return await chooseAiModel(context, apiKey);
}

type DiffOp = {
  type: 'equal' | 'add' | 'del';
  value: string;
  oldIndex?: number;
  newIndex?: number;
};

function diffLines(original: string, current: string): DiffOp[] {
  const a = original.split(/\r?\n/);
  const b = current.split(/\r?\n/);
  const n = a.length;
  const m = b.length;

  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: 'equal', value: a[i], oldIndex: i, newIndex: j });
      i++; j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: 'del', value: a[i], oldIndex: i });
      i++;
    } else {
      ops.push({ type: 'add', value: b[j], newIndex: j });
      j++;
    }
  }
  while (i < n) {
    ops.push({ type: 'del', value: a[i], oldIndex: i });
    i++;
  }
  while (j < m) {
    ops.push({ type: 'add', value: b[j], newIndex: j });
    j++;
  }
  return ops;
}

function buildUnifiedDiff(original: string, current: string): string {
  const ops = diffLines(original, current);
  if (!ops.some(op => op.type !== 'equal')) return '';

  const context = 2;
  const hunks: string[] = [];
  let idx = 0;

  while (idx < ops.length) {
    while (idx < ops.length && ops[idx].type === 'equal') idx++;
    if (idx >= ops.length) break;

    const hunkStart = Math.max(0, idx - context);
    let hunkEnd = idx;
    let lastChange = idx;
    while (hunkEnd < ops.length) {
      if (ops[hunkEnd].type !== 'equal') {
        lastChange = hunkEnd;
      } else if (hunkEnd - lastChange > context) {
        break;
      }
      hunkEnd++;
    }

    const slice = ops.slice(hunkStart, hunkEnd);
    const oldStart = ((slice.find(op => op.oldIndex !== undefined)?.oldIndex ?? 0) + 1);
    const newStart = ((slice.find(op => op.newIndex !== undefined)?.newIndex ?? 0) + 1);
    const oldLen = slice.filter(op => op.type !== 'add').length;
    const newLen = slice.filter(op => op.type !== 'del').length;

    const lines: string[] = [];
    for (const op of slice) {
      const sign = op.type === 'add' ? '+' : op.type === 'del' ? '-' : ' ';
      lines.push(`${sign}${op.value}`);
    }

    hunks.push(`@@ -${oldStart},${oldLen} +${newStart},${newLen} @@\n${lines.join('\n')}`);
    idx = hunkEnd;
  }

  return hunks.join('\n');
}

async function callAiSummary(apiKey: string, model: string, diff: string, fileLabel: string): Promise<string> {
  const body = {
    model,
    temperature: 0.2,
    messages: [
      {
        role: 'system',
        content:
          'You are a YANG change reviewer. Summarize code updates and assess risk and compatibility based on the diff.'
      },
      {
        role: 'user',
        content:
          `File: ${fileLabel}\n` +
          'Mode: baseline + update\n' +
          'Diff (line-level, include punctuation-only edits):\n' +
          diff +
          '\n\n' +
          'Return a concise, human-readable summary with: ' +
          '1) what changed, 2) risk/impact (including backward compatibility), 3) regression/edge concerns, 4) suggested checks or tests.'
      }
    ]
  };

  const res = await fetch(`${getAiApiBase()}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`AI request failed (${res.status}): ${errText.slice(0, 500)}`);
  }
  const json: any = parseJsonOrThrow(await res.text(), 'AI service /v1/chat/completions');
  const content = json?.choices?.[0]?.message?.content;
  if (!content || typeof content !== 'string') {
    throw new Error('Empty response from AI model.');
  }
  return content.trim();
}

async function callAiDiffReportSummary(apiKey: string, model: string, reportJson: string, reportPath: string): Promise<string> {
  const body = {
    model,
    temperature: 0.2,
    messages: [
      {
        role: 'system',
        content:
          'You are a meticulous YANG compatibility report analyst. You must not omit any detail from the report.'
      },
      {
        role: 'user',
        content:
          `Report file: ${reportPath}\n` +
          'Task: Summarize the report WITHOUT missing any detail. Use the report content exactly.\n' +
          'You must provide:\n' +
          '1) Count of breaking/non-compatible and list every item.\n' +
          '2) Count of compatible and list every item.\n' +
          '3) Which items are added, changed, deleted (list every item under each).\n' +
          '4) Risk summary based on the non-compatible items.\n' +
          '5) Functional change summary based on the compatible items.\n' +
          'If a category is empty, explicitly say "none".\n' +
          'Report JSON:\n' +
          reportJson
      }
    ]
  };

  const res = await fetch(`${getAiApiBase()}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`AI request failed (${res.status}): ${errText.slice(0, 500)}`);
  }
  const json: any = parseJsonOrThrow(await res.text(), 'AI service /v1/chat/completions');
  const content = json?.choices?.[0]?.message?.content;
  if (!content || typeof content !== 'string') {
    throw new Error('Empty response from AI model.');
  }
  return content.trim();
}

function buildAiSummaryHtml(summary: string, fileLabel: string, model: string): string {
  const safe = escapeHtml(summary);
  const safeFile = escapeHtml(fileLabel);
  const safeModel = escapeHtml(model);
  const safeDate = escapeHtml(new Date().toLocaleString());
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <style>
    :root {
      color-scheme: light dark;
      --bg: #0f172a;
      --panel: #111827;
      --card: #1f2937;
      --text: #e5e7eb;
      --muted: #9ca3af;
      --accent: #7c3aed;
      --border: #374151;
    }
    body {
      margin: 0;
      font-family: 'Segoe UI', 'Helvetica Neue', Arial, sans-serif;
      background: var(--bg);
      color: var(--text);
    }
    .wrap {
      max-width: 900px;
      margin: 32px auto;
      padding: 0 24px 48px;
    }
    .card {
      background: linear-gradient(135deg, rgba(124,58,237,0.12), rgba(59,130,246,0.05)), var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 24px 24px 16px;
      box-shadow: 0 18px 40px rgba(0,0,0,0.35);
    }
    h1 {
      margin: 0 0 8px;
      font-size: 22px;
      letter-spacing: 0.3px;
    }
    .meta {
      display: flex;
      gap: 12px;
      align-items: center;
      color: var(--muted);
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: 0.6px;
    }
    .tag {
      padding: 3px 10px;
      border: 1px solid var(--border);
      border-radius: 999px;
      background: rgba(124,58,237,0.14);
      color: #e0e7ff;
      font-weight: 600;
    }
    .body {
      margin-top: 18px;
      padding: 18px 20px;
      background: rgba(15,23,42,0.55);
      border: 1px solid var(--border);
      border-radius: 12px;
      line-height: 1.65;
      white-space: pre-wrap;
      font-size: 14px;
    }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <h1>AI Change Summary</h1>
      <div class="meta">
        <span class="tag">${safeFile}</span>
        <span>${safeDate}</span>
        <span>Model: ${safeModel}</span>
      </div>
      <div class="body">${safe}</div>
    </div>
  </div>
</body>
</html>`;
}

function showAiSummaryPanel(context: vscode.ExtensionContext) {
  if (!aiSummaryContent) {
    vscode.window.showWarningMessage('No AI summary available. Run "AI change summary" first.');
    return;
  }
  if (aiSummaryPanel) {
    try {
      aiSummaryPanel.webview.html = aiSummaryContent.html;
      aiSummaryPanel.reveal(vscode.ViewColumn.Beside, true);
      return;
    } catch { aiSummaryPanel = null; }
  }
  aiSummaryPanel = vscode.window.createWebviewPanel(
    'yangAiSummary',
    aiSummaryContent.title,
    { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
    { enableScripts: false }
  );
  aiSummaryPanel.webview.html = aiSummaryContent.html;
  aiSummaryPanel.onDidDispose(() => { aiSummaryPanel = null; });
}

function showAiSummaryCommand(context: vscode.ExtensionContext) {
  showAiSummaryPanel(context);
}

function buildDiffSummaryHtml(summary: string, summaryPath: string, model: string): string {
  const safe = escapeHtml(summary);
  const safePath = escapeHtml(summaryPath);
  const safeModel = escapeHtml(model);
  const safeDate = escapeHtml(new Date().toLocaleString());
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <style>
    :root {
      color-scheme: light dark;
      --bg: #0b1220;
      --panel: #111827;
      --card: #1f2937;
      --text: #e5e7eb;
      --muted: #9ca3af;
      --border: #374151;
    }
    body {
      margin: 0;
      font-family: 'Segoe UI', 'Helvetica Neue', Arial, sans-serif;
      background: var(--bg);
      color: var(--text);
    }
    .wrap {
      max-width: 900px;
      margin: 32px auto;
      padding: 0 24px 48px;
    }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 24px 24px 16px;
      box-shadow: 0 18px 40px rgba(0,0,0,0.35);
    }
    h1 {
      margin: 0 0 8px;
      font-size: 22px;
      letter-spacing: 0.3px;
    }
    .meta {
      display: flex;
      gap: 12px;
      align-items: center;
      color: var(--muted);
      font-size: 12px;
      flex-wrap: wrap;
    }
    .path {
      max-width: 100%;
      white-space: normal;
      word-break: break-all;
      overflow-wrap: anywhere;
    }
    .body {
      margin-top: 18px;
      padding: 18px 20px;
      background: rgba(15,23,42,0.55);
      border: 1px solid var(--border);
      border-radius: 12px;
      line-height: 1.65;
      white-space: pre-wrap;
      font-size: 14px;
    }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <h1>AI Diff Report Summary</h1>
      <div class="meta">
        <span class="path">${safePath}</span>
        <span>${safeDate}</span>
        <span>Model: ${safeModel}</span>
      </div>
      <div class="body">${safe}</div>
    </div>
  </div>
</body>
</html>`;
}

function showDiffSummaryPanel(summary: string, summaryPath: string, model: string) {
  const title = 'AI Diff Report Summary';
  const html = buildDiffSummaryHtml(summary, summaryPath, model);
  if (diffReportSummaryPanel) {
    try {
      diffReportSummaryPanel.webview.html = html;
      diffReportSummaryPanel.reveal(vscode.ViewColumn.Beside, true);
      return;
    } catch { diffReportSummaryPanel = null; }
  }
  diffReportSummaryPanel = vscode.window.createWebviewPanel(
    'yangDiffReportSummary',
    title,
    vscode.ViewColumn.Beside,
    { enableScripts: false, retainContextWhenHidden: true }
  );
  diffReportSummaryPanel.webview.html = html;
  diffReportSummaryPanel.onDidDispose(() => { diffReportSummaryPanel = null; });
}

async function generateAiDiffReportSummary(context: vscode.ExtensionContext, reportPath: string) {
  const apiKey = await ensureAiApiKey(context);
  if (!apiKey) {
    diffReportPanel?.webview.postMessage({ type: 'aiDiffReportSummaryResult', status: 'failed' });
    return;
  }
  const model = await ensureAiModel(context, apiKey);
  if (!model) {
    diffReportPanel?.webview.postMessage({ type: 'aiDiffReportSummaryResult', status: 'failed' });
    return;
  }

  const reportUri = vscode.Uri.file(reportPath);
  let reportText = '';
  try {
    const buf = await vscode.workspace.fs.readFile(reportUri);
    reportText = buf.toString();
  } catch (err: any) {
    vscode.window.showErrorMessage(`Failed to read final_report.json: ${err?.message || err}`);
    diffReportPanel?.webview.postMessage({ type: 'aiDiffReportSummaryResult', status: 'failed' });
    return;
  }

  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'AI diff report summary' },
    async progress => {
      progress.report({ message: `Contacting AI model (${model})...` });
      try {
        const summary = await callAiDiffReportSummary(apiKey, model, reportText, reportPath);
        AI_CHANNEL.clear();
        AI_CHANNEL.appendLine(`# AI diff report summary for ${reportPath}`);
        AI_CHANNEL.appendLine('');
        AI_CHANNEL.appendLine(summary);
        AI_CHANNEL.show(true);
        const summaryPath = path.join(path.dirname(reportPath), 'final_report_summary.txt');
        try {
          await vscode.workspace.fs.writeFile(vscode.Uri.file(summaryPath), Buffer.from(summary, 'utf8'));
        } catch (err: any) {
          vscode.window.showErrorMessage(`Failed to write summary file: ${err?.message || err}`);
          diffReportPanel?.webview.postMessage({ type: 'aiDiffReportSummaryResult', status: 'failed' });
          return;
        }
        showDiffSummaryPanel(summary, summaryPath, model);
        vscode.window.showInformationMessage('AI diff report summary ready.');
        diffReportPanel?.webview.postMessage({ type: 'aiDiffReportSummaryResult', status: 'success' });
      } catch (err: any) {
        const msg = err?.message || String(err);
        AI_CHANNEL.appendLine(`[error] ${msg}`);
        AI_CHANNEL.show(true);
        vscode.window.showErrorMessage(`AI diff report summary failed: ${msg}`);
        diffReportPanel?.webview.postMessage({ type: 'aiDiffReportSummaryResult', status: 'failed' });
      }
    }
  );
}

/* -------------------------------------------------
 * YANG diff tool (pyang plugin)
 * ------------------------------------------------- */
function isDiffToolDisabled(context: vscode.ExtensionContext): boolean {
  return context.globalState.get<boolean>(DIFF_TOOL_STATE_KEYS.disabled, false);
}

async function setDiffToolDisabled(context: vscode.ExtensionContext, disabled: boolean): Promise<void> {
  await context.globalState.update(DIFF_TOOL_STATE_KEYS.disabled, disabled);
}

async function getPythonCommand(): Promise<string | undefined> {
  if (cachedPythonCmd) return cachedPythonCmd;
  const candidates = os.platform() === 'win32'
    ? ['python', 'py', 'python3']
    : ['python3', 'python'];
  for (const cmd of candidates) {
    const res = await spawnAsyncToChannel(DIFF_CHANNEL, cmd, ['-V'], {}, false);
    if (res.code === 0) {
      cachedPythonCmd = cmd;
      return cmd;
    }
  }
  return undefined;
}

async function isPyangAvailable(pythonCmd: string): Promise<boolean> {
  const res = await spawnAsyncToChannel(DIFF_CHANNEL, pythonCmd, ['-m', 'pyang', '--help'], {}, false);
  return res.code === 0;
}

async function isPythonModuleAvailable(pythonCmd: string, moduleName: string): Promise<boolean> {
  const res = await spawnAsyncToChannel(DIFF_CHANNEL, pythonCmd, ['-c', `import ${moduleName}`], {}, false);
  return res.code === 0;
}

async function pipInstall(pythonCmd: string, installArgs: string[], label: string): Promise<boolean> {
  return await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: label },
    async () => {
      DIFF_CHANNEL.appendLine(`==> ${label}`);
      const res = await spawnAsyncToChannel(DIFF_CHANNEL, pythonCmd, ['-m', 'pip', 'install', ...installArgs]);
      if (res.code !== 0) {
        DIFF_CHANNEL.show(true);
        return false;
      }
      return true;
    }
  );
}

async function ensurePythonDeps(pythonCmd: string): Promise<boolean> {
  for (const dep of DIFF_TOOL_PIP_DEPS) {
    const ok = await isPythonModuleAvailable(pythonCmd, dep.module);
    if (ok) continue;
    const installed = await pipInstall(pythonCmd, [dep.pip], `Installing ${dep.pip}`);
    if (!installed) {
      vscode.window.showErrorMessage(`Failed to install dependency: ${dep.pip}`);
      return false;
    }
  }
  return true;
}

async function ensurePyangInstalled(
  context: vscode.ExtensionContext,
  pythonCmd: string,
  interactive: boolean
): Promise<boolean> {
  if (await isPyangAvailable(pythonCmd)) return true;
  if (!interactive) return false;

  const choice = await vscode.window.showWarningMessage(
    'pyang is required for the YANG diff tool. Install it now?',
    { modal: true },
    'Install',
    'Cancel'
  );
  if (choice !== 'Install') {
    await setDiffToolDisabled(context, true);
    vscode.window.showWarningMessage('YANG diff tool disabled because pyang was not installed.');
    return false;
  }

  const ok = await pipInstall(pythonCmd, ['pyang'], 'Installing pyang');
  if (!ok) {
    vscode.window.showErrorMessage('pyang installation failed.');
    return false;
  }
  if (!(await isPyangAvailable(pythonCmd))) {
    vscode.window.showErrorMessage('pyang is still not available after installation.');
    return false;
  }
  vscode.window.showInformationMessage('pyang installed successfully.');
  return true;
}

async function ensureWhlInstalled(context: vscode.ExtensionContext, pythonCmd: string): Promise<boolean> {
  const whlPath = context.asAbsolutePath(DIFF_WHL_FILENAME);
  try {
    await vscode.workspace.fs.stat(vscode.Uri.file(whlPath));
  } catch {
    vscode.window.showErrorMessage(`Missing bundled package: ${DIFF_WHL_FILENAME}`);
    return false;
  }

  const installed = context.globalState.get<boolean>(DIFF_TOOL_STATE_KEYS.whlInstalled, false);
  const lastFile = context.globalState.get<string>(DIFF_TOOL_STATE_KEYS.whlFile, '');
  if (installed && lastFile === DIFF_WHL_FILENAME) {
    return await ensurePythonDeps(pythonCmd);
  }

  const ok = await pipInstall(pythonCmd, [whlPath], `Installing ${DIFF_WHL_FILENAME}`);
  if (!ok) {
    vscode.window.showErrorMessage('YANG comparator package installation failed.');
    return false;
  }
  const depsOk = await ensurePythonDeps(pythonCmd);
  if (!depsOk) return false;
  await context.globalState.update(DIFF_TOOL_STATE_KEYS.whlInstalled, true);
  await context.globalState.update(DIFF_TOOL_STATE_KEYS.whlFile, DIFF_WHL_FILENAME);
  vscode.window.showInformationMessage('YANG comparator package installed successfully.');
  return true;
}

async function ensureDiffToolReady(
  context: vscode.ExtensionContext,
  interactive: boolean,
  showDisabledMessage = true
): Promise<{ ok: boolean; pythonCmd?: string }> {
  if (isDiffToolDisabled(context)) {
    if (showDisabledMessage) {
      vscode.window.showWarningMessage('YANG diff tool is disabled because pyang installation was declined.');
    }
    return { ok: false };
  }
  const pythonCmd = await getPythonCommand();
  if (!pythonCmd) {
    if (interactive) vscode.window.showErrorMessage('Python was not found in PATH.');
    return { ok: false };
  }
  const pyangOk = await ensurePyangInstalled(context, pythonCmd, interactive);
  if (!pyangOk) return { ok: false };
  const whlOk = await ensureWhlInstalled(context, pythonCmd);
  if (!whlOk) return { ok: false };
  return { ok: true, pythonCmd };
}

async function initDiffToolOnActivate(context: vscode.ExtensionContext) {
  if (isDiffToolDisabled(context)) return;
  const asked = context.globalState.get<boolean>(DIFF_TOOL_STATE_KEYS.initAsked, false);
  if (asked) return;
  await context.globalState.update(DIFF_TOOL_STATE_KEYS.initAsked, true);
  await ensureDiffToolReady(context, true, false);
}

async function pickYangFile(title: string, openLabel: string): Promise<string | undefined> {
  const sel = await vscode.window.showOpenDialog({
    canSelectFiles: true,
    canSelectFolders: false,
    canSelectMany: false,
    title,
    openLabel,
    filters: { YANG: ['yang'] }
  });
  return sel?.[0]?.fsPath;
}

async function pickFolder(title: string, openLabel: string): Promise<string | undefined> {
  const sel = await vscode.window.showOpenDialog({
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
    title,
    openLabel
  });
  return sel?.[0]?.fsPath;
}

async function resolveOutputDir(context: vscode.ExtensionContext): Promise<string | undefined> {
  const sel = await vscode.window.showOpenDialog({
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
    title: 'Select output directory (optional)',
    openLabel: 'Select output folder'
  });
  if (sel?.[0]?.fsPath) return sel[0].fsPath;

  const root = getWorkspaceRootForUri(vscode.window.activeTextEditor?.document?.uri) || getFirstWorkspaceRootFsPath();
  if (!root) {
    vscode.window.showErrorMessage('No workspace is open. Please select an output folder.');
    return undefined;
  }
  const outDir = path.join(root, 'output');
  try {
    await vscode.workspace.fs.createDirectory(vscode.Uri.file(outDir));
  } catch (err: any) {
    vscode.window.showErrorMessage(`Failed to create output folder: ${err?.message || err}`);
    return undefined;
  }
  return outDir;
}

function buildDiffReportHtml(content: string, reportPath: string): string {
  const safeContent = escapeHtml(content);
  const safePath = escapeHtml(reportPath);
  const safeDate = escapeHtml(new Date().toLocaleString());
  const reportPathJs = JSON.stringify(reportPath);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <style>
    :root {
      color-scheme: light dark;
      --bg: #0b1220;
      --panel: #111827;
      --text: #e5e7eb;
      --muted: #9ca3af;
      --border: #243044;
    }
    body {
      margin: 0;
      font-family: 'Segoe UI', 'Helvetica Neue', Arial, sans-serif;
      background: var(--bg);
      color: var(--text);
    }
    .wrap {
      max-width: 960px;
      margin: 24px auto;
      padding: 0 20px 32px;
    }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 20px;
      box-shadow: 0 14px 30px rgba(0,0,0,0.35);
    }
    h1 {
      margin: 0 0 6px;
      font-size: 20px;
      letter-spacing: 0.2px;
    }
    .meta {
      color: var(--muted);
      font-size: 12px;
      margin-bottom: 12px;
      display: flex;
      gap: 12px;
      flex-wrap: wrap;
    }
    .actions {
      margin: 12px 0 0;
      display: flex;
      gap: 10px;
      align-items: center;
    }
    button {
      border: 1px solid var(--border);
      background: #0f172a;
      color: var(--text);
      padding: 6px 12px;
      border-radius: 8px;
      cursor: pointer;
      font-size: 12px;
    }
    button:disabled {
      opacity: 0.6;
      cursor: default;
    }
    pre {
      margin: 0;
      padding: 16px;
      background: #0f172a;
      border: 1px solid var(--border);
      border-radius: 10px;
      white-space: pre-wrap;
      word-break: break-word;
      font-size: 12px;
      line-height: 1.6;
    }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <h1>YANG Diff Tool Report</h1>
      <div class="meta">
        <span>${safePath}</span>
        <span>${safeDate}</span>
      </div>
      <div class="actions">
        <button id="aiSummaryBtn">AI_diff_report_summary</button>
      </div>
      <pre>${safeContent}</pre>
    </div>
  </div>
  <script>
    const vscode = acquireVsCodeApi();
    const btn = document.getElementById('aiSummaryBtn');
    btn?.addEventListener('click', () => {
      btn.disabled = true;
      btn.textContent = 'Generating...';
      vscode.postMessage({ type: 'aiDiffReportSummary', reportPath: ${reportPathJs} });
    });
    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg || msg.type !== 'aiDiffReportSummaryResult') return;
      if (msg.status === 'success') {
        btn.textContent = 'summary generated successfully';
        btn.disabled = false;
      } else if (msg.status === 'failed') {
        btn.textContent = 'summary generated failed';
        btn.disabled = false;
      }
    });
  </script>
</body>
</html>`;
}

function showDiffReportPanel(context: vscode.ExtensionContext, content: string, reportPath: string) {
  const title = 'YANG Diff Tool Report';
  const html = buildDiffReportHtml(content, reportPath);
  if (diffReportPanel) {
    try {
      diffReportPanel.webview.html = html;
      diffReportPanel.reveal(vscode.ViewColumn.Beside, true);
      return;
    } catch { diffReportPanel = null; }
  }
  diffReportPanel = vscode.window.createWebviewPanel(
    'yangDiffReport',
    title,
    vscode.ViewColumn.Beside,
    { enableScripts: true, retainContextWhenHidden: true }
  );
  diffReportPanel.webview.html = html;
  if (!diffReportPanelListenerAttached) {
    diffReportPanel.webview.onDidReceiveMessage(async (msg) => {
      if (msg?.type !== 'aiDiffReportSummary') return;
      const targetPath = typeof msg.reportPath === 'string' ? msg.reportPath : '';
      if (!targetPath) {
        vscode.window.showErrorMessage('Invalid report path for AI summary.');
        return;
      }
      await generateAiDiffReportSummary(context, targetPath);
    });
    diffReportPanelListenerAttached = true;
  }
  diffReportPanel.onDidDispose(() => {
    diffReportPanel = null;
    diffReportPanelListenerAttached = false;
  });
}

async function generateYangDiffReportCommand(context: vscode.ExtensionContext) {
  if (isDiffToolDisabled(context)) {
    vscode.window.showWarningMessage('YANG diff tool is disabled because pyang installation was declined.');
    return;
  }
  const ready = await ensureDiffToolReady(context, true);
  if (!ready.ok || !ready.pythonCmd) return;

  const oldVersion = await pickYangFile(
    'Select OLD YANG module file for --old-version',
    'Use as OLD file'
  );
  if (!oldVersion) return;
  const newVersion = await pickYangFile(
    'Select NEW YANG module file for --new-version',
    'Use as NEW file'
  );
  if (!newVersion) return;
  const oldDir = path.dirname(oldVersion);
  const newDir = path.dirname(newVersion);
  const outputDir = await resolveOutputDir(context);
  if (!outputDir) return;

  const args = [
    '-m', 'pyang',
    '--check-compatibility',
    '--old-version', oldVersion,
    '--new-version', newVersion,
    '--old-dir', oldDir,
    '--new-dir', newDir,
    '--output-dir', outputDir
  ];

  DIFF_CHANNEL.clear();
  DIFF_CHANNEL.appendLine('==> Running YANG diff tool');
  DIFF_CHANNEL.appendLine(`${ready.pythonCmd} ${args.join(' ')}`);
  DIFF_CHANNEL.appendLine(`Using old-dir: ${oldDir}`);
  DIFF_CHANNEL.appendLine(`Using new-dir: ${newDir}`);

  const cwd = getWorkspaceRootForUri(vscode.window.activeTextEditor?.document?.uri) || getFirstWorkspaceRootFsPath() || undefined;
  const res = await spawnAsyncToChannel(DIFF_CHANNEL, ready.pythonCmd, args, cwd ? { cwd } : {});
  if (res.code !== 0) {
    DIFF_CHANNEL.show(true);
    vscode.window.showErrorMessage('YANG diff tool failed. See "YANG Diff Tool" output for details.');
    return;
  }

  const reportPath = path.join(outputDir, 'final_report.json');
  const reportUri = vscode.Uri.file(reportPath);
  try {
    await vscode.workspace.fs.stat(reportUri);
  } catch {
    vscode.window.showErrorMessage(`final_report.json not found in: ${outputDir}`);
    return;
  }

  const buf = await vscode.workspace.fs.readFile(reportUri);
  const content = buf.toString();
  showDiffReportPanel(context, content, reportPath);
  vscode.window.showInformationMessage('YANG diff tool report generated.');
}

/* -------------------------------------------------
 * Rule list webview + CodeLens
 * ------------------------------------------------- */
function modeFromConfig(): Mode {
  const cfg = vscode.workspace.getConfiguration('yangeditor');
  return cfg.get<string>('ruleSet') === 'update' ? 'update' : 'create';
}

async function loadRulesForWorkspace(uri?: vscode.Uri) {
  const root = getWorkspaceRootForUri(uri);
  if (!root) throw new Error('No workspace is open.');
  const cfg = vscode.workspace.getConfiguration('yangeditor');
  const ruleDir = String(cfg.get('ruleDir') || DEFAULT_RULESET_DIR_REL);
  const mode = modeFromConfig();
  return { mode, ...loadRulesFromWorkspace(root, ruleDir, mode) };
}

function renderRuleListHtml(rules: any[], mode: Mode, ruleDir: string): string {
  const payload = JSON.stringify(rules);
  const safeDir = escapeHtml(ruleDir);
  const safeMode = escapeHtml(mode);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <style>
    :root {
      color-scheme: light dark;
      --bg: #0b1221;
      --panel: #0f172a;
      --card: #111827;
      --border: #1f2937;
      --muted: #94a3b8;
      --text: #e2e8f0;
      --accent: #38bdf8;
      --error: #f87171;
      --warn: #fbbf24;
      --info: #38bdf8;
    }
    body { margin: 0; background: var(--bg); color: var(--text); font-family: 'Segoe UI','Helvetica Neue',Arial,sans-serif; }
    .wrap { max-width: 1100px; margin: 24px auto 36px; padding: 0 20px; }
    header { display:flex; align-items:center; gap:12px; margin-bottom:18px; }
    h1 { margin:0; font-size:22px; letter-spacing:0.2px; }
    .pill { padding: 4px 10px; border-radius: 10px; background: rgba(56,189,248,0.16); color: var(--text); border: 1px solid var(--border); font-size: 12px; }
    .meta { color: var(--muted); font-size: 12px; }
    .filter { margin-top:8px; display:flex; gap:8px; align-items:center; }
    .filter input { flex:1; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--border); background: var(--card); color: var(--text); }
    .cards { display:grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap:12px; margin-top:16px; }
    .card { background: var(--card); border:1px solid var(--border); border-radius: 14px; padding: 12px 14px; box-shadow: 0 10px 30px rgba(0,0,0,0.35); }
    .top { display:flex; justify-content:space-between; align-items:center; gap:8px; }
    .id { font-weight: 600; font-size: 14px; }
    .sev { padding:4px 8px; border-radius: 8px; font-size: 12px; text-transform: uppercase; letter-spacing:0.3px; border:1px solid var(--border); }
    .sev.error { color: var(--error); border-color: rgba(248,113,113,0.6); }
    .sev.warning { color: var(--warn); border-color: rgba(251,191,36,0.6); }
    .sev.info { color: var(--info); border-color: rgba(56,189,248,0.6); }
    .scope { color: var(--muted); font-size: 12px; margin-top: 2px; }
    .desc { margin-top: 8px; font-size: 13px; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <h1>The Best Common Practice requirement list</h1>
      <span class="pill">baseline + ${safeMode}</span>
    </header>
    <div class="meta">Source: ${safeDir} (baseline + ${safeMode})</div>
    <div class="filter">
      <input id="filter" type="text" placeholder="Enter keyword to search specified rules (id / scope / severity / message / description / when)..." />
      <span id="count" class="meta"></span>
    </div>
    <div id="cards" class="cards"></div>
  </div>
  <script>
    const rules = ${payload};
    const cardsEl = document.getElementById('cards');
    const filterEl = document.getElementById('filter');
    const countEl = document.getElementById('count');

    function render(list) {
      cardsEl.innerHTML = list.map(r => {
        const sev = (r.severity || '').toLowerCase();
        return \`
          <div class="card" data-text="\${(r.id||'') + ' ' + (r.scope||'') + ' ' + (r.severity||'') + ' ' + (r.message||'') + ' ' + (r.description||'') + ' ' + (r.when||'')}">
            <div class="top">
              <div>
                <div class="id">\${r.id || '(no id)'}</div>
                <div class="scope">scope: \${r.scope || '-'}</div>
              </div>
              <div class="sev \${sev}">\${r.severity || '-'}</div>
            </div>
            <div class="desc">\${r.message || ''}</div>
            <div class="desc" style="color:var(--muted); margin-top:6px;">\${r.description || ''}</div>
          </div>
        \`;
      }).join('');
      countEl.textContent = list.length + ' / ' + rules.length;
    }

    function applyFilter() {
      const q = (filterEl.value || '').toLowerCase();
      if (!q) { render(rules); return; }
      const filtered = rules.filter(r => {
        const blob = [(r.id||''), (r.scope||''), (r.severity||''), (r.message||''), (r.description||''), (r.when||'')].join(' ').toLowerCase();
        return blob.includes(q);
      });
      render(filtered);
    }

    filterEl.addEventListener('input', () => {
      applyFilter();
    });
    render(rules);
  </script>
</body>
</html>`;
}

async function showRuleListCommand(context: vscode.ExtensionContext, uri?: vscode.Uri) {
  try {
    ruleListLastUri = uri || vscode.window.activeTextEditor?.document.uri || null;
    const { rules, mode } = await loadRulesForWorkspace(ruleListLastUri || undefined);
    const cfg = vscode.workspace.getConfiguration('yangeditor');
    const ruleDir = String(cfg.get('ruleDir') || DEFAULT_RULESET_DIR_REL);

    if (!ruleListPanel) {
      ruleListPanel = vscode.window.createWebviewPanel(
        'yangRuleList',
        'The Best Common Practice requirement list',
        { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
        { enableScripts: true }
      );
      ruleListPanel.onDidDispose(() => { ruleListPanel = null; });
    } else {
      try { ruleListPanel.reveal(vscode.ViewColumn.Beside, true); } catch {}
    }

    ruleListPanel.webview.html = renderRuleListHtml(rules, mode, ruleDir);
  } catch (err: any) {
    vscode.window.showErrorMessage(`Failed to load rules: ${err?.message || err}`);
  }
}

async function refreshRuleListPanel(context: vscode.ExtensionContext) {
  if (!ruleListPanel) return;
  try {
    const targetUri = ruleListLastUri || vscode.window.activeTextEditor?.document.uri;
    const { rules, mode } = await loadRulesForWorkspace(targetUri);
    const cfg = vscode.workspace.getConfiguration('yangeditor');
    const ruleDir = String(cfg.get('ruleDir') || DEFAULT_RULESET_DIR_REL);
    ruleListPanel.webview.html = renderRuleListHtml(rules, mode, ruleDir);
  } catch (err: any) {
    vscode.window.showErrorMessage(`Failed to refresh rules: ${err?.message || err}`);
  }
}

function registerRuleListCodeLens(context: vscode.ExtensionContext) {
  const provider: vscode.CodeLensProvider = {
    provideCodeLenses(document) {
      if (document.languageId !== 'yang') return [];
      const range = new vscode.Range(0, 0, 0, 0);
      return [
        new vscode.CodeLens(range, {
          title: 'The Best Common Practice requirement list',
          command: 'yang.rules.showAll',
          arguments: [document.uri]
        })
      ];
    }
  };
  context.subscriptions.push(
    vscode.languages.registerCodeLensProvider({ language: 'yang' }, provider)
  );
}

type CommandCenterItem = { id: string; title: string; category: string };

function getCommandCenterItems(context: vscode.ExtensionContext): CommandCenterItem[] {
  const contributes = (context.extension?.packageJSON?.contributes?.commands || []) as Array<any>;
  const byId = new Map<string, CommandCenterItem>();
  for (const c of contributes) {
    if (!c || typeof c.command !== 'string' || typeof c.title !== 'string') continue;
    const id = c.command.trim();
    const title = c.title.trim();
    if (!id || !title) continue;
    const category =
      (typeof c.category === 'string' && c.category.trim()) ||
      (title.includes(':') ? title.split(':')[0].trim() : 'Other');
    byId.set(id, { id, title, category });
  }
  const items = Array.from(byId.values());
  items.sort((a, b) => (a.category.localeCompare(b.category) || a.title.localeCompare(b.title)));
  return items;
}

function renderCommandCenterHtml(items: CommandCenterItem[]): string {
  const payload = JSON.stringify(items);
  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
  <style>
    :root{
      --fg: var(--vscode-editor-foreground);
      --bg: var(--vscode-editor-background);
      --muted: var(--vscode-descriptionForeground);
      --border: var(--vscode-editorWidget-border);
      --accent: var(--vscode-button-background);
      --accent-fg: var(--vscode-button-foreground);
      --hover: var(--vscode-list-hoverBackground);
      --input-bg: var(--vscode-input-background);
      --input-fg: var(--vscode-input-foreground);
      --input-border: var(--vscode-input-border);
    }
    *{box-sizing:border-box}
    body{
      margin:0;
      background:var(--bg);
      color:var(--fg);
      font:13px/1.5 var(--vscode-font-family);
    }
    .wrap{padding:16px 18px 28px}
    .top{display:flex;gap:10px;align-items:center;justify-content:space-between;margin-bottom:12px}
    h1{font-size:16px;margin:0}
    .meta{color:var(--muted);font-size:12px}
    .search{
      width:100%;
      display:flex;
      gap:8px;
      align-items:center;
      margin:12px 0 18px;
    }
    input[type="text"]{
      flex:1;
      background:var(--input-bg);
      color:var(--input-fg);
      border:1px solid var(--input-border);
      border-radius:6px;
      padding:8px 10px;
      outline:none;
    }
    .section{margin-top:14px}
    .section h2{
      font-size:12px;
      text-transform:uppercase;
      letter-spacing:.08em;
      color:var(--muted);
      margin:8px 0;
    }
    .cmd{
      display:flex;
      align-items:center;
      justify-content:space-between;
      gap:12px;
      padding:10px 12px;
      border:1px solid var(--border);
      border-radius:8px;
      margin-bottom:8px;
    }
    .cmd:hover{background:var(--hover)}
    .title{font-size:13px}
    .id{color:var(--muted);font-size:11px}
    .btn{
      background:var(--accent);
      color:var(--accent-fg);
      border:none;
      padding:6px 10px;
      border-radius:6px;
      cursor:pointer;
      white-space:nowrap;
    }
    .btn:active{transform:translateY(1px)}
  </style>
</head>
<body>
  <div class="wrap">
    <div class="top">
      <h1>Command Center</h1>
      <div class="meta" id="count"></div>
    </div>
    <div class="search">
      <input id="search" type="text" placeholder="Search commands by name, id, or category..." />
    </div>
    <div id="list"></div>
  </div>
  <script>
    const vscode = acquireVsCodeApi();
    const items = ${payload};
    const listEl = document.getElementById('list');
    const searchEl = document.getElementById('search');
    const countEl = document.getElementById('count');

    function esc(s){
      const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
      return String(s || '').replace(/[&<>"']/g, c => map[c]);
    }

    function render(list){
      const byCat = new Map();
      for (const item of list) {
        if (!byCat.has(item.category)) byCat.set(item.category, []);
        byCat.get(item.category).push(item);
      }
      let html = '';
      for (const [cat, cmds] of byCat) {
        html += \`<div class="section"><h2>\${esc(cat)}</h2>\`;
        for (const c of cmds) {
          html += \`
            <div class="cmd" data-text="\${esc(c.title + ' ' + c.id + ' ' + c.category)}">
              <div>
                <div class="title">\${esc(c.title)}</div>
                <div class="id">\${esc(c.id)}</div>
              </div>
              <button class="btn" data-cmd="\${esc(c.id)}">Run</button>
            </div>\`;
        }
        html += '</div>';
      }
      listEl.innerHTML = html;
      countEl.textContent = list.length + ' command(s)';
    }

    function applyFilter(){
      const q = (searchEl.value || '').toLowerCase();
      if (!q) { render(items); return; }
      const filtered = items.filter(c => {
        const blob = (c.title + ' ' + c.id + ' ' + c.category).toLowerCase();
        return blob.includes(q);
      });
      render(filtered);
    }

    searchEl.addEventListener('input', applyFilter);
    listEl.addEventListener('click', (e) => {
      const t = e.target;
      if (t && t.dataset && t.dataset.cmd) {
        vscode.postMessage({ type: 'run', command: t.dataset.cmd });
      }
    });
    render(items);
  </script>
</body>
</html>`;
}

async function showCommandCenterCommand(context: vscode.ExtensionContext) {
  const items = getCommandCenterItems(context);
  if (!commandCenterPanel) {
    commandCenterPanel = vscode.window.createWebviewPanel(
      'yangCommandCenter',
      'YANG Command Center',
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: true }
    );
    commandCenterPanel.onDidDispose(() => { commandCenterPanel = null; });
    commandCenterPanel.webview.onDidReceiveMessage(async (msg) => {
      if (!msg || msg.type !== 'run' || typeof msg.command !== 'string') return;
      const allowed = new Set(getCommandCenterItems(context).map((c) => c.id));
      if (!allowed.has(msg.command)) return;
      try { await vscode.commands.executeCommand(msg.command); } catch {}
    });
  } else {
    try { commandCenterPanel.reveal(vscode.ViewColumn.Beside, true); } catch {}
  }
  commandCenterPanel.webview.html = renderCommandCenterHtml(items);
}

async function explainUpdateRiskCommand(context: vscode.ExtensionContext) {
  const apiKey = await ensureAiApiKey(context);
  if (!apiKey) return;
  const model = await ensureAiModel(context, apiKey);
  if (!model) return;

  const ed = vscode.window.activeTextEditor;
  if (!ed || ed.document.languageId !== 'yang') {
    vscode.window.showWarningMessage('Open a YANG file to summarize changes.');
    return;
  }

  const ruleSet = vscode.workspace.getConfiguration('yangeditor').get<string>('ruleSet');
  if (ruleSet !== 'update') {
    vscode.window.showWarningMessage('AI change summary is available only in baseline + update mode.');
    return;
  }

  const uri = ed.document.uri.toString();
  const original = getOriginalText(context, uri);
  if (!original) {
    vscode.window.showErrorMessage('Original text not found. Click "Set as baseline" first to capture it for AI diff.');
    return;
  }

  const current = ed.document.getText();
  if (current === original) {
    vscode.window.showInformationMessage('No changes detected since the captured original text.');
    return;
  }

  const diff = buildUnifiedDiff(original, current);
  if (!diff.trim()) {
    vscode.window.showInformationMessage('No line-level differences detected for AI summary.');
    return;
  }

  const fileLabel = path.basename(ed.document.uri.fsPath || ed.document.fileName || 'current file');

  await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'AI change summary' },
    async progress => {
      progress.report({ message: `Contacting AI model (${model})...` });
      try {
        const summary = await callAiSummary(apiKey, model, diff, fileLabel);
        AI_CHANNEL.clear();
        AI_CHANNEL.appendLine(`# AI change summary for ${fileLabel}`);
        AI_CHANNEL.appendLine('');
        AI_CHANNEL.appendLine(summary);
        AI_CHANNEL.show(true);
        aiSummaryContent = {
          html: buildAiSummaryHtml(summary, fileLabel, model),
          title: `AI Summary - ${fileLabel}`
        };
        showAiSummaryPanel(context);
        vscode.window.showInformationMessage('AI change summary ready.');
      } catch (err: any) {
        const msg = err?.message || String(err);
        AI_CHANNEL.appendLine(`[error] ${msg}`);
        AI_CHANNEL.show(true);
        vscode.window.showErrorMessage(`AI summary failed: ${msg}`);
      }
    }
  );
}

/* -------------------------------------------------
 * activate / deactivate
 * ------------------------------------------------- */
export async function activate(context: vscode.ExtensionContext) {
  extCtx = context;
  lintingEnabled = context.workspaceState.get<boolean>(LINT_WS_KEY, true);

  // Re-apply visibility preference on startup (per-workspace)
  if (!isRulesetsVisible(context)) {
    try { await applyRulesetsVisibility(context, false); } catch {}
  }

  // === Rulesets provisioning (bundled defaults -> writable workspace folder) ===
  // Priority:
  // 1) If user configured yangeditor.ruleDir, we respect it and do not auto-provision into that directory.
  // 2) Otherwise we ensure defaults exist in .vscode/yang-lint/rulesets.
  registerHelpersViewProvider(context);

  if (isRulesetsVisible(context)) {
    const folders = vscode.workspace.workspaceFolders ?? [];
    for (const f of folders) {
      try {
        await ensureDefaultRulesetsProvisioned(context, f.uri.fsPath);
      } catch (err) {
        // Don't block extension activation if provisioning fails (e.g. read-only workspace).
        console.warn('[yang-lint] rulesets provisioning failed:', err);
      }
    }
  }
  try { await ensureHelpersForAllRuleDirs(context); } catch {}
  refreshHelperEditWatchers(context);
  refreshReadonlyHelperWatchers(context);

  
  // YANG LSP
  try {
    const serverModule = context.asAbsolutePath(path.join('out', 'server', 'index.js'));
    const serverOptions: ServerOptions = {
      run:   { module: serverModule, transport: TransportKind.ipc },
      debug: { module: serverModule, transport: TransportKind.ipc, options: { execArgv: ['--nolazy', '--inspect=6009'] } }
    };
    const clientOptions: LanguageClientOptions = {
      documentSelector: [{ scheme: 'file', language: 'yang' }],
      synchronize: {
        configurationSection: 'yangeditor'
      }
    };
    client = new LanguageClient('yangLint', 'YANG Lint Server', serverOptions, clientOptions);
    client.start();

    // === Rule Set status bar & baseline ===
    activateRuleSetStatusBar(context, {
      onRulesChanged: () => {
        try { client?.sendNotification('workspace/didChangeConfiguration', { settings: {} }); } catch {}
      },
      onSetBaseline: async () => {
        const ed = vscode.window.activeTextEditor;
        if (!ed || ed.document.languageId !== 'yang') {
          vscode.window.showWarningMessage('Open a YANG file to set baseline.');
          return false;
        }
        const uri = ed.document.uri.toString();
        const txt = ed.document.getText();
        try {
          await client?.sendNotification('yang/baselineSet', { uri, text: txt });
          try { await setOriginalText(context, uri, txt); } catch {}
          return true;
        } catch {
          return false;
        }
      }

    });

  } catch {
    vscode.window.showWarningMessage('Failed to start YANG LSP. Please check the build artifacts and paths.');
  }

  // OAS & preview commands
  context.subscriptions.push(
    vscode.commands.registerCommand('yang.toggleLinting', async () => {
      const next = !lintingEnabled;
      await applyLintingEnabled(context, next, true);
    }),
    vscode.commands.registerCommand('yang.toggleRuleSet', async () => {
      const cfg  = vscode.workspace.getConfiguration('yangeditor');
      const curr = cfg.get<string>('ruleSet');
      const pick = await vscode.window.showQuickPick(['create', 'update'], { placeHolder: `Current: ${curr}` });
      if (pick && pick !== curr) {
        await cfg.update('ruleSet', pick, vscode.ConfigurationTarget.Workspace);
        vscode.commands.executeCommand('yang.refreshRuleModeStatus'); // Refresh status bar after switch
        vscode.window.showInformationMessage(`Rule set switched to '${pick}'.`);
      }
    }),
    vscode.commands.registerCommand('yang.openRulesetsFolder', async () => {
      const docUri = vscode.window.activeTextEditor?.document?.uri;
      const root = getWorkspaceRootForUri(docUri) || getFirstWorkspaceRootFsPath();
      if (!root) {
        vscode.window.showErrorMessage('No workspace is open.');
        return;
      }

      if (!isRulesetsVisible(context)) {
        const pick = await vscode.window.showWarningMessage(
          'YANG Lint rulesets are currently hidden for this workspace. Show them now?',
          { modal: true },
          'Show'
        );
        if (pick !== 'Show') return;
        await applyRulesetsVisibility(context, true);
      }

      const effective = resolveEffectiveRuleDirForWorkspaceRoot(root);
      // If using defaults and directory is missing, try to provision.
      if (!effective.usingCustomDir) {
        try { await ensureDefaultRulesetsProvisioned(context, root); } catch {}
      } else {
        try { await vscode.workspace.fs.createDirectory(vscode.Uri.file(effective.effectiveFsPath)); } catch {}
      }

      const dirUri = vscode.Uri.file(effective.effectiveFsPath);
      try {
        await vscode.workspace.fs.stat(dirUri);
        await vscode.commands.executeCommand('revealFileInOS', dirUri);
      } catch {
        vscode.window.showErrorMessage(`Rulesets folder not found: ${effective.effectiveFsPath}`);
      }
    }),
    vscode.commands.registerCommand('yang.rulesets.toggleVisibility', async () => {
      const visible = isRulesetsVisible(context);
      if (visible) {
        const dirs = listAllHiddenDirs();
        const openTabs = collectOpenTabsUnderDirs(dirs);
        if (openTabs.length > 0) {
          const pick = await vscode.window.showWarningMessage(
            `Hiding YANG Lint rulesets requires closing ${openTabs.length} open file(s). Continue?`,
            { modal: true },
            'Close and hide'
          );
          if (pick !== 'Close and hide') return;
          const closed = await vscode.window.tabGroups.close(openTabs, true);
          if (!closed) {
            vscode.window.showWarningMessage('Some ruleset files are still open. Hide canceled.');
            return;
          }
        }
        await applyRulesetsVisibility(context, false);
        vscode.window.showInformationMessage('YANG Lint rulesets are now hidden for this workspace.');
        return;
      }
      await applyRulesetsVisibility(context, true);
      if (!visible) {
        // turning visible on
        const folders = vscode.workspace.workspaceFolders ?? [];
        for (const f of folders) {
          try { await ensureDefaultRulesetsProvisioned(context, f.uri.fsPath); } catch {}
        }
        try { await ensureHelpersForAllRuleDirs(context); } catch {}
        refreshHelperEditWatchers(context);
        refreshReadonlyHelperWatchers(context);
        try { await promptDefaultRulesetsUpdateIfNeeded(context); } catch {}
        vscode.window.showInformationMessage('YANG Lint rulesets are now visible.');
      }
    }),
    vscode.commands.registerCommand('yang.resetRulesetsToDefault', async () => {
      const docUri = vscode.window.activeTextEditor?.document?.uri;
      const root = getWorkspaceRootForUri(docUri) || getFirstWorkspaceRootFsPath();
      if (!root) {
        vscode.window.showErrorMessage('No workspace is open.');
        return;
      }

      const effective = resolveEffectiveRuleDirForWorkspaceRoot(root);
      const confirm = await vscode.window.showWarningMessage(
        `Reset rulesets in:\n${effective.effectiveFsPath}\n\nThis will overwrite your current rulesets (a backup folder will be created).`,
        { modal: true },
        'Reset'
      );
      if (confirm !== 'Reset') return;

      try {
        await resetRulesetsToBundledDefaults(context, effective.effectiveFsPath);
        vscode.window.showInformationMessage('Rulesets reset to bundled defaults.');
        try { client?.sendNotification('workspace/didChangeConfiguration', { settings: {} }); } catch {}
      } catch (err: any) {
        vscode.window.showErrorMessage(`Failed to reset rulesets: ${err?.message ?? String(err)}`);
      }
    }),
    vscode.commands.registerCommand('yang.rulesets.backupCurrent', async () => {
      const docUri = vscode.window.activeTextEditor?.document?.uri;
      const root = getWorkspaceRootForUri(docUri) || getFirstWorkspaceRootFsPath();
      if (!root) {
        vscode.window.showErrorMessage('No workspace is open.');
        return;
      }

      const effective = resolveEffectiveRuleDirForWorkspaceRoot(root);
      try {
        const backupPath = await backupRulesetsToTimestampDir(effective.effectiveFsPath);
        vscode.window.showInformationMessage(`Rulesets backed up to: ${backupPath}`);
      } catch (err: any) {
        vscode.window.showErrorMessage(`Failed to back up rulesets: ${err?.message ?? String(err)}`);
      }
    }),
    vscode.commands.registerCommand('yang.openHelpersFile', async () => openHelpersFileCommand(context)),
    vscode.commands.registerCommand('yang.openBuiltinHelpers', async () => openBuiltinHelpersCommand(context)),
    vscode.commands.registerCommand('yang.viewEffectiveHelpers', async () => openEffectiveHelpersReadOnlyCommand(context)),
    vscode.commands.registerCommand('yang.viewBuiltinHelpers', async () => openBuiltinHelpersReadOnlyCommand(context)),
    vscode.commands.registerCommand('yang.commandCenter', async () => showCommandCenterCommand(context)),
    vscode.commands.registerCommand('oas.generator', () => runOasGeneratorCommand(context)),
    vscode.commands.registerCommand('oas.rebuildGeneratorImage', () => rebuildGeneratorImageCommand(context)),
    vscode.commands.registerCommand('oas.stopContainer', () => stopContainerCommand(context)),
    vscode.commands.registerCommand('oas.openOutputFolder', () => openOutputFolderCommand(context)),
    vscode.commands.registerCommand('oas.switchAnnotation', () => switchAnnotationCommand(context)),
    vscode.commands.registerCommand('oas.openWatcherLog', () => openWatcherLogCommand(context)),
    vscode.commands.registerCommand('yang.ai.enterApiKey', () => enterAiApiKeyCommand(context)),
    vscode.commands.registerCommand('yang.ai.chooseModel', () => chooseAiModelCommand(context)),
    vscode.commands.registerCommand('yang.ai.explainUpdateRisk', () => explainUpdateRiskCommand(context)),
    vscode.commands.registerCommand('yang.ai.showSummary', () => showAiSummaryCommand(context)),
    vscode.commands.registerCommand('yang.diff.generateReport', () => generateYangDiffReportCommand(context)),
    vscode.commands.registerCommand('yang.rules.showAll', (uri?: vscode.Uri) => showRuleListCommand(context, uri))
  );

  // Import Models submodule (register Open_YANG_import_UI)
  activateImportModels(context);

  // status bar init + polling
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusLogItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
  lintStatusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 48);
  context.subscriptions.push(statusItem, statusLogItem, lintStatusItem);
  updateStatusBar(context).catch(() => {});
  startStatusPolling(context);
  renderLintStatusBar();

  // send initial linting state to server
  applyLintingEnabled(context, lintingEnabled, false).catch(() => {});

  // Rule mode status bar (Baseline+Create / Baseline+Update)
  registerRuleListCodeLens(context);

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('yangeditor.ruleSet') || e.affectsConfiguration('yangeditor.ruleDir')) {
        refreshRuleListPanel(context);
      }
      if (e.affectsConfiguration('yangeditor.ruleDir')) {
        promptDefaultRulesetsUpdateIfNeeded(context).catch(() => {});
      }
      if (e.affectsConfiguration('yangeditor.ruleDir') || e.affectsConfiguration('yangeditor.customHelpersEnabled')) {
        ensureHelpersForAllRuleDirs(context).catch(() => {});
        refreshHelperEditWatchers(context);
        refreshReadonlyHelperWatchers(context);
      }
    })
  );

  // When default rulesets are effective, check for bundled version updates and prompt if needed.
  initDiffToolOnActivate(context).catch(() => {});
  await promptDefaultRulesetsUpdateIfNeeded(context);
}

export async function deactivate() {
  try { await client?.stop(); } catch {}
  if (statusTimer) clearInterval(statusTimer);
  try { statusItem?.dispose(); statusLogItem?.dispose(); } catch {}
  if (previewWatcher) try { previewWatcher.dispose(); } catch {}
  if (previewPanel) try { previewPanel.dispose(); } catch {}
  // Do not auto-clean containers (keep existing strategy)
}
