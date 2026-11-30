import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writeService } from "../src/commands/service-writes";
import { type LoadedBase, mergeBase } from "../src/config/base";
import type { ProbePaths } from "../src/config/discovery";
import { environmentPaths } from "../src/config/environments";
import { loadConfig, saveConfig } from "../src/config/loader";
import type { RawConfig } from "../src/config/migrations";
import { environmentSource } from "../src/dashboard/sources";
import { tempProject } from "./helpers";

const AT = ".probe/envs/acme.yml";
const base = (services: RawConfig, parameters?: RawConfig): LoadedBase => ({
  name: "common",
  file: ".probe/bases/common.yml",
  raw: { schemaVersion: 1, ...(parameters ? { parameters } : {}), services },
});
const own = (services: RawConfig, rest: RawConfig = {}): RawConfig => ({
  schemaVersion: 1,
  extends: "common",
  ...rest,
  services,
});
const merged = (b: LoadedBase, o: RawConfig) => mergeBase(b, o, AT);

describe("an environment merged on its base", () => {
  it("takes a service of the base it does not name, whole", () => {
    const result = merged(base({ sso: { port: 9000 } }), own({}));

    expect(result.raw.services).toEqual({ sso: { port: 9000 } });
    expect(result.inherited).toEqual({ sso: true });
    expect(result.raw).not.toHaveProperty("extends");
  });

  it("merges a service both name, per key, the environment winning", () => {
    const result = merged(
      base({ api: { path: "/health", timeout: 5, port: 80 } }),
      own({ api: { port: 4000 } }),
    );

    expect(result.raw.services).toEqual({ api: { path: "/health", timeout: 5, port: 4000 } });
    expect(result.inherited).toEqual({ api: ["path", "timeout"] });
  });

  it("folds host, port or path into the url of the base, its scheme kept", () => {
    const result = merged(
      base({ sso: { url: "https://sso.example.com:8443/health" } }),
      own({ sso: { port: 9443 } }),
    );

    expect(result.raw.services).toEqual({ sso: { url: "https://sso.example.com:9443/health" } });
    expect(result.inherited).toEqual({});
  });

  it("drops host, port and path of the base under a url of its own", () => {
    const result = merged(
      base({ api: { port: 80, path: "/h", timeout: 2 } }),
      own({ api: { url: "https://acme.example.com/health" } }),
    );

    expect(result.raw.services).toEqual({
      api: { url: "https://acme.example.com/health", timeout: 2 },
    });
  });

  it("merges headers per name, case ignored, and env per name", () => {
    const result = merged(
      base({
        api: { port: 1, headers: { "X-Tenant": "base", Accept: "text/plain" } },
        job: { type: "command", command: "true", env: { A: "1", B: "2" } },
      }),
      own({
        api: { headers: { "x-tenant": "acme" } },
        job: { type: "command", env: { B: "3" } },
      }),
    );

    expect(result.raw.services).toEqual({
      api: { port: 1, headers: { Accept: "text/plain", "x-tenant": "acme" } },
      job: { type: "command", command: "true", env: { A: "1", B: "3" } },
    });
  });

  it("replaces lists and maps of addresses: tags, expect, urls, command", () => {
    const result = merged(
      base({
        api: {
          tags: ["core", "auth"],
          expect: [200, 204],
          urls: { dev: "https://dev.example.com", prod: "https://prod.example.com" },
        },
      }),
      own({ api: { tags: ["auth"], expect: 200, urls: { prod: "https://p.acme.example.com" } } }),
    );

    expect(result.raw.services).toEqual({
      api: { tags: ["auth"], expect: 200, urls: { prod: "https://p.acme.example.com" } },
    });
  });

  it("takes a service whose type differs from the environment alone", () => {
    const result = merged(
      base({ cache: { port: 6379, path: "/ping" } }),
      own({ cache: { type: "redis", port: 6380 } }),
    );

    expect(result.raw.services).toEqual({ cache: { type: "redis", port: 6380 } });
    expect(result.inherited).toEqual({});
  });

  it("leaves out a service of the base the environment skips", () => {
    const result = merged(
      base({ sso: { port: 1 }, api: { port: 2 } }),
      own({ sso: { skip: true } }),
    );

    expect(result.raw.services).toEqual({ api: { port: 2 } });
  });

  it.each([
    [{ ghost: { skip: true } }, "ghost is not in the base"],
    [{ sso: { skip: false } }, "expects true"],
    [{ sso: { skip: true, port: 3 } }, "port would be unused"],
  ])("refuses a skip that leaves out nothing: %j", (services, message) => {
    expect(() => merged(base({ sso: { port: 1 } }), own(services))).toThrow(message);
  });

  it("refuses skip in a file without a base", () => {
    expect(() =>
      mergeBase(undefined, { schemaVersion: 1, services: { sso: { skip: true } } }, AT),
    ).toThrow("sso is not in the base");
  });

  it("replaces a parameter of the base whole, and keeps the others", () => {
    const result = merged(
      base(
        {},
        {
          tenant: { values: ["a", "b"], strategy: { kind: "header", name: "X-Tenant" } },
          v: { values: ["1"], strategy: { kind: "query", name: "v" } },
        },
      ),
      own({}, { parameters: { tenant: { values: ["c"], strategy: { kind: "path" } } } }),
    );

    expect(result.raw.parameters).toEqual({
      tenant: { values: ["c"], strategy: { kind: "path" } },
      v: { values: ["1"], strategy: { kind: "query", name: "v" } },
    });
  });

  it("leaves a file without a base as it is written", () => {
    const raw = { schemaVersion: 1, services: { api: { port: 1 } } };

    expect(mergeBase(undefined, raw, AT)).toEqual({ raw, inherited: {} });
  });
});

