/**
 * Deploy and storage extractors (GY-4974): each ecosystem is one file in src/architecture/extractors/. An extractor reads the
 * deploy files it claims into units (what runs, from which command or Dockerfile), and each source
 * module into table definitions and table accesses. The partition into components never changes.
 */
export interface Evidence { path: string; line: number; text: string }

export interface Unit {
  /** The unit's own name in its file: compose service, railway-NAME.json, unit file. */
  name: string;
  /** The ecosystem that found it: compose, railway, dockerfile, systemd, package-bin, … */
  rule: string;
  /** The command it starts, run from `cwd`, a repository path. */
  command?: string | null;
  cwd?: string;
  /** Repository paths it starts directly (a package.json bin), instead of a command. */
  entries?: string[];
  /** The Dockerfile it builds; its stage supplies the command, working directory and ports it lacks. */
  dockerfile?: { path: string; target: string | null; context: string };
  /** What a Dockerfile stage offers to units that build it (final: the stage `docker build` builds). */
  provides?: { dockerfile: string; stage: string | null; final: boolean };
  /** A healthcheck or a published port: it serves; without one it is a job. */
  serves?: boolean;
  /** Set for data stores, the engine's name (Postgres, Redis, …); set kind 'service' to force a service. */
  storage?: string;
  kind?: 'service' | 'job';
  /** Other units in the same file it depends on or connects to (depends_on, a URL naming its host). */
  connects?: { name: string; evidence: Evidence }[];
  evidence: Evidence[];
}

export interface TableFact { name: string; variable?: string; line: number; text: string }
export interface AccessFact { table?: string; variable?: string; op: 'read' | 'write' | 'insert' | 'poll'; line: number; text: string }
export interface SourceExtract { tables?: TableFact[]; access?: AccessFact[] }

export interface Extractor {
  name: string;
  /** The committed files it reads (beyond source modules). */
  files?: (path: string) => boolean;
  units?: (context: { files: { path: string; text: string }[]; paths: ReadonlySet<string> }) => Unit[];
  /** Facts from one source module or one claimed file; cached by blob id. */
  source?: (text: string) => SourceExtract;
}

/** Shell-like words, quotes removed. */
export const words = (command: string) => (command.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map(word => word.replace(/^(['"])(.*)\1$/, '$2'));
