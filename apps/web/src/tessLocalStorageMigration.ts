const LEGACY_KEY_PREFIX = "t3code:";
const TESS_KEY_PREFIX = "tess:";

export function migrateTessLocalStorage(storage: Storage): void {
  const writes: Array<readonly [string, string]> = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (!key?.startsWith(LEGACY_KEY_PREFIX)) continue;
    const tessKey = `${TESS_KEY_PREFIX}${key.slice(LEGACY_KEY_PREFIX.length)}`;
    const legacyValue = storage.getItem(key);
    if (legacyValue !== null && storage.getItem(tessKey) === null) {
      writes.push([tessKey, legacyValue]);
    }
  }
  for (const [key, value] of writes) {
    try {
      storage.setItem(key, value);
    } catch {}
  }
}

try {
  migrateTessLocalStorage(window.localStorage);
} catch {}