async function withBase(files: Record<string, string>): Promise<ProbePaths> {
  const paths = await tempProject("schemaVersion: 1\nservices:\n  local: { port: 1 }\n");
  await mkdir(join(paths.dir, "envs"));
  await mkdir(join(paths.dir, "bases"));
  for (const [file, text] of Object.entries(files)) await writeFile(join(paths.dir, file), text);
  return paths;
}

describe("loading an environment with a base", () => {
  it("validates the merge, and keeps the file alone to write from", async () => {
    const paths = await withBase({
      "bases/common.yml":
        "schemaVersion: 1\nservices:\n  sso: { port: 9000 }\n  api: { path: /h }\n",
      "envs/acme.yml": "schemaVersion: 1\nextends: common\nservices:\n  api: { port: 4000 }\n",
    });
    const loaded = await loadConfig(await environmentPaths(paths, "acme"));

    expect(Object.keys(loaded.config.services)).toEqual(["sso", "api"]);
    expect(loaded.config.services.api).toMatchObject({ port: 4000, path: "/h" });
    expect(loaded.raw).toEqual({
      schemaVersion: 1,
      extends: "common",
      services: { api: { port: 4000 } },
    });
    expect(loaded.inherited).toEqual({ sso: true, api: ["path"] });
  });

  it("saves the environment file only, checked on its base", async () => {
    const paths = await withBase({
      "bases/common.yml": "schemaVersion: 1\nservices:\n  api: { path: /h }\n",
      "envs/acme.yml": "schemaVersion: 1\nextends: common\nservices:\n  api: { port: 4000 }\n",
    });
    const loaded = await loadConfig(await environmentPaths(paths, "acme"));
    await saveConfig(loaded, { ...loaded.raw, services: { api: { port: 4001 } } });

    expect(await readFile(join(paths.dir, "envs", "acme.yml"), "utf8")).toBe(
      "schemaVersion: 1\nextends: common\nservices:\n  api: { port: 4001 }\n",
    );
    expect(await readFile(join(paths.dir, "bases", "common.yml"), "utf8")).toBe(
      "schemaVersion: 1\nservices:\n  api: { path: /h }\n",
    );
    await expect(saveConfig(loaded, { ...loaded.raw, services: { api: {} } })).rejects.toThrow(
      "services.api.port",
    );
  });

  it.each([
    ["schemaVersion: 1\nextends: comon\nservices: {}\n", 'no base "comon" (known: chain, common)'],
    ["schemaVersion: 1\nextends: ../envs/x\nservices: {}\n", "expects the name of a base"],
    ["schemaVersion: 1\nextends: [common]\nservices: {}\n", "expects the name of a base"],
    ["schemaVersion: 1\nextends: chain\nservices: {}\n", "a base cannot have its own `extends`"],
  ])("refuses %j", async (text, message) => {
    const paths = await withBase({
      "bases/common.yml": "schemaVersion: 1\nservices: {}\n",
      "bases/chain.yml": "schemaVersion: 1\nextends: common\nservices: {}\n",
      "envs/acme.yml": text,
    });

    await expect(loadConfig(await environmentPaths(paths, "acme"))).rejects.toThrow(message);
  });

  it("refuses a base whose values are wrong, naming the base", async () => {
    const paths = await withBase({
      "bases/common.yml": "schemaVersion: 1\nservices:\n  api: { port: http }\n",
      "envs/acme.yml": "schemaVersion: 1\nextends: common\nservices: {}\n",
    });

    await expect(loadConfig(await environmentPaths(paths, "acme"))).rejects.toThrow(
      ".probe/bases/common.yml is invalid",
    );
  });

  it("refuses a base for config.yml", async () => {
    const paths = await withBase({ "bases/common.yml": "schemaVersion: 1\nservices: {}\n" });
    await writeFile(paths.config, "schemaVersion: 1\nextends: common\nservices: {}\n");

    await expect(loadConfig(paths)).rejects.toThrow(
      "only an environment file (.probe/envs/) has a base",
    );
  });
});

