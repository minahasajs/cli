export class CliError extends Error {
  override name = 'CliError';
}

// The ESM and CommonJS builds of core have distinct error constructors.
export function isCliError(error: unknown): error is Error {
  return error instanceof CliError || (error instanceof Error && error.name === 'MinahasaError');
}
