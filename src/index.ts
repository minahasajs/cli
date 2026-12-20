#!/usr/bin/env node

import { styleText } from 'node:util';
import { Command } from 'commander';
import { getSelfVersion } from './utils/package-info.js';
import { registerGenerateCommand } from './commands/generate.js';
import { logoMinahasa } from './constants.js';
import { registerDevCommand } from './commands/dev.js';
import { registerBuildCommand } from './commands/build.js';
import { registerStartCommand } from './commands/start.js';
import { registerInfoCommand } from './commands/info.js';
import { cli } from './utils/cli.utils.js';
import { isCliError } from './utils/cli-error.js';
import { logProcess } from './utils/cli-logger.js';

const args = process.argv.slice(2);
const command = args[0] === '--' ? args[1] : args[0];
if (command !== 'dev' && command !== 'start' && cli.isInteractive()) cli.clearScreen();

const version = getSelfVersion();
const program = new Command('minahasa')
  .description(
    `${logoMinahasa} ${styleText('red', 'Minahasa')}.js ${styleText('gray', `CLI v${version}`)}`,
  )
  .version(version);

registerGenerateCommand(program);
registerDevCommand(program);
registerBuildCommand(program);
registerStartCommand(program);
registerInfoCommand(program);

try {
  await program.parseAsync(args.length === 0 ? ['--help'] : args, { from: 'user' });
} catch (error) {
  if (isCliError(error)) {
    program.error(
      `[process PID ${process.pid}] ${cli.isInteractive() ? styleText('red', error.message) : error.message}`,
    );
  } else {
    if (command === 'start' || command === 'dev' || command === 'generate') process.exitCode = 1;
    logProcess('error', error);
  }
}
