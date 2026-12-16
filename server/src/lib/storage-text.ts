/** First UTF-16 string PostgreSQL cannot store losslessly, including JSON object keys. */
export function invalidStorageText(value: unknown): { path: string; message: string } | undefined {
  const visited = new WeakSet<object>();
  const unsupported = /[\u0000\uD800-\uDFFF]/u;
  const message = 'Text must not contain a null character or an unpaired Unicode surrogate.';
  function check(input: unknown, path: string): { path: string; message: string } | undefined {
    if (typeof input === 'string') return unsupported.test(input) ? { path, message } : undefined;
    if (input === null || typeof input !== 'object' || visited.has(input)) return undefined;
    visited.add(input);
    for (const [key, field] of Object.entries(input)) {
      if (unsupported.test(key)) return { path, message };
      const failure = check(field, path ? `${path}.${key}` : key);
      if (failure) return failure;
    }
  }
  return check(value, '');
}
