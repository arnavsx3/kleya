type FieldValue = string | number | boolean | null | undefined;

export function logInfo(message: string, fields: Record<string, FieldValue> = {}): void {
  process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), level: 'info', message, ...fields })}\n`);
}

export function logError(message: string, fields: Record<string, FieldValue> = {}): void {
  process.stderr.write(`${JSON.stringify({ time: new Date().toISOString(), level: 'error', message, ...fields })}\n`);
}
