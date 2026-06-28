import * as fs from 'fs';
import * as path from 'path';
import Jexl from 'jexl';

export type HelperMap = Record<string, (...args: any[]) => any>;

function filterHelperExports(mod: any): HelperMap {
  const out: HelperMap = {};
  if (!mod || typeof mod !== 'object') return out;
  const entries = Object.entries(mod);
  for (const [name, val] of entries) {
    if (typeof val === 'function') out[name] = val as any;
  }
  return out;
}

function loadHelpersFromDir(dirFsPath: string): { helpers: HelperMap; errors: string[] } {
  const helpers: HelperMap = {};
  const errors: string[] = [];
  if (!fs.existsSync(dirFsPath)) return { helpers, errors };

  let entries: string[] = [];
  try {
    entries = fs.readdirSync(dirFsPath);
  } catch {
    return { helpers, errors };
  }

  for (const name of entries) {
    if (!name.endsWith('.js')) continue;
    const full = path.join(dirFsPath, name);
    try {
      try { delete require.cache[require.resolve(full)]; } catch { /* ignore */ }
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      let mod = require(full);
      if (mod && typeof mod === 'object' && mod.default && typeof mod.default === 'object') {
        mod = mod.default;
      }
      Object.assign(helpers, filterHelperExports(mod));
    } catch (err: any) {
      errors.push(`${name}: ${err?.message || String(err)}`);
    }
  }

  return { helpers, errors };
}

export function loadUserHelpersFromWorkspace(
  workspaceRoot: string,
  _ruleDir: string,
  enabled: boolean
): { helpers: HelperMap; path: string | null; error?: string } {
  if (!enabled) return { helpers: {}, path: null };

  const helpersRoot = path.join(workspaceRoot, '.vscode', 'helper_function');
  const editDir = path.join(helpersRoot, 'helper_edit.d');
  if (!fs.existsSync(editDir)) return { helpers: {}, path: editDir };

  const loaded = loadHelpersFromDir(editDir);
  const err = loaded.errors.length ? loaded.errors.join('; ') : undefined;
  return { helpers: loaded.helpers, path: editDir, error: err };
}

export function mergeHelpers(core: HelperMap, user: HelperMap): HelperMap {
  return { ...core, ...user };
}

export function createJexlInstance(helpers: HelperMap): any {
  const JexlCtor = (Jexl as any).Jexl;
  const j: any = JexlCtor ? new JexlCtor() : (Jexl as any);
  for (const [name, fn] of Object.entries(helpers)) {
    try {
      j.addFunction(name, fn as any);
    } catch {
      // ignore duplicate or invalid registration
    }
  }
  return j;
}
