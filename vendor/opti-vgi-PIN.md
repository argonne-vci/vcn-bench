# Opti-VGI: vendored fork

`vendor/opti-vgi/` is not a submodule. It holds 83 plain files tracked in this
repo, and it carries local patches that the 1000-VCN demo depends on.

We converted it from a submodule to a vendored directory in `e73daad`
(2026-06-29). The submodule pin pointed at `github.com/argonne-vci/Opti-VGI`,
which we cannot push to. A fresh EC2 clone with `--recurse-submodules` fetched
an *unpatched* Opti-VGI, and the demo lost its SCP batching with no error to
flag it.

**Upstream fork point:** `dad674ac73a92526f3bf16d4389f2273ff038dc8` (2026-04-02,
`chore: bump version to 0.2.0 in pyproject.toml`), from
`https://github.com/argonne-vci/Opti-VGI.git`.

> This file records the fork-point SHA, matching the old gitlink at `8fb2163`.
> The upstream objects are not in this repo: `git cat-file -t dad674ac` fails,
> and you cannot `git diff dad674ac` locally. To see the delta, add the
> upstream as a remote and fetch it first (see "Comparing against upstream").

## Local patches: do not revert these

These patches live in the vendored tree on purpose. Reverting any of them
regresses 1000-VCN curtailment.

| Area | Change | Commit |
|---|---|---|
| `citrineos.py` | Batched SCP sends (`SCP_BATCH_SIZE=50`, `SCP_BATCH_DELAY_S=0.1`) | `e73daad` |
| `graphql_queries.py` | `BULK_CONNECTOR_STATUS_QUERY` | `e73daad` |
| `threads.py` | SCM worker event-queue debounce | `e73daad` |
| translation layer | UL 3141 §7.1.2(f) two-layer SCP | `d4216b9` |
| BootNotification | Send `TxDefaultProfile` per-station | `ee4e5a0` |
| transactions | Send `TxDefaultProfile` on first active transaction, not at startup | `f63ef54` |
| demo stability | Three fixes for the 1000-VCN run | `ccc4ea6` |
| `get_evs()` | Drop the StatusNotification filter | `542e73e` |
| Hasura | Drop the MeterValues subquery, raise timeout to 30 s | `7e27540` |

Full list at any time:

```bash
git log --oneline e73daad..HEAD -- vendor/
```

## What is allowed inside `vendor/opti-vgi/`

You can edit upstream source in place; every fix above shipped this way. Keep
changes minimal and commit them with a `(opti-vgi)` scope so they stay
greppable for a future upstream sync.

Still do not:

- Commit a generated `.env`. Use `vendor/opti-vgi/examples/citrineos/example.env`
  as the reference; the real one is gitignored.

## Comparing against upstream

```bash
git remote add opti-vgi-upstream https://github.com/argonne-vci/Opti-VGI.git
git fetch opti-vgi-upstream
git diff dad674ac73a92526f3bf16d4389f2273ff038dc8 HEAD -- vendor/opti-vgi
```

## Syncing to a newer upstream

There is no `git submodule update` path anymore. The sync is a manual merge:

1. Fetch upstream as above and diff the two trees.
2. Re-apply each local patch in the table onto the new files, or confirm
   upstream has absorbed it.
3. Update the fork-point SHA and date at the top of this file.
4. Re-run the EC2 stack and a curtailment scenario before trusting it. The
   patches exist because the unpatched code failed at 1000 VCNs.

---

*Rewritten 2026-09-15 (F030). The previous version described a submodule that
had not existed for three months, gave a `git -C vendor/opti-vgi fetch` bump
procedure that cannot run, and told contributors "Do NOT modify any upstream
source file in place." Following that during a sync would have reverted all
nine patches above.*
