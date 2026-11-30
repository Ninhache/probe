import { copyFile, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { type Document, parseDocument } from "yaml";
import { ProbeError } from "../errors";
import { type Inherited, type LoadedBase, mergeBase, readBase } from "./base";
import type { ProbePaths } from "./discovery";
import {
  formatIssues,
  type MigrationOptions,
  type MigrationPlan,
  planMigration,
  type RawConfig,
  readSchemaVersion,
  runMigrations,
} from "./migrations";
import { type Config, CURRENT_SCHEMA_VERSION, schemas as shippedSchemas } from "./schema";
import { reconcileDocument } from "./yaml-document";

export interface LoadOptions extends MigrationOptions {
  log?: (message: string) => void;
}

export interface LoadedConfig {
  /** Validated config, defaults applied. Read from this. */
  config: Config;
  /** What is in the file, without defaults. Write from this. */
  raw: RawConfig;
  doc: Document;
  paths: ProbePaths;
  migratedFrom: number | null;
  /** The base the file names with `extends`, merged under it in `config`; `raw` is the file alone. */
  base?: LoadedBase;
  /** What `config` takes from the base, per service: empty without a base. */
  inherited: Inherited;
}

async function readDocument(paths: ProbePaths): Promise<{ doc: Document; raw: RawConfig }> {
  let text: string;
  try {
    text = await readFile(paths.config, "utf8");
  } catch {
    throw new ProbeError(
      "CONFIG_MISSING",
      `cannot read ${paths.config}. Run \`probe init\`.`,
      paths.config,
    );
  }
  const doc = parseDocument(text);
  const [syntaxError] = doc.errors;
  if (syntaxError) {
    throw new ProbeError(
      "CONFIG_INVALID",
      `${paths.config} is not valid YAML: ${syntaxError.message}`,
      paths.config,
    );
  }
  const raw: unknown = doc.toJS();
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ProbeError("CONFIG_INVALID", `${paths.config} must be a YAML mapping.`, paths.config);
  }
  return { doc, raw: raw as RawConfig };
}

// With a base, the file alone may be partial: what is checked is the merge.
function validate(
  raw: RawConfig,
  paths: ProbePaths,
  options: MigrationOptions,
  base: LoadedBase | undefined,
): { config: Config; inherited: Inherited } {
  const target = options.target ?? CURRENT_SCHEMA_VERSION;
  const schema = (options.schemas ?? shippedSchemas)[target];
  if (!schema) throw new ProbeError("MIGRATION_MISSING", `no schema for config v${target}.`);
  const merged = mergeBase(base, raw, paths.config);
  const result = schema.safeParse(merged.raw);
  if (!result.success) {
    const file = base ? `${paths.config} (on its base ${base.file})` : paths.config;
    throw new ProbeError(
      "CONFIG_INVALID",
      `${file} is invalid:\n${formatIssues(result.error)}`,
      paths.config,
    );
  }
  return { config: result.data as Config, inherited: merged.inherited };
}

export function backupPath(paths: ProbePaths, version: number): string {
  const file = paths.environment === undefined ? "config" : `env-${paths.environment}`;
  return join(paths.dir, `${file}.v${version}.bak.yml`);
}

export async function pendingMigration(
  paths: ProbePaths,
  options: MigrationOptions = {},
): Promise<MigrationPlan | null> {
  const { raw } = await readDocument(paths);
  return planMigration(readSchemaVersion(raw), options.target);
}

export async function loadConfig(
  paths: ProbePaths,
  options: LoadOptions = {},
): Promise<LoadedConfig> {
  const { doc, raw } = await readDocument(paths);
  const { config: migrated, plan } = runMigrations(raw, options);
  const base = await readBase(paths, migrated, paths.config, options);
  const { config, inherited } = validate(migrated, paths, options, base);

  if (plan) {
    const backup = backupPath(paths, plan.from);
    await copyFile(paths.config, backup);
    reconcileDocument(doc, migrated);
    await writeFile(paths.config, doc.toString());
    const log = options.log ?? ((message: string) => console.error(message));
    log(
      `probe: migrated ${relative(paths.root, paths.config)} from schema v${plan.from} to v${plan.to} (backup: ${relative(paths.root, backup)})`,
    );
  }

  return {
    config,
    raw: migrated,
    doc,
    paths,
    migratedFrom: plan?.from ?? null,
    ...(base ? { base } : {}),
    inherited,
  };
}

export async function saveConfig(
  loaded: LoadedConfig,
  raw: RawConfig,
  options: MigrationOptions = {},
): Promise<LoadedConfig> {
  const { config, inherited } = validate(raw, loaded.paths, options, loaded.base);
  reconcileDocument(loaded.doc, raw);
  await writeFile(loaded.paths.config, loaded.doc.toString());
  return { ...loaded, config, raw, inherited };
}

// The file is read again first: an edit made since the caller loaded it is kept.
export async function writeServiceTimeout(
  paths: ProbePaths,
  name: string,
  seconds: number | undefined,
): Promise<boolean> {
  const loaded = await loadConfig(paths);
  const services = (loaded.raw.services ?? {}) as Record<string, RawConfig>;
  if (!Object.hasOwn(services, name)) return false;
  const { timeout: _previous, ...service } = services[name] as RawConfig;
  if (seconds !== undefined) service.timeout = seconds;
  await saveConfig(loaded, { ...loaded.raw, services: { ...services, [name]: service } });
  return true;
}
