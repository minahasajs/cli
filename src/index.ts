#!/usr/bin/env node

import { styleText } from 'node:util';
import { Command, Option } from 'commander';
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
import { consumeUpdateSkip } from './utils/cli-restart.js';
import { checkStartupUpdate } from './utils/cli-startup-update.js';

const skipUpdate = consumeUpdateSkip();
const args = process.argv.slice(2);
const noUpdateCheck = '--no-update-check';
let command = args[0] === '--' ? args[1] : args[0];
if (!skipUpdate && command !== 'dev' && command !== 'start' && cli.isInteractive())
  cli.clearScreen();

const version = getSelfVersion();
const program = new Command('minahasa')
  .description(
    `${logoMinahasa} ${styleText('red', 'Minahasa')}.js ${styleText('gray', `CLI v${version}`)}`,
  )
  .version(version)
  .addOption(new Option(noUpdateCheck, 'Skip the CLI update check').hideHelp());

registerGenerateCommand(program);
registerDevCommand(program);
registerBuildCommand(program);
registerStartCommand(program);
registerInfoCommand(program);

const dispatchStopped = Symbol('dispatch stopped');

async function beforeAction(name?: string) {
  if (skipUpdate || program.getOptionValue('updateCheck') === false) return;
  const exitCode = await checkStartupUpdate(name);
  if (exitCode === undefined) return;
  process.exitCode = exitCode;
  throw dispatchStopped;
}

program.hook('preAction', async (_program, action) => {
  command = action.parent?.name() === 'generate' ? 'generate' : action.name();
  if (!skipUpdate && (command === 'dev' || command === 'start') && cli.isInteractive())
    cli.clearScreen({ scrollback: true });
  await beforeAction(command);
});

try {
  if (args.length === 0) await beforeAction();
  const defaultHelp = args.every((arg) => arg === noUpdateCheck);
  await program.parseAsync(defaultHelp ? [...args, '--help'] : args, { from: 'user' });
} catch (error) {
  if (error === dispatchStopped) {
    // The updater already supplied the status. Do not dispatch again.
  } else if (isCliError(error)) {
    program.error(
      `[process PID ${process.pid}] ${cli.isInteractive() ? styleText('red', error.message) : error.message}`,
    );
  } else {
    if (command === 'start' || command === 'dev' || command === 'generate') process.exitCode = 1;
    logProcess('error', error);
  }
}
