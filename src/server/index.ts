// src/server/index.ts
import {
  createConnection, ProposedFeatures, TextDocuments,
  InitializeParams, TextDocumentSyncKind
} from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { fileURLToPath } from 'url';
import * as path from 'path';
import * as os from 'os';
import { loadRulesFromWorkspace } from '../rulesv2/loader';
import { evaluateDocument } from '../rulesv2/engine';
import { coreHelpers } from '../rulesv2/helpers';
import {
  createJexlInstance,
  loadUserHelpersFromWorkspace,
  mergeHelpers
} from '../rulesv2/helpers.runtime';

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);

type Mode = 'create' | 'update';
let workspaceRoot = '';
let mode: Mode = 'create';
let ruleDir = '.vscode/yang-lint/rulesets';
let validationEnabled = true;
let customHelpersEnabled = false;

// Baseline snapshot per document (set/update manually; not cleared on close)
const baselineMap: Map<string, string> = new Map();

function log(msg: string) {
  connection.console.log(`[yang-lint] ${msg}`);
}

connection.onInitialize((params: InitializeParams) => {
  try {
    const rootUri = params.workspaceFolders?.[0]?.uri || params.rootUri || '';
    workspaceRoot = rootUri ? fileURLToPath(rootUri) : process.cwd();
  } catch {
    workspaceRoot = process.cwd();
  }
  log(`workspaceRoot = ${workspaceRoot}`);
  return {
    capabilities: { textDocumentSync: TextDocumentSyncKind.Incremental }
  };
});

connection.onInitialized(async () => {
  await refreshConfig();
  for (const doc of documents.all()) validate(doc);
});

function expandHomeDir(p: string): string {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(os.homedir(), p.slice(2));
  }
  if (p.startsWith('$HOME/')) {
    return path.join(os.homedir(), p.slice('$HOME/'.length));
  }
  return p;
}

function normalizeRuleDir(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  let s = v.trim();
  if (!s) return null;

  if (s.startsWith('file://')) {
    try { s = fileURLToPath(s); } catch { /* ignore */ }
  }

  return expandHomeDir(s);
}

async function refreshConfig() {
  try {
    const cfg: any = await connection.workspace.getConfiguration({ section: 'yangeditor' });
    mode = (cfg?.ruleSet === 'update') ? 'update' : 'create';

    // IMPORTANT: normalize "~", "$HOME", and "file://"
    ruleDir = normalizeRuleDir(cfg?.ruleDir) || '.vscode/yang-lint/rulesets';

    validationEnabled = cfg?.validateEnabled !== false;
    customHelpersEnabled = cfg?.customHelpersEnabled === true;
  } catch {
    mode = 'create';
    ruleDir = '.vscode/yang-lint/rulesets';
    validationEnabled = true;
    customHelpersEnabled = false;
  }
}

connection.onDidChangeConfiguration(async () => {
  await refreshConfig();
  for (const doc of documents.all()) validate(doc);
});

connection.onNotification('yang/lintingEnabled', (params: { enabled: boolean }) => {
  validationEnabled = !!params?.enabled;
  if (!validationEnabled) {
    for (const d of documents.all()) {
      connection.sendDiagnostics({ uri: d.uri, diagnostics: [] });
    }
  } else {
    for (const d of documents.all()) validate(d);
  }
});

// Manually set/update baseline: notification from client
connection.onNotification('yang/baselineSet', (params: { uri: string; text: string }) => {
  try {
    if (params?.uri && typeof params.text === 'string') {
      baselineMap.set(params.uri, params.text);
      log(`Baseline set for ${params.uri} (len=${params.text.length})`);
      const doc = documents.get(params.uri);
      if (doc) validate(doc);
    }
  } catch (e: any) {
    log(`baselineSet error: ${e?.message || String(e)}`);
  }
});

documents.onDidOpen(e => validate(e.document));
documents.onDidChangeContent(e => validate(e.document));
documents.onDidClose(e => {
  connection.sendDiagnostics({ uri: e.document.uri, diagnostics: [] });
});

function loadRulesSafe() {
  try {
    // loader.ts does path.join(workspaceRoot, ruleDir)
    // If ruleDir is absolute, path.join returns the absolute path
    return loadRulesFromWorkspace(workspaceRoot, ruleDir, mode).rules;
  } catch (err: any) {
    log(`Rule load error: ${err?.message || err}`);
    return [];
  }
}

function buildJexlSafe() {
  const user = loadUserHelpersFromWorkspace(workspaceRoot, ruleDir, customHelpersEnabled);
  if (user.error) {
    log(`Helper load error (${user.path ?? 'helper_edit.d'}): ${user.error}`);
  }
  const merged = mergeHelpers(coreHelpers, user.helpers);
  return createJexlInstance(merged);
}

async function validate(doc: TextDocument) {
  if (!validationEnabled) {
    connection.sendDiagnostics({ uri: doc.uri, diagnostics: [] });
    return;
  }
  const merged = loadRulesSafe();
  const baselineText = baselineMap.get(doc.uri);
  const jexl = buildJexlSafe();
  const diags = await evaluateDocument(doc, merged, baselineText, jexl);
  connection.sendDiagnostics({ uri: doc.uri, diagnostics: diags });
}

documents.listen(connection);
connection.listen();
