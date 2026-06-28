// src/rulesv2/loader.ts
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import * as os from 'os';
import { fileURLToPath } from 'url';
import Ajv from 'ajv';
import { RuleDoc, RuleYaml } from './types';

function isRuleDoc(x: unknown): x is RuleDoc {
  return !!x && typeof x === 'object' && Array.isArray((x as any).rules);
}

function readJson(p: string) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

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

function normalizeRuleDirToFsPath(workspaceRoot: string, ruleDir: string): string {
  let s = ruleDir.trim();
  if (s.startsWith('file://')) {
    try { s = fileURLToPath(s); } catch { /* ignore */ }
  }
  s = expandHomeDir(s);
  return path.isAbsolute(s) ? s : path.join(workspaceRoot, s);
}

const FALLBACK_SCHEMA = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  title: 'YANG Lint Rules v2',
  type: 'object',
  properties: {
    rules: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'severity', 'scope', 'description', 'message', 'when'],
        properties: {
          id: { type: 'string', minLength: 1 },
          severity: { type: 'string', enum: ['info', 'warning', 'error'] },
          scope: {
            type: 'string',
            enum: [
              'module-header',
              'import',
              'typedef',
              'list',
              'container',
              'augment',
              'deviation',
              'status',
              'constraint-node',
              'choice',
              'anyxml',
              'extension',
              'feature',
              'notification',
              'rpc',
              'leaf',
              'leaf-list',
              'namespace',
              'prefix'
            ]
          },
          description: { type: 'string', minLength: 1 },
          message: { type: 'string', minLength: 1 },
          when: { type: 'string', minLength: 1 }
        },
        additionalProperties: false
      }
    }
  },
  required: ['rules'],
  additionalProperties: false
};

export type LoadResult = { rules: RuleYaml[]; schemaPath: string | null };

export function loadRulesFromWorkspace(
  workspaceRoot: string,
  ruleDir: string,
  mode: 'create' | 'update'
): LoadResult {
  const dir = normalizeRuleDirToFsPath(workspaceRoot, ruleDir);
  const schemaPath = path.join(dir, 'schema.json');
  const baselineYaml = path.join(dir, 'baseline.yaml');
  const baselineYml = path.join(dir, 'baseline.yml');
  const modeYaml = path.join(dir, `${mode}.yaml`);
  const modeYml = path.join(dir, `${mode}.yml`);

  let schema: any = FALLBACK_SCHEMA;
  if (fs.existsSync(schemaPath)) {
    try { schema = readJson(schemaPath); } catch { schema = FALLBACK_SCHEMA; }
  }

  const ajv = new Ajv({ allErrors: true, allowUnionTypes: true });
  const validate = ajv.compile(schema);

  const loadOne = (p: string): RuleYaml[] => {
    if (!fs.existsSync(p)) return [];
    const raw = fs.readFileSync(p, 'utf8');
    const docUnknown = yaml.load(raw);
    const doc: RuleDoc = isRuleDoc(docUnknown) ? docUnknown : { rules: [] };
    if (!validate(doc)) {
      const msg =
        'Rule schema error in ' +
        path.basename(p) +
        ': ' +
        (validate.errors ?? []).map(e => e.message).join('; ');
      throw new Error(msg);
    }
    return doc.rules ?? [];
  };

  const merged: RuleYaml[] = [
    ...loadOne(baselineYaml),
    ...loadOne(baselineYml),
    ...loadOne(modeYaml),
    ...loadOne(modeYml)
  ];

  return { rules: merged, schemaPath: fs.existsSync(schemaPath) ? schemaPath : null };
}
