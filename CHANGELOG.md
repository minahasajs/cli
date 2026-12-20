# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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
