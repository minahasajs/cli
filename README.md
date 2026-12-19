# @minahasa.js/cli

The standalone Minahasa.js command-line tool for development, builds, production startup, and OpenAPI and AsyncAPI generation.

[Documentation](https://minahasajs.bintvn.com/) · [npm](https://www.npmjs.com/package/@minahasa.js/cli) · [Changelog](./CHANGELOG.md)

[![npm version](https://img.shields.io/npm/v/@minahasa.js/cli.svg?style=flat-square)](https://www.npmjs.com/package/@minahasa.js/cli)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](./LICENSE)

CLI `0.0.0` requires Node.js `>=24.15.0` and peer `minahasa@0.0.14`. Install matching versions when they are available on npm; alternatively use matching local package archives.

```sh
npm install --save-exact minahasa@0.0.14
npm install --save-dev --save-exact @minahasa.js/cli@0.0.0
```

Core can be used alone for standalone servers. Install the CLI as a regular dependency (`npm install --save-prod --save-exact @minahasa.js/cli@0.0.0`) if production runs `minahasa start` after `npm ci --omit=dev`. TypeScript projects need their own `typescript` installation; the CLI also accepts a compiler shared by a workspace containing the project. Install Node.js types for TypeScript applications as needed.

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

Export `defineApp({ app })` for one application or `defineApp({ vhosts })` for virtual hosts; legacy host maps are also supported. ESM and CommonJS entries and configuration are supported. For configuration, environment loading, lifecycle hooks, reload and cluster behavior, see the [development guide](https://minahasajs.bintvn.com/guide/minahasa-dev) and [configuration guide](https://minahasajs.bintvn.com/guide/configuration). `minahasa --version` shows the CLI version; the startup banner shows the core version.

Public APIs may change between `0.x` releases.
