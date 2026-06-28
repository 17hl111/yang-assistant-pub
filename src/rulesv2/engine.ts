// src/rulesv2/engine.ts
import { TextDocument } from 'vscode-languageserver-textdocument';
import {
  Diagnostic,
  DiagnosticSeverity,
  Range,
  Position,
} from 'vscode-languageserver-types';

import { RuleYaml, Scope } from './types';
import { FileCtx, stripComments } from './helpers';

type NodeCtx = {
  kind: Scope;
  name?: string;
  line: number;
  range: Range;
  text: string;
};

/* ----------------- Utility: line number -> Range ----------------- */

function toRange(lines: string[], line: number): Range {
  const text = line >= 0 && line < lines.length ? lines[line] : '';
  const start: Position = { line, character: 0 };
  const end: Position = { line, character: text.length };
  return { start, end };
}

/* ----------------- Scan text and find nodes by scope ----------------- */

/**
 * Scan the stripped code lines and return nodes for the given Scope.
 * This is text-level detection; diagnostics only need to land roughly correctly.
 */
function scan(lines: string[], scope: Scope): NodeCtx[] {
  const nodes: NodeCtx[] = [];

  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i];

    let m: RegExpMatchArray | null;

    switch (scope) {
      case 'module-header':
        m = lineText.match(/^\s*(module|submodule)\s+([A-Za-z0-9_\-]+)\b/);
        if (m) {
          nodes.push({
            kind: scope,
            name: m[2],
            line: i,
            range: toRange(lines, i),
            text: lineText,
          });
        }
        break;

      case 'import':
        m = lineText.match(/^\s*import\s+([A-Za-z0-9_\-]+)\b/);
        if (m) {
          nodes.push({
            kind: scope,
            name: m[1],
            line: i,
            range: toRange(lines, i),
            text: lineText,
          });
        }
        break;

      case 'typedef':
        m = lineText.match(/^\s*typedef\s+([A-Za-z0-9_\-]+)\b/);
        if (m) {
          nodes.push({
            kind: scope,
            name: m[1],
            line: i,
            range: toRange(lines, i),
            text: lineText,
          });
        }
        break;

      case 'container':
        m = lineText.match(/^\s*container\s+([A-Za-z0-9_\-]+)\b/);
        if (m) {
          nodes.push({
            kind: scope,
            name: m[1],
            line: i,
            range: toRange(lines, i),
            text: lineText,
          });
        }
        break;

      case 'list':
        m = lineText.match(/^\s*list\s+([A-Za-z0-9_\-]+)\b/);
        if (m) {
          nodes.push({
            kind: scope,
            name: m[1],
            line: i,
            range: toRange(lines, i),
            text: lineText,
          });
        }
        break;

      case 'leaf':
        m = lineText.match(/^\s*leaf\s+([A-Za-z0-9_\-]+)\b/);
        if (m) {
          nodes.push({
            kind: scope,
            name: m[1],
            line: i,
            range: toRange(lines, i),
            text: lineText,
          });
        }
        break;

      case 'leaf-list':
        m = lineText.match(/^\s*leaf-list\s+([A-Za-z0-9_\-]+)\b/);
        if (m) {
          nodes.push({
            kind: scope,
            name: m[1],
            line: i,
            range: toRange(lines, i),
            text: lineText,
          });
        }
        break;

      case 'augment':
        m = lineText.match(/^\s*augment\s+["']?(.+?)["']?\s*{/);
        if (m) {
          nodes.push({
            kind: scope,
            name: m[1],
            line: i,
            range: toRange(lines, i),
            text: lineText,
          });
        }
        break;

      case 'deviation':
        m = lineText.match(/^\s*deviation\s+["']?(.+?)["']?\s*{/);
        if (m) {
          nodes.push({
            kind: scope,
            name: m[1],
            line: i,
            range: toRange(lines, i),
            text: lineText,
          });
        }
        break;

      case 'rpc':
        m = lineText.match(/^\s*rpc\s+([A-Za-z0-9_\-]+)\b/);
        if (m) {
          nodes.push({
            kind: scope,
            name: m[1],
            line: i,
            range: toRange(lines, i),
            text: lineText,
          });
        }
        break;

      case 'notification':
        m = lineText.match(/^\s*notification\s+([A-Za-z0-9_\-]+)\b/);
        if (m) {
          nodes.push({
            kind: scope,
            name: m[1],
            line: i,
            range: toRange(lines, i),
            text: lineText,
          });
        }
        break;

      case 'namespace':
        m = lineText.match(/^\s*namespace\s+(.+?);/);
        if (m) {
          nodes.push({
            kind: scope,
            name: m[1].trim(),
            line: i,
            range: toRange(lines, i),
            text: lineText,
          });
        }
        break;

      case 'prefix':
        m = lineText.match(/^\s*prefix\s+(.+?);/);
        if (m) {
          nodes.push({
            kind: scope,
            name: m[1].trim(),
            line: i,
            range: toRange(lines, i),
            text: lineText,
          });
        }
        break;

      case 'status':
        m = lineText.match(/\bstatus\s+(current|deprecated|obsolete)\s*;/);
        if (m) {
          nodes.push({
            kind: scope,
            name: m[1],
            line: i,
            range: toRange(lines, i),
            text: lineText,
          });
        }
        break;

      case 'constraint-node':
        // Nodes like must/when; not used by rules yet, reserved
        m = lineText.match(/\b(must|when)\b/);
        if (m) {
          nodes.push({
            kind: scope,
            name: m[1],
            line: i,
            range: toRange(lines, i),
            text: lineText,
          });
        }
        break;

      case 'choice':
        m = lineText.match(/^\s*choice\s+([A-Za-z0-9_\-]+)\b/);
        if (m) {
          nodes.push({
            kind: scope,
            name: m[1],
            line: i,
            range: toRange(lines, i),
            text: lineText,
          });
        }
        break;

      case 'anyxml':
      case 'extension':
      case 'feature':
        // No rules use these scopes yet; placeholder handling
        m = lineText.match(
          new RegExp(`^\\s*${scope}\\s+([A-Za-z0-9_\\-]+)\\b`)
        );
        if (m) {
          nodes.push({
            kind: scope,
            name: m[1],
            line: i,
            range: toRange(lines, i),
            text: lineText,
          });
        }
        break;

      default:
        // Unrecognized scope; skip
        break;
    }
  }

  return nodes;
}

/* ----------------- Main rule execution entry ----------------- */

function mapSeverity(sev: RuleYaml['severity']): DiagnosticSeverity {
  switch (sev) {
    case 'error':
      return DiagnosticSeverity.Error;
    case 'warning':
      return DiagnosticSeverity.Warning;
    case 'info':
      return DiagnosticSeverity.Information;
    default:
      return DiagnosticSeverity.Warning;
  }
}

/**
 * evaluateDocument:
 *  - For error/warning rules: check each node + when and emit diagnostics.
 *  - For info rules: ignore when and node and generate Information messages at the top.
 *
 * @param document Current TextDocument (from the client)
 * @param rules    All merged rules for the current mode (baseline + create / baseline + update)
 * @param baselineText Optional baseline file text (present in update mode)
 * @param jexl     Jexl instance with helper functions registered
 */
export function evaluateDocument(
  document: TextDocument,
  rules: RuleYaml[],
  baselineText: string | undefined,
  jexl: any
): Diagnostic[] {
  const rawText = document.getText();
  const stripped = stripComments(rawText);
  const lines = stripped.split(/\r?\n/);

  const fileCtx: FileCtx = {
    uri: document.uri,
    text: stripped,
    lines,
  };

  let baselineCtx: FileCtx | null = null;
  if (baselineText) {
    const bStripped = stripComments(baselineText);
    baselineCtx = {
      uri: document.uri + '#baseline',
      text: bStripped,
      lines: bStripped.split(/\r?\n/),
    };
  }

  const diagnostics: Diagnostic[] = [];

  // Info rules are shown only in the rules list Webview; no diagnostics generated
  const nonInfoRules = rules.filter((r) => r.severity !== 'info');

  // Group rules by scope
  const rulesByScope = new Map<Scope, RuleYaml[]>();
  for (const rule of nonInfoRules) {
    const s = rule.scope as Scope;
    const arr = rulesByScope.get(s) || [];
    arr.push(rule);
    rulesByScope.set(s, arr);
  }

  // For each scope, scan nodes and evaluate Jexl when expressions
  for (const [scope, scopeRules] of rulesByScope.entries()) {
    if (!scopeRules.length) continue;

    const nodes = scan(lines, scope);
    if (!nodes.length) continue;

    for (const node of nodes) {
      for (const rule of scopeRules) {
        const expr = (rule as any).when || 'false';

        let ok = false;
        try {
          // Prefer sync API (Jexl 2+ usually provides evalSync)
          const j: any = jexl as any;
          if (typeof j?.evalSync === 'function') {
            ok = !!j.evalSync(expr, {
              node,
              file: fileCtx,
              baseline: baselineCtx,
            });
          } else {
            // Fallback: if eval returns a Promise, do not await; skip the rule to avoid treating all rules as true
            const r = j?.eval(expr, {
              node,
              file: fileCtx,
              baseline: baselineCtx,
            });
            if (typeof (r as any)?.then !== 'function') {
              ok = !!r;
            } else {
              ok = false;
            }
          }
        } catch {
          // If expression errors, treat the rule as not matched to avoid affecting others
          ok = false;
        }

        if (!ok) continue;

        diagnostics.push({
          severity: mapSeverity(rule.severity),
          range: node.range,
          message: rule.message,
          source: `yang-lint (${rule.id})`,
        });
      }
    }
  }

  return diagnostics;
}
