# Browser-independent collector (experimental)

Node 24 runs collection, verification and restoration without a browser process,
extension, desktop session, profile access or Playwright. Only Node built-ins are
used by the runner. The existing pure Markdown converters are evaluated in an
isolated context; browser and network functions from those files are not called.

## Authentication and limits

This is an **unqualified personal-account HTTP adapter**, not a supported
Anthropic personal-history API. A separately supplied Claude `sessionKey` is
required. A one-time browser sign-in may be needed to obtain or renew it. The
runner never opens a browser or reads browser credential stores. An ordinary
Anthropic model API key cannot supply personal chat history.

Credentials go only to HTTPS `claude.ai`; redirects are refused. Expired
authorization, access challenges, unknown schemas, incomplete pagination,
account mismatches and remote edits block completion. There is no challenge
bypass or automatic login. A successful live test is required before scheduling.

Official alternatives: [individual account export](https://support.claude.com/en/articles/9450526-export-your-claude-data)
requires a user-requested export; [Compliance API content access](https://platform.claude.com/docs/en/manage-claude/compliance-api)
requires Enterprise authorization. Neither establishes unattended personal
history access with a normal model API key.

## Run

Keep the private object store **outside Git repositories**. Provision the
credential file through a private secret entry mechanism with access limited to
the backup account. Never put the credential in command arguments, source,
configuration committed to Git, or chat. Replace the placeholders below locally.

```powershell
node _scripts/headless/cli.cjs collect --store PRIVATE_STORE --account EXPECTED_ACCOUNT_ID --credential-file PRIVATE_SECRET_FILE
node _scripts/headless/cli.cjs verify --store PRIVATE_STORE --account EXPECTED_ACCOUNT_ID --run RUN_ID --after ISO_FRESHNESS_CUTOFF
node _scripts/headless/cli.cjs restore --store PRIVATE_STORE --account EXPECTED_ACCOUNT_ID --run RUN_ID --after ISO_FRESHNESS_CUTOFF --destination NEW_PRIVATE_DIRECTORY
```

The caller owns credential file deletion/rotation. `collect` outputs only a run
ID, counts and status. On failure, the CLI prints a neutral message; the private
checkpoint records a neutral reason. Restore creates a new directory exclusively,
copies every referenced original response and derived object, reads them back,
then independently verifies the restored receipt. It never overwrites a vault.

Each run checks `/api/account` against the explicit expected account, compares
chat counts with all paginated IDs in every organization, collects chat trees
and session event pages, and repeats inventory before committing a receipt.
Exact response bytes and derived reading copies use immutable SHA-256 objects.
Record reuse retains references to the original responses. A kernel-owned lock
prevents concurrent writers and releases on process death. Retries resume saved
records; a receipt committed before interruption recovers its original timestamp.
Freshness verification always requires an explicit cutoff; an old recovered run
does not become a fresh acquisition.

This captures chat responses and session events only. Project knowledge files,
attachment bodies, session files, and separate artifact content are **not
covered**. `verify --full-backup true` therefore fails. Raw chat branches and
events are retained even where the readable Markdown selects the current branch
or omits rendering of an event. A verified collection is not a complete account
backup, screened publication, or successful Git sync.

No schedule, vault importer or automatic Git publisher is activated by these
commands. Live acceptance and coverage reconciliation must precede that cutover.
Original objects may contain credentials embedded in historical conversations;
only separately screened reading copies may enter the private vault repository.

## Verification

```powershell
node --test --test-reporter=dot _scripts/headless/runner.test.cjs
npm test
npm run check:code
```

The 100 recovery scenarios inject write/commit interruptions, network failures,
401/403 responses, wrong accounts, inventory mismatch and concurrent writers.
Blocked attempts count as blocked; restoration of test authorization is explicit.
Additional checks cover actual child-process termination and lock release,
response byte identity, session pagination/reuse, corrupt restore detection,
wrong-account and stale receipts, and refusing an existing restore directory.
These synthetic tests are not 100 successful live collections.
