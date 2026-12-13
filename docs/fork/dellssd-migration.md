# Retiring the DellSSD sparsebundle dependency

DellSSD is an APFS sparsebundle (`~/.dellssd/share/DellSSD.sparsebundle`) on an SMB share
from the Dell, mounted at `/Volumes/DellSSD`. When the link stalls, disk arbitration wedges
and only a reboot reliably clears it. So nothing active may depend on the image. This page
is the runbook; the measured inventory is
`/Users/krishay/Developer/tess-ops/dellssd-inventory.md` (outside this repo).

## Reopening a project after a remount

macOS can add a numeric suffix to an image’s mount name when a share occupies its old
path. For existing projects, pin the image with the **Volume UUID** from
`diskutil info "/Volumes/Example 1"`. Check the mount and filesystem before using it.
Put the following structure in `~/.t3/volume-relocations.json` on the Mac, replacing the
example values. A server can use a different file via `T3CODE_VOLUME_RELOCATIONS_PATH`.

```json
{
  "version": 1,
  "volumes": [{ "volumeUuid": "11111111-2222-3333-4444-555555555555", "mountNames": ["Example"] }]
}
```

The name covers later numeric suffixes. Tess asks macOS where the pinned volume is
mounted and checks its device before using it. If the volume is unavailable, remount
the original image before resuming a turn. The stored project and thread paths stay
unchanged. Git worktrees with absolute references may still need separate repair.
If Tess cannot parse the mapping file, it pauses access to paths under `/Volumes`
until you correct it. Internal folders remain available. Check each UUID and make
sure that two disks do not claim the same mount name.
To stop using a mapping, first verify the original mount is back, then remove the
entry or move the file aside if it was the last entry.

## Principles

- One class of files at a time. Copy, verify against a sha256 manifest, prove a test
  restore or a launch from the new location, switch one consumer, then stop and review.
- The original stays until Krish approves retirement of that class. Retention is the
  rollback. Nothing on DellSSD is deleted and the image is not detached without his
  explicit approval.
- Physical free space is measured per filesystem before and after each class, separately
  from logical bytes copied.
- Live databases and build trees never sit on SMB. Finished files and read-mostly
  archives may, over a plain direct-SMB folder mount (no image).

## Measured ground truth (9 Dec 2026)

| Filesystem                                 | Mount                                                                 | Free                     |
| ------------------------------------------ | --------------------------------------------------------------------- | ------------------------ |
| DellSSD image                              | `/Volumes/DellSSD` (200 GiB)                                          | 8.1 GiB                  |
| Dell disk (all SMB shares, one filesystem) | `~/.dellssd/share`, `~/Dell`, `~/Dell Models`, `~/.mounts/dell-vault` | 9.4 GiB, 99%             |
| omarchy root (the Dell itself)             | `/`, `/home`, `/srv/*`                                                | 9.5 GiB, 99%             |
| iMac internal Data                         | `/System/Volumes/Data`                                                | 16 GiB at probe, falling |

The Dell is nearly full, so omarchy is a home only for small worker worktrees. Big things
stay off both the iMac and DellSSD until the Dell has space.

Pointers found (details in the inventory):

- Tess `worktreesDirectory` is unset in both `~/.tess/userdata` and `~/.t3/userdata`
  settings, so new Tess worktrees already land in the local default
  (`~/.tess/worktrees/...`). `previousWorktreesDirectories: ["/Volumes/DellSSD"]` is
  history for cleanup recognition only. Krish applies any settings change himself;
  agents never edit live userdata.
- `docs/fork/README.md` no longer sends manual worktrees to DellSSD.
- The Tess browser binary now resolves from the local Playwright cache
  (`~/Library/Caches/ms-playwright`), not `/Volumes/DellSSD/ms-playwright`.
- Eval and local-model defaults under `evals/tess-mind/` and
  `docs/fork/tess-local-models.md` still name DellSSD paths. They are read-mostly
  model/cache use: move the small embedder/reranker (tens of MB) locally, keep the two
  4B servers (gigabytes) on the Dell Models direct share, and repoint by env var
  (`TESS_EVAL_CACHE`, `T3_TESS_EMBEDDER_DIR`, ...) rather than editing live servers.
- `tess-ship` staging is owned by the ticket-2 helper. On this branch it is not edited.
  Its stage root must end up on local APFS (`TESS_SHIP_STAGE_ROOT` / `~/.tess-ship`);
  the DellSSD `t3code/ship` checkout is an orphaned copy listed for its owner.

## Classes, targets and gates

| Class            | Target                                                                      | Proof before switching                                                                     | Extra gate                                                        |
| ---------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| caches-models    | local APFS scratch; big models on direct SMB `~/Dell Models`                | Rebuild or re-download one artifact; local Chromium `--version` runs                       | Only expired, exported, verified Tess-owned caches may be cleaned |
| install-rollback | local APFS                                                                  | `tess-ship` stage + rollback round-trip from the local stage root (ticket 2)               | Krish sets the stage root for the live app                        |
| finished-files   | direct SMB folder, e.g. `~/Dell/DellSSD-retired/finished-files/`            | One known file matches its sha256 over the direct share                                    | —                                                                 |
| archives         | direct SMB, read-mostly                                                     | Sample restore of one archive verifies                                                     | —                                                                 |
| backup-sets      | dedicated Dell backup target with checksummed snapshots, plus a second copy | Full test restore to a separate destination                                                | Paperclip owner validates the restore route first                 |
| helper-worktrees | each worker's own disk (omarchy native disk via `ssh omarchy`)              | One isolated helper task returns a patch and checks from its local worktree                | Ticket 4 preflight passes live on that worker                     |
| live-state       | local APFS                                                                  | Dev app launches on a copied state dir, then the live app switches in a maintenance window | Krish approval; app closed during the switch                      |

Proof done so far: a finished patch copied from the image to
`~/Dell/DellSSD-retired/finished-files/` matches its source sha256 over direct SMB, and
the live `tess-ui-3176014824ce8c36` worktree copied to
`omarchy:~/Developer/tess-work/dellssd-copies/` verifies file-for-file (33,770 files,
manifests identical except one dangling symlink's error line). Neither switch nor
deletion was performed; both originals are untouched.

## Paperclip restore validation (owner-run, before backup-sets switch)

1. The backup owner confirms no mid-write job and names the latest independently
   restorable copy.
2. Restore that copy to a separate destination (never in place) and verify checksums.
3. Only then may the backup-sets class switch its consumer. The sparsebundle copy is
   retained until the owner confirms retention and rollback are no longer needed.

Paperclip, `paperclip-backups` and `iMac-offload` are not touched by this migration.
Their owners must confirm: no mid-write job, the name and digest of the latest
independently restorable copy, and where the second independent copy lives.

## Cable-loss and reconnect test (maintenance window, Krish present)

1. Fence every writer to DellSSD at its owning control; account for queued deletes,
   which resume when I/O returns.
2. Simulate loss first with the wedge marker (`~/.dellssd/da-wedged`): Tess, local
   staging and rollback must stay usable (`tess-ship status` still answers;
   remote-backed paths refuse).
3. Only with a clean image detach and no outstanding attach may the backing SMB session
   be cycled. Never force-detach for this test.
4. Reconnect, re-verify one known file per already-migrated class against its manifest,
   and confirm the watcher probe clears the marker on its own.

## Retirement

A class retires when Krish approves after its proof above. Until then the sparsebundle
copy is the rollback for that class and stays untouched. The first physical step of any
remaining class is a separate, approved maintenance window.
