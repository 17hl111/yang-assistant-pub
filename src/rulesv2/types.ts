// src/rulesv2/types.ts

export type Severity = 'info' | 'warning' | 'error';

export type Scope =
  | 'module-header'
  | 'import'
  | 'typedef'
  | 'list'
  | 'container'
  | 'augment'
  | 'deviation'
  | 'status'
  | 'constraint-node'
  | 'choice'
  | 'anyxml'
  | 'extension'
  | 'feature'
  | 'notification'
  | 'rpc'
  | 'leaf'
  | 'leaf-list'
  | 'namespace'
  | 'prefix';        // New: used for module prefix line

export interface RuleYaml {
  id: string;
  severity: Severity;
  scope: Scope;
  description: string;
  message: string;
  when: string;
}

export interface RuleDoc {
  rules: RuleYaml[];
}
