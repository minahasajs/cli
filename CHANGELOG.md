# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.0.4] - 2026-12-30

### Changed

- Update minahasa devDependencies to v0.0.17

## [0.0.3] - 2026-12-21

### Changed

- Update minahasa dependencies to v0.0.15

## [0.0.2] - 2026-12-21

### Added

- Resolve the core from the project and the application entry format, including cluster workers. CLI API 1 supports both an explicit core declaration and the legacy `minahasa@0.0.14` package.
- Add `minahasa info` to report CLI origin, resolved core and API compatibility without executing the application.
- Offer updates to verified global installations on eligible interactive commands. The registry-scoped version cache lasts one hour and an explicit decline suppresses the same offer for 24 hours. An accepted update installs the displayed version and restarts the original command once.
- Support `--no-update-check` and `MINAHASA_CLI_NO_UPDATE_CHECK=1`. Local installations receive manual guidance. Production usage and non-interactive commands skip automatic checks.

### Breaking changes

- The CLI no longer supplies a core peer. Install a compatible `minahasa` in each project. Core versions without CLI API metadata are unsupported except for `0.0.14`.

## [0.0.1] - 2026-12-20

### Added

- Reload the development app when a root `.env` or `.env.*` file is created, changed, replaced, or deleted. Reloads recalculate environment values and expansion, and apply one consistent set of values across cluster workers.

### Changed

- Drain active application handlers before activating refreshed environment values. A failed candidate can roll back to the previous application and environment, and the next edit can retry the reload.

## [0.0.0] - 2026-12-20

### Added

- Provide the standalone `minahasa` CLI with development reload, build, production start, and OpenAPI and AsyncAPI generation. Require `minahasa@0.0.14` as a peer and use the consumer project’s TypeScript compiler.

[Unreleased]: https://github.com/minahasajs/cli/compare/v0.0.1...HEAD
[0.0.1]: https://github.com/minahasajs/cli/compare/v0.0.0...v0.0.1
[0.0.0]: https://github.com/minahasajs/cli/releases/tag/v0.0.0
