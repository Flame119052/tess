import { assert, describe, it } from "vite-plus/test";

import { migrateTessLocalStorage } from "./tessLocalStorageMigration";

function memoryStorage(initial: Record<string, string>): Storage {
  const items = new Map(Object.entries(initial));
  return {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (index) => [...items.keys()][index] ?? null,
    removeItem: (key) => void items.delete(key),
    setItem: (key, value) => void items.set(key, value),
  };
}

describe("migrateTessLocalStorage", () => {
  it("copies legacy t3code keys to tess keys without removing the rollback copy", () => {
    const storage = memoryStorage({
      "t3code:theme": "dark",
      "t3code:github-routing:env-1": "thread-1",
      unrelated: "kept",
    });

    migrateTessLocalStorage(storage);

    assert.equal(storage.getItem("tess:theme"), "dark");
    assert.equal(storage.getItem("tess:github-routing:env-1"), "thread-1");
    assert.equal(storage.getItem("t3code:theme"), "dark");
    assert.equal(storage.getItem("unrelated"), "kept");
    assert.equal(storage.getItem("tess:unrelated"), null);
  });

  it("keeps an existing tess value when both spellings are present", () => {
    const storage = memoryStorage({
      "t3code:theme": "dark",
      "tess:theme": "light",
    });

    migrateTessLocalStorage(storage);

    assert.equal(storage.getItem("tess:theme"), "light");
  });
});
