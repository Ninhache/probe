import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseDocument } from "yaml";
import { BASES_DIR, PROBE_DIR } from "../constants";
import { ProbeError } from "../errors";
import type { ProbePaths } from "./discovery";
import { formatIssues, type MigrationOptions, type RawConfig, runMigrations } from "./migrations";
import { withAddress } from "./overrides";
import { ADDRESS_KEYS, baseSchemaV1, SERVICE_NAME_PATTERN } from "./schema";

/** The key of an environment file that names its base. */
export const EXTENDS_KEY = "extends";
/** The key of a service, in an environment file with a base, that leaves out the base's service. */
export const SKIP_KEY = "skip";

const EXTENSION = ".yml";

/** What a service of the merge takes from the base: all of it, or the keys the environment leaves. */
export type Inherited = Readonly<Record<string, true | readonly string[]>>;

/** The base an environment file names, as read. */
export interface LoadedBase {
  name: string;
  /** Relative to the project: `.probe/bases/<name>.yml`. */
  file: string;
  /** As written, migrated: merged under the environment each time it is validated. */
  raw: RawConfig;
}

/** The file of a base, relative to the project. */
export const baseFile = (name: string) => `${PROBE_DIR}/${BASES_DIR}/${name}${EXTENSION}`;

/** The bases of the project, by name, sorted. */
export async function listBases(paths: ProbePaths): Promise<string[]> {
  const files = await readdir(join(paths.dir, BASES_DIR)).catch(() => []);
  return files
    .filter((file) => file.endsWith(EXTENSION))
    .map((file) => file.slice(0, -EXTENSION.length))
    .filter((name) => SERVICE_NAME_PATTERN.test(name))
    .sort();
}

const invalid = (message: string) => new ProbeError("CONFIG_INVALID", message);

const isMapping = (value: unknown): value is RawConfig =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The base `own` names with `extends`, read and checked; `undefined` when it names none.
 * `at` is the file `own` comes from, as the problems name it.
 * @throws ProbeError CONFIG_INVALID when config.yml names a base, when the name is not one, when the base is
 * missing or invalid, or when it names a base of its own.
 */
export async function readBase(
  paths: ProbePaths,
  own: RawConfig,
  at: string,
  options: MigrationOptions = {},
): Promise<LoadedBase | undefined> {
  if (!Object.hasOwn(own, EXTENDS_KEY)) return undefined;
  // The Makefile and lock.yml are made from config.yml alone: it stays a whole file.
  if (paths.environment === undefined) {
    throw invalid(
      `${at}: \`${EXTENDS_KEY}\` cannot be set there: only an environment file (.probe/envs/) has a base.`,
    );
  }
  const name = own[EXTENDS_KEY];
  // The name ends up in a path, as the one of `--env`: nothing that could leave `bases/` gets there.
  if (typeof name !== "string" || !SERVICE_NAME_PATTERN.test(name)) {
    throw invalid(
      `${at}: \`${EXTENDS_KEY}\` expects the name of a base, made of letters, digits, _ and -, e.g. common (for ${baseFile("common")}).`,
    );
  }
  const file = baseFile(name);
  let text: string;
  try {
    text = await readFile(join(paths.dir, BASES_DIR, `${name}${EXTENSION}`), "utf8");
  } catch {
    const known = (await listBases(paths)).join(", ") || "none";
    throw invalid(
      `${at}: no base "${name}" (known: ${known}). Declare it in ${file}, written like config.yml.`,
    );
  }
  const doc = parseDocument(text);
  const [syntaxError] = doc.errors;
  if (syntaxError) throw invalid(`${file} is not valid YAML: ${syntaxError.message}`);
  const written: unknown = doc.toJS();
  if (!isMapping(written)) throw invalid(`${file} must be a YAML mapping.`);
  if (Object.hasOwn(written, EXTENDS_KEY)) {
    throw invalid(`${file}: a base cannot have its own \`${EXTENDS_KEY}\`: one level only.`);
  }
  const { config: raw } = runMigrations(written, options);
  const checked = baseSchemaV1.safeParse(raw);
  if (!checked.success) throw invalid(`${file} is invalid:\n${formatIssues(checked.error)}`);
  return { name, file, raw };
}

type RawService = Record<string, unknown>;

const servicesOf = (raw: RawConfig): Record<string, unknown> =>
  isMapping(raw.services) ? raw.services : {};

/** Whether the base declares the service: removing it from the environment then means skipping it. */
export const baseDeclares = (base: LoadedBase | undefined, name: string): boolean =>
  base !== undefined && Object.hasOwn(servicesOf(base.raw), name);

/**
 * The services to write in an environment file: an entry that would only repeat its base, written `{}`, is
 * left out, the base giving it whole.
 */
export function withoutEmpty(
  base: LoadedBase | undefined,
  services: Record<string, RawConfig>,
): Record<string, RawConfig> {
  return Object.fromEntries(
    Object.entries(services).filter(
      ([name, service]) => Object.keys(service).length > 0 || !baseDeclares(base, name),
    ),
  );
}

