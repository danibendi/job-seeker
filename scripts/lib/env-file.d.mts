export class EnvExpansionError extends Error {
  constructor(name: string);
}
export function envFileNames(text: string): string[];
export function parseEnvFile(
  text: string,
  options?: { env?: Record<string, string | undefined>; keepFileValues?: boolean },
): Record<string, string>;
export function quoteEnvValue(value: unknown): string;
