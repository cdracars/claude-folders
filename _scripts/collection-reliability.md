# Collection receipts and recovery

The baseline at c12a3ec relied on browser UI observation to establish freshness.
A timer message acknowledgement only proved delivery, and a failed library write
could still produce a complete summary. The summary regression was reproduced
before the fix.

Automatic sync now lists all pages. A browser Web Lock prevents concurrent syncs
across Claude tabs and releases when the owning tab exits. Exceptions release
the tab's busy state. This does not lock unrelated extensions or external editors.

The folder writer snapshots account metadata and exported Markdown into private
content-addressed objects under `.collector/objects`. It writes an immutable run
receipt last under `.collector/runs`. Interrupted creates can be resumed; nonempty
conflicting bytes are retained and cause failure. The writer checks account
metadata, complete organization counts, explicit empty source IDs, and readback
hashes. Incomplete runs remain labelled incomplete. Retries of the same snapshot
are idempotent. A new sync after interruption uses a new run ID and reuses objects.

These are **reading-copy snapshots**, not lossless provider archives. Attachments,
project knowledge, raw provider conversation JSON and complete Cowork/Code
enumeration remain unverified. A successful receipt never establishes full backup.
The downstream credential-screening, import, Git push and restore phases remain
separate; this patch does not automatically publish raw objects.

Before activation, exclude `.collector/` from Git in the selected data folder's
owning repository. Preserve private originals outside Git. No new permissions,
authentication route, native helper or network service is introduced.

## Verification

Run `npm test` and `npm run check:code`. The recovery test executes 100 trials,
each injecting one interruption at an actual File System Access fixture operation,
then recreating the JS VM and retrying against the retained bytes. Operation
positions wrap after the fixture's complete operation count. Every trial asserts
that an interruption occurred, every accepted marker references valid immutable
objects, replay changes no bytes or object count, and the original is unchanged.

Additional checks cover partial lists, stale counts, missing IDs, wrong accounts,
conflicting objects, mutual exclusion, and exception recovery. These are simulated
storage interruptions and VM restarts, not physical power-loss tests or 100 live
provider acquisitions. The existing stress tests cover pagination and revisions.

Use the offline consumer gate:

```
node _scripts/verify-collection.cjs <data-folder> <receipt.json> <private-config.json>
```

The private config supplies `accountKey`, `after` (UTC freshness cutoff), and
optionally `requireFullBackup: true`. The latter rejects the current reading-copy
scope. The gate verifies original object hashes, account identity, freshness,
organization counts and represented source IDs independently of the browser UI.
Never infer freshness from the receipt file modification time.

Live acceptance still requires loading the changed extension into the existing
profile, a fresh timer-triggered completion, verified receipt consumption, changed
conversation and project coverage, screened import, private push and fresh restore.
Do not replace an existing nightly workflow's acquisition gate with these tests.