/** Where a service of an environment comes from, said in one line; `undefined` for one of its own. */
export function originOf(base: LoadedBase | undefined, inherited: Inherited, name: string) {
  const keys = inherited[name];
  if (!base || keys === undefined) return undefined;
  return keys === true ? `from ${base.file}` : `${keys.join(", ")} from ${base.file}`;
}

const kindOf = (service: RawService) => service.type ?? "http";

// Header names ignore case: the environment's `x-token` replaces the base's `X-Token`.
function mergedHeaders(base: unknown, own: unknown): unknown {
  if (!isMapping(base) || !isMapping(own)) return own;
  const names = new Set(Object.keys(own).map((name) => name.toLowerCase()));
  const kept = Object.entries(base).filter(([name]) => !names.has(name.toLowerCase()));
  return { ...Object.fromEntries(kept), ...own };
}

function mergedService(
  name: string,
  base: RawService,
  own: RawService,
  at: string,
): { service: RawService; inherited: string[] } {
  const next: RawService = { ...base };
  const written = { ...own };
  const address = ADDRESS_KEYS.filter((key) => written[key] !== undefined);
  // `url` says what host, port and path say: the one the environment gives replaces the other.
  if (written.url !== undefined) {
    for (const key of ADDRESS_KEYS) delete next[key];
  } else if (address.length > 0 && typeof next.url === "string") {
    const url = withAddress(next.url, written);
    if (url === undefined) {
      throw invalid(
        `${at} is invalid:\n  - services.${name}.host: expected a host name alone, e.g. localhost`,
      );
    }
    next.url = url;
    for (const key of address) delete written[key];
  }
  if (written.headers !== undefined) written.headers = mergedHeaders(next.headers, written.headers);
  if (isMapping(written.env) && isMapping(next.env)) written.env = { ...next.env, ...written.env };
  const changed = new Set([...Object.keys(written), ...(address.length > 0 ? ["url"] : [])]);
  const inherited = Object.keys(base).filter(
    (key) => !changed.has(key) && !(key === "url" && written.url !== undefined),
  );
  return { service: { ...next, ...written }, inherited };
}

function skipProblem(name: string, service: RawService, base: boolean, at: string) {
  const prefix = `${at}: services.${name}.${SKIP_KEY}`;
  if (service[SKIP_KEY] !== true)
    return `${prefix} expects true, to leave out the service of the base.`;
  if (!base) return `${prefix}: ${name} is not in the base, there is nothing to leave out.`;
  const others = Object.keys(service).filter((key) => key !== SKIP_KEY);
  if (others.length > 0) {
    return `${prefix}: the service is left out, so ${others.join(", ")} would be unused. Remove them, or remove skip.`;
  }
  return undefined;
}

/**
 * The file `own` merged on top of its base: per service, per key, the environment winning.
 * A service the environment skips is left out; one whose `type` differs is the environment's alone.
 * `headers` and `env` are merged per name, every other key is replaced, lists included.
 * Pure, and checks nothing but `skip`: the result is validated by the caller.
 * @throws ProbeError CONFIG_INVALID on a `skip` that is not `true` alone on a service of the base.
 */
export function mergeBase(
  base: LoadedBase | undefined,
  own: RawConfig,
  at: string,
): { raw: RawConfig; inherited: Inherited } {
  const { [EXTENDS_KEY]: _name, ...rest } = own;
  const ownServices = servicesOf(rest);
  for (const [name, service] of Object.entries(ownServices)) {
    if (!isMapping(service) || !Object.hasOwn(service, SKIP_KEY)) continue;
    const baseService = base && servicesOf(base.raw)[name];
    const problem = skipProblem(name, service, isMapping(baseService), at);
    if (problem) throw invalid(problem);
  }
  if (!base) return { raw: rest, inherited: {} };

  const services: Record<string, unknown> = {};
  const inherited: Record<string, true | string[]> = {};
  for (const [name, service] of Object.entries(servicesOf(base.raw))) {
    const mine = ownServices[name];
    if (mine === undefined) {
      services[name] = service;
      inherited[name] = true;
    } else if (isMapping(mine) && mine[SKIP_KEY] === true) {
      // Left out for this environment.
    } else if (!isMapping(mine) || !isMapping(service) || kindOf(mine) !== kindOf(service)) {
      // Another type reads other keys: nothing of the base's service would fit it.
      services[name] = mine;
    } else {
      const merged = mergedService(name, service, mine, at);
      services[name] = merged.service;
      if (merged.inherited.length > 0) inherited[name] = merged.inherited;
    }
  }
  for (const [name, service] of Object.entries(ownServices)) {
    if (!Object.hasOwn(services, name) && !(isMapping(service) && service[SKIP_KEY] === true)) {
      services[name] = service;
    }
  }
  const parameters = { ...(isMapping(base.raw.parameters) ? base.raw.parameters : {}) };
  Object.assign(parameters, isMapping(rest.parameters) ? rest.parameters : {});
  return {
    raw: {
      ...rest,
      ...(Object.keys(parameters).length > 0 ? { parameters } : {}),
      services,
    },
    inherited,
  };
}
