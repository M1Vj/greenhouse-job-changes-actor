# Greenhouse Job Board Changes

A Node 22 batch Actor for authorized job listing comparisons. [Console guide and sample input](.actor/README.md) · [MIT license](LICENSE)

## Local checks

Run `node --test` on Node 22.15 or later. The suite uses only built-in modules, synthetic listings and fake storage. No SDK, credentials or board access are required. CI installs the locked dependencies, checks syntax and types, builds the production image and runs the demo with networking disabled.

- `src/core.mjs` validates snapshots and computes deterministic changes. Only an authorized fetch reads the [Greenhouse Job Board list endpoint](https://docs.greenhouse.io/job-board.html#list-jobs). It refuses redirects, incomplete totals and responses over 4 MiB. Supplied arrays are declarations of completeness.
- `src/run.mjs` writes the dataset, receipt and next baseline before billing. `src/main.mts` binds those operations to the Apify SDK. An input-free local start uses the demo. No application routes, descriptions, browser or proxy are used.
- `recordSha256` hashes the UTF-8 JSON of the normalized record before adding its hash. `receiptSha256` hashes the summary without that field. `comparisonId` hashes the board token concatenated with the prior and current SHA-256 hex digests. Prior missing IDs are part of the prior digest.

## State and failure boundaries

The default store holds `OUTPUT`, `NEXT_BASELINE`, a run checkpoint and, for eligible comparisons, `BILLING`. Run one writer per baseline name. Do not manually edit the checkpoint. A run interruption before checkpoint persistence can repeat dataset rows. Storage errors stop execution. A loss of contact after charging leaves an unresolved attempt, never an automatic second attempt.

The named store `greenhouse-changes-<actor-id>` saves optional baselines under `base-<name>` and billing states under `bill-<comparison-id>`. A named request queue with suffix `-claims` reserves each digest atomically as an already-handled entry. No consumer runs. The [SDK billing key](https://docs.apify.com/sdk/js/docs/concepts/pay-per-event) adds a short-lived safeguard. Keep both named stores. Removing them can remove retry protection. The same comparison stays deduplicated even on a later date. This favors avoiding duplicate charges over collecting a payment after an interrupted reservation.

Paid modes check pricing and budget before fetching or delivering results, including on restart. A failed preflight leaves the named baseline intact. New runs write an unknown receipt to `OUTPUT`, while resumed runs preserve the existing receipt. An ID only present in the outstanding missing list has no retained job details. Named state carries provisional IDs for one additional complete observation. Use manual history for longer tracking.

## Owner setup

1. Create a private batch Actor named `m1vj/greenhouse-job-changes` with limited permissions. Connect version `1.0` to this public repository's `main` branch at the root. Leave automatic latest builds and Standby off.
2. In GitHub Actions secrets add a scoped `APIFY_TOKEN`. After main CI succeeds, run **Deploy Apify batch Actor** on main. Future green main pushes trigger it automatically. The workflow checks GitHub head and CI, builds under `staging`, verifies the exact commit and a nonempty image digest, then sets and verifies `latest`. No secret means no build.
3. In Apify Console configure [pay per event](https://docs.apify.com/actors/monetize/pay-per-event) from [.actor/pay_per_event.json](.actor/pay_per_event.json). This file is a reference, not a live pricing change. Set only `board-comparison` at $0.025. Disable separate platform charges and all automatic events including start and dataset items.
4. Run the demo privately. Check for six rows, a receipt and zero charge. Verify an invalid observation yields one diagnostic and zero charge. Check the Store preview and [publishing terms](https://docs.apify.com/legal/store-publishing-terms-and-conditions), then publish through Console only after owner review.

For a rollback, disable the deploy workflow and retag the previous verified build as latest in Console. For an initial private candidate, keep it private and disable builds. Billing configuration and Store publication are separate owner actions.
