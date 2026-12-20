import type { Command } from 'commander';
import { inspectCliInstallation } from '../utils/cli-installation.js';
import { getSelfPackageInfo } from '../utils/package-info.js';
import { ProjectCoreError, validateProjectCore, type ProjectCore } from '../utils/project-core.js';
import { inspectDiagnosticCore } from '../utils/project-runtime.js';

function printInfo(): void {
  const self = getSelfPackageInfo();
  const supported = self?.supportedCliApiVersions ?? [];
  const installation = inspectCliInstallation();
  const origin = installation.kind === 'unknown' ? 'unknown (could not verify)' : installation.kind;

  console.log(`CLI version: ${self?.version ?? 'unknown'}`);
  console.log(`CLI installation: ${origin}`);
  console.log(
    `Supported CLI APIs: ${supported.length && supported.every(Number.isSafeInteger) ? supported.join(', ') : 'unknown'}`,
  );
  console.log(`Node.js: ${process.version}`);
  console.log(`Platform: ${process.platform} (${process.arch})`);

  let metadata: Pick<ProjectCore, 'version' | 'apiVersion'> | undefined;
  let compatibility: string;
  try {
    const core = inspectDiagnosticCore();
    metadata = core;
    validateProjectCore(core, supported);
    compatibility = 'compatible (API metadata)';
  } catch (error) {
    if (error instanceof ProjectCoreError) {
      metadata ??= error.coreMetadata;
      const status =
        error.code === 'CORE_NOT_FOUND'
          ? 'unavailable'
          : error.code === 'MISSING_CORE_API' || error.code === 'UNSUPPORTED_CORE_API'
            ? 'incompatible'
            : 'invalid';
      compatibility = `${status}. ${error.message}`;
    } else {
      compatibility = 'unknown. Could not inspect the project module format.';
    }
  }
  console.log(`Core version: ${metadata?.version ?? 'unknown'}`);
  console.log(`Effective core API: ${metadata?.apiVersion ?? 'unknown'}`);
  console.log(`Core compatibility: ${compatibility}`);

  if (installation.kind === 'global') {
    console.log('Update: npm install --global @minahasa.js/cli@latest');
  } else if (installation.kind === 'local') {
    const save = installation.saveFlag ? ` ${installation.saveFlag}` : '';
    console.log(
      `Update from "${installation.directory}": npm install${save} @minahasa.js/cli@latest`,
    );
  } else {
    console.log('Update: Verify how this CLI was installed before choosing an update command.');
  }
}

export function registerInfoCommand(program: Command): void {
  program
    .command('info')
    .description('Show CLI installation and project core compatibility')
    .action(printInfo);
}
