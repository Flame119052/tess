import { HashChainLedger, sha256 } from "../ledger/HashChainLedger.ts";
import { redact } from "../memory/redact.ts";
import type { TessDatabase } from "../storage/TessDatabase.ts";

export interface OwnerProfile {
  readonly preferredAnswerLength: "short" | "balanced" | "detailed" | null;
  readonly tone: string | null;
  readonly names: Readonly<Record<string, string>>;
  readonly vocabulary: ReadonlyArray<string>;
  readonly likes: ReadonlyArray<string>;
  readonly dislikes: ReadonlyArray<string>;
}

export interface StoredOwnerProfile {
  readonly profile: OwnerProfile;
  readonly revision: number;
  readonly updatedAt: number;
}

const emptyProfile: OwnerProfile = {
  preferredAnswerLength: null,
  tone: null,
  names: {},
  vocabulary: [],
  likes: [],
  dislikes: [],
};

const clean = (text: string, max = 160) => redact(text).replace(/\s+/g, " ").trim().slice(0, max);
const cleanList = (values: readonly string[] | undefined) =>
  [
    ...new Set((values ?? []).map((value) => clean(value)).filter((value) => value.length > 0)),
  ].slice(0, 30);
const cleanNames = (names: Readonly<Record<string, string>> | undefined) =>
  Object.fromEntries(
    Object.entries(names ?? {})
      .map(([key, value]) => [clean(key, 80), clean(value, 120)] as const)
      .filter(([key, value]) => key.length > 0 && value.length > 0)
      .slice(0, 50),
  );

export class ProfileStore {
  readonly #db: TessDatabase;
  readonly #ledger: HashChainLedger;
  readonly #now: () => number;

  constructor(db: TessDatabase, now = db.now) {
    this.#db = db;
    this.#now = now;
    this.#ledger = new HashChainLedger(db);
    db.transaction(() => {
      if (!db.sql.prepare("SELECT 1 FROM owner_profile WHERE singleton=1").get()) {
        const body = JSON.stringify(emptyProfile);
        db.sql.prepare("INSERT INTO owner_profile VALUES(1,?,1,?)").run(body, this.#now());
        this.#ledger.append("profile_reset", sha256(body));
      }
    });
  }

  current(): StoredOwnerProfile {
    const row = this.#db.sql
      .prepare("SELECT body,revision,updated FROM owner_profile WHERE singleton=1")
      .get();
    if (!row) throw new Error("Missing owner profile.");
    return {
      profile: { ...emptyProfile, ...(JSON.parse(String(row.body)) as Partial<OwnerProfile>) },
      revision: Number(row.revision),
      updatedAt: Number(row.updated),
    };
  }

  update(patch: Partial<OwnerProfile>): StoredOwnerProfile {
    return this.#db.transaction(() => {
      const current = this.current();
      const profile: OwnerProfile = {
        preferredAnswerLength:
          patch.preferredAnswerLength === undefined
            ? current.profile.preferredAnswerLength
            : patch.preferredAnswerLength,
        tone:
          patch.tone === undefined
            ? current.profile.tone
            : patch.tone === null
              ? null
              : clean(patch.tone, 80) || null,
        names: { ...current.profile.names, ...cleanNames(patch.names) },
        vocabulary: cleanList([...current.profile.vocabulary, ...(patch.vocabulary ?? [])]),
        likes: cleanList([...current.profile.likes, ...(patch.likes ?? [])]),
        dislikes: cleanList([...current.profile.dislikes, ...(patch.dislikes ?? [])]),
      };
      const updatedAt = this.#now();
      const body = JSON.stringify(profile);
      this.#db.sql
        .prepare("UPDATE owner_profile SET body=?,revision=revision+1,updated=? WHERE singleton=1")
        .run(body, updatedAt);
      this.#ledger.append("profile_update", sha256(body));
      return { profile, revision: current.revision + 1, updatedAt };
    });
  }

  replace(profile: OwnerProfile): StoredOwnerProfile {
    return this.#db.transaction(() => {
      const current = this.current();
      const cleaned: OwnerProfile = {
        preferredAnswerLength: profile.preferredAnswerLength,
        tone: profile.tone === null ? null : clean(profile.tone, 80) || null,
        names: cleanNames(profile.names),
        vocabulary: cleanList(profile.vocabulary),
        likes: cleanList(profile.likes),
        dislikes: cleanList(profile.dislikes),
      };
      const updatedAt = this.#now();
      const body = JSON.stringify(cleaned);
      this.#db.sql
        .prepare("UPDATE owner_profile SET body=?,revision=revision+1,updated=? WHERE singleton=1")
        .run(body, updatedAt);
      this.#ledger.append("profile_update", sha256(body));
      return { profile: cleaned, revision: current.revision + 1, updatedAt };
    });
  }

  reset(): StoredOwnerProfile {
    return this.#db.transaction(() => {
      const current = this.current();
      const updatedAt = this.#now();
      const body = JSON.stringify(emptyProfile);
      this.#db.sql
        .prepare("UPDATE owner_profile SET body=?,revision=revision+1,updated=? WHERE singleton=1")
        .run(body, updatedAt);
      this.#ledger.append("profile_reset", sha256(body));
      return { profile: emptyProfile, revision: current.revision + 1, updatedAt };
    });
  }
}