describe("writing a service of an environment with a base", () => {
  const BASE = "schemaVersion: 1\nservices:\n  sso: { port: 9000, path: /health, timeout: 5 }\n";
  const acme = async (envFile: string) => {
    const paths = await withBase({ "bases/common.yml": BASE, "envs/acme.yml": envFile });
    const target = await environmentPaths(paths, "acme");
    const written = () => readFile(join(paths.dir, "envs", "acme.yml"), "utf8");
    return { target, written };
  };
  const ENV = "schemaVersion: 1\nextends: common\nservices:\n  api: { port: 4000 }\n";

  it("writes only the key an edit changes on an inherited service", async () => {
    const { target, written } = await acme(ENV);

    await writeService(target, {
      kind: "edit",
      name: "sso",
      fields: { host: "localhost", port: 9443, path: "/health", expect: undefined },
    });

    expect(await written()).toBe(
      "schemaVersion: 1\nextends: common\nservices:\n  api: { port: 4000 }\n  sso: { port: 9443 }\n",
    );
  });

  it("writes nothing for an edit that changes nothing on an inherited service", async () => {
    const { target, written } = await acme(ENV);

    await writeService(target, {
      kind: "edit",
      name: "sso",
      fields: { host: "localhost", port: 9000, path: "/health", expect: undefined },
    });

    expect(await written()).toBe(ENV);
  });

  it("leaves out a service of the base it removes, with skip", async () => {
    const { target, written } = await acme(ENV);

    await writeService(target, { kind: "remove", name: "sso" });

    expect(await written()).toBe(
      "schemaVersion: 1\nextends: common\nservices:\n  api: { port: 4000 }\n  sso: { skip: true }\n",
    );
    expect(Object.keys((await loadConfig(target)).config.services)).toEqual(["api"]);
  });

  it("removes a service of its own entirely", async () => {
    const { target, written } = await acme(ENV);

    await writeService(target, { kind: "remove", name: "api" });

    expect(await written()).toBe("schemaVersion: 1\nextends: common\nservices:\n  {}\n");
  });

  it("refuses to add a service the base already gives", async () => {
    const { target } = await acme(ENV);

    const result = await writeService(target, {
      kind: "add",
      name: "sso",
      fields: { port: 1, expect: undefined },
    });

    expect(result).toBeNull();
  });
});

describe("an environment read by the dashboard", () => {
  it("says which services and keys come from its base", async () => {
    const paths = await withBase({
      "bases/common.yml":
        "schemaVersion: 1\nservices:\n  sso: { port: 9000 }\n  api: { path: /h }\n",
      "envs/acme.yml":
        "schemaVersion: 1\nextends: common\nservices:\n  api: { port: 4000 }\n  own: { port: 1 }\n",
    });

    const { origins } = await environmentSource(paths, "acme", {}).load();

    expect(origins).toEqual({
      sso: "from .probe/bases/common.yml",
      api: "path from .probe/bases/common.yml",
    });
  });
});
