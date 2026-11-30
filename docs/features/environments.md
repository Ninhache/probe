# Environments

`.probe/config.yml` holds the services of your machine. The same services on a shared environment go in a file
of their own, written the same way:

```yaml
# .probe/envs/prod.yml
schemaVersion: 1
services:
  api: { url: https://api.example.com/health }
  front: { url: https://example.com }
```

```sh
probe check --env prod
```

The name of the environment is the file name: letters, digits, `_` and `-`. `local` is `config.yml` itself.

Environments need `probe` 0.15.0 or later; `probe env` and per-environment values need 0.16.0.

## Create one

```sh
probe env                        # list the environments
probe env staging                # create .probe/envs/staging.yml from config.yml
probe env staging --from prod    # or from envs/prod.yml
probe env staging --empty        # or with no service: schemaVersion and an empty services map
```

`probe env` never overwrites a file. It copies the services, no secret value, then names the variables to set.
`--empty` copies nothing and conflicts with `--from`. To delete an environment, remove its file, or press `D` on
its tab in the dashboard: the values `local.yml` keeps for it stay, and `z` brings the file back.

## A shared base

When several environments share services (one file per client and stage, say), write those services once in a
base, and let each environment name it:

```yaml
# .probe/bases/common.yml
schemaVersion: 1
services:
  sso: { url: https://sso.example.com/health, headers: { Accept: application/json } }
  api: { path: /health, timeout: 5 }
  cache: { type: redis, port: 6379 }
```

```yaml
# .probe/envs/acme-prod.yml
schemaVersion: 1
extends: common
services:
  api: { host: api.acme.example.com, port: 8080 }
  cache: { skip: true }
```

`acme-prod` checks `sso` as the base writes it, `api` with the base's path and timeout on its own host, and no
`cache`. The base is merged under the file, service by service and key by key, the file winning:

- a service the file does not name is the base's, whole;
- `skip: true`, alone, leaves out a service of the base;
- a service of another `type` is the file's alone;
- `headers` and `env` merge name by name; every other key replaces the base's, lists and `urls` included;
- `host`, `port` or `path` over a base `url` change that url; a `url` replaces the base's address.

A base is written like `config.yml`, and its services may be partial: only the merge has to be complete.
It has no `extends` of its own, and `config.yml` has no base. A base holds no value: `${API_TOKEN}` in it is
looked up for the environment being checked, so one environment never gets another's secret.

`probe ls --env acme-prod` marks a service the base gives whole with `base common`; the dashboard's detail panel
says which keys come from the base. On an environment's tab, `e` writes only what changes into the environment's
file, and `d` on a service of the base writes `skip: true`: the base itself is edited by hand.
`probe env acme-dev --from acme-prod` copies the file as written, `extends` included.

Bases need `probe` 1.12.0 or later.

## Which commands take `--env`

| Takes `--env`                                  | Local services only |
| ---------------------------------------------- | ------------------- |
| `check`, `wait`, `ls`, `curl`, `var`, `doctor` | `add`, `rm`, `open` |

Without `--env`, every command reads `config.yml`, and so does `make check`. To change the services of an
environment, edit its file, or use `a`, `e` and `d` on its tab in the dashboard.

## In the dashboard

With files in `.probe/envs/`, the [dashboard](dashboard.md) shows every environment at once, one column each.
On an environment's tab, `a`, `e` and `d` add, edit and remove its services in its own file; undo and redo
cover those writes. The Makefile block and `lock.yml` only follow `config.yml`, so they never change.
A secret typed there goes to that environment's values in `.probe/local.yml`, never to its file.

## Values per environment

Each environment has its own values in `.probe/local.yml`, and none is ever used for another:

```sh
probe var API_TOKEN              # sent to the local services only
probe var API_TOKEN --env prod   # sent to prod only
```

An exported variable (`API_TOKEN=… probe check --env prod`) wins over both.

A service is skipped for one environment in the same file:

```yaml
# .probe/local.yml
variables:
  API_TOKEN: … # local services
envs:
  prod:
    variables:
      API_TOKEN: … # prod only
    services:
      worker: { skip: true }
```

See [Headers and secrets](headers.md) for variables.
