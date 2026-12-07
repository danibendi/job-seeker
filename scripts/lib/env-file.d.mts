export class EnvExpansionError extends Error {
  constructor(name: string);
}
export function parseEnvFile(
  text: string,
  options?: { env?: Record<string, string | undefined> },
): Record<string, string>;
export function setEnvValue(text: string, name: string, value: string): string;
export function quoteEnvValue(value: unknown): string;
