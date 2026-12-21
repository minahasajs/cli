# @minahasa.js/cli

The standalone Minahasa.js command-line tool for development, builds, production startup, and OpenAPI and AsyncAPI generation.

[Documentation](https://minahasajs.bintvn.com/) · [npm](https://www.npmjs.com/package/@minahasa.js/cli) · [Changelog](./CHANGELOG.md)

[![npm version](https://img.shields.io/npm/v/@minahasa.js/cli.svg?style=flat-square)](https://www.npmjs.com/package/@minahasa.js/cli)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](./LICENSE)

CLI `0.0.2` requires Node.js `>=24.15.0`. Install the CLI globally and install Minahasa in your application.

```sh
npm install -g @minahasa.js/cli
npm install --save-exact minahasa@0.0.14
```

Run `minahasa info` in the application directory to inspect the active CLI and project core. The CLI resolves Minahasa from the project, so one global installation can serve multiple compatible projects. CLI `0.0.2` supports core CLI API 1. Core `0.0.14` without API metadata is also supported. Other core versions without valid API metadata are rejected.

A local CLI installation remains available as an alternative. Install it as a development dependency for development and builds, or as a production dependency when `npm start` runs after `npm ci --omit=dev`. npm scripts prefer a local executable, while direct terminal commands follow PATH.

```sh
npm install -D @minahasa.js/cli
```

TypeScript projects need their own `typescript` installation. The CLI also accepts a compiler shared by a workspace containing the project. Install Node.js types as needed. Core can run standalone servers without the CLI.
Add scripts to the application package:

```json
{
  "scripts": {
    "dev": "minahasa dev",
    "build": "minahasa build",
    "start": "minahasa start",
    "openapi": "minahasa generate openapi",
    "asyncapi": "minahasa generate asyncapi"
  }
}
```

Run commands from the application root. `dev` watches the source directory and reloads the application on changes. `build` compiles TypeScript or copies JavaScript into `.minahasa/`, prepares configuration and minifies output; `start` runs the built server. Generation imports the JavaScript application entry from `app/` or `.minahasa/` and writes enabled documents without opening a listener. `dev` and `start` accept `-h, --host <string>`, `-p, --port <number>`, `--workers <count>` (positive integer or `auto`) and `--help`. The default is single-process on `localhost:3000`.

Export `defineApp({ app })` for one application or `defineApp({ vhosts })` for virtual hosts; legacy host maps are also supported. ESM and CommonJS entries and configuration are supported. For configuration, lifecycle hooks, reload and cluster behavior, see the [development guide](https://minahasajs.bintvn.com/guide/minahasa-dev) and [configuration guide](https://minahasajs.bintvn.com/guide/configuration). `minahasa --version` shows the CLI version; the startup banner shows the core version.

## CLI updates

For eligible interactive commands, the CLI checks the active npm registry for a newer compatible release. Results are cached for one hour. A verified global installation offers an update to the displayed version. Choosing No postpones the same offer for 24 hours. Local installations receive manual update instructions and are not changed automatically.

The check is skipped for `start`, explicit help and version requests, production, CI, non-interactive sessions, and child processes used for reload or restart. Disable it for one invocation with `--no-update-check` or set `MINAHASA_CLI_NO_UPDATE_CHECK=1` in the process environment. These options do not bypass core compatibility checks.

## Environment file reloads

Starting with `@minahasa.js/cli` `0.0.1`, `minahasa dev` reloads the application when you create, edit, replace, or delete `.env` or `.env.*` in the directory where you launched the CLI. The pattern requires a nonempty suffix after `.env.` and excludes backup names ending in `~`. The env watcher only checks files directly in that directory. `.env.example` and `.env.production` can trigger development reloads, while development loads values only from the four files below.

Shell values take precedence, followed by `.env.development.local`, `.env.local`, `.env.development`, and `.env`. The CLI protects its internal variables. On reload, removing a definition reveals the next available value or unsets the file-owned key when no definition remains. Variable references such as `${APP_HOST}` are expanded again using the resolved values.

The app reload keeps the listener in both single-process and cluster mode. In cluster mode the primary supplies the same resolved file values to every worker. Active handlers finish with the previous values, and new requests can receive HTTP `503` during the transition. If the candidate fails, the CLI restores the previous application and values when possible. The app's new values are available from entry evaluation onward after a successful reload. Background work outside the app lifecycle can observe changes to the process-wide `process.env`. See [Environment Variables](https://minahasajs.bintvn.com/guide/environment-variables) for details.

Restart the CLI to change shell inputs, configuration, listener settings such as host and port, worker count, or process hooks and their startup settings. `minahasa start` loads production env files at startup and requires a restart to apply edits.

Public APIs may change between `0.x` releases.
