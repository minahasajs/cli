# @minahasa.js/cli

The standalone Minahasa.js command-line tool for development, builds, production startup, and OpenAPI and AsyncAPI generation.

[Documentation](https://minahasajs.bintvn.com/) · [npm](https://www.npmjs.com/package/@minahasa.js/cli) · [Changelog](./CHANGELOG.md)

[![npm version](https://img.shields.io/npm/v/@minahasa.js/cli.svg?style=flat-square)](https://www.npmjs.com/package/@minahasa.js/cli)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](./LICENSE)

**Unreleased global CLI candidate:** This repository also contains the new project-core resolution, `minahasa info`, and interactive update workflow. The installation instructions below describe the released CLI, not that candidate. See the [global CLI migration preview](https://github.com/bintvn/minahasa/blob/main/docs/next/global-cli.md) before migrating; the candidate has not been published by this documentation change.

CLI `0.0.1` requires Node.js `>=24.15.0` and peer `minahasa@0.0.14`. Install matching versions when they are available on npm; alternatively use matching local package archives.

```sh
npm install --save-exact minahasa@0.0.14
npm install --save-dev --save-exact @minahasa.js/cli@0.0.1
```

Core can be used alone for standalone servers. Install the CLI as a regular dependency (`npm install --save-prod --save-exact @minahasa.js/cli@0.0.1`) if production runs `minahasa start` after `npm ci --omit=dev`. TypeScript projects need their own `typescript` installation; the CLI also accepts a compiler shared by a workspace containing the project. Install Node.js types for TypeScript applications as needed.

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

## Environment file reloads

Starting with `@minahasa.js/cli` `0.0.1`, `minahasa dev` reloads the application when you create, edit, replace, or delete `.env` or `.env.*` in the directory where you launched the CLI. The pattern requires a nonempty suffix after `.env.` and excludes backup names ending in `~`. The env watcher only checks files directly in that directory. `.env.example` and `.env.production` can trigger development reloads, while development loads values only from the four files below.

Shell values take precedence, followed by `.env.development.local`, `.env.local`, `.env.development`, and `.env`. The CLI protects its internal variables. On reload, removing a definition reveals the next available value or unsets the file-owned key when no definition remains. Variable references such as `${APP_HOST}` are expanded again using the resolved values.

The app reload keeps the listener in both single-process and cluster mode. In cluster mode the primary supplies the same resolved file values to every worker. Active handlers finish with the previous values, and new requests can receive HTTP `503` during the transition. If the candidate fails, the CLI restores the previous application and values when possible. The app's new values are available from entry evaluation onward after a successful reload. Background work outside the app lifecycle can observe changes to the process-wide `process.env`. See [Environment Variables](https://minahasajs.bintvn.com/guide/environment-variables) for details.

Restart the CLI to change shell inputs, configuration, listener settings such as host and port, worker count, or process hooks and their startup settings. `minahasa start` loads production env files at startup and requires a restart to apply edits.

Public APIs may change between `0.x` releases.
