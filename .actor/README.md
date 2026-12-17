# Greenhouse Job Board Changes — New, Edited and Missing Jobs

See which roles appeared, which fields changed and which jobs disappeared from an authorized Greenhouse careers board. Recruiting operations teams can reconcile their job lists, and analysts can export a change log without comparing spreadsheets by hand.

## Try the sample for $0

Leave **Try the sample** selected and click **Start**. Open **Output → Job changes**. The six fictional rows include a promotion from Engineer to Senior Engineer and a returning Planner. Select **Export** for CSV or JSON. Use JSON to preserve the nested field changes.

## Choose a comparison

- **Compare two snapshots** (`snapshot_diff`) compares the complete arrays you supply. It makes no board requests.
- **Fetch an authorized board** (`authorized_board_fetch`) reads one public jobs list after you affirm permission. Use a saved baseline name for recurring runs. Run one comparison at a time for each name. The first run with a new name compares against an empty board and marks every listing as new.
- **Try the sample** (`synthetic_demo`) uses only built-in data and ignores the other inputs.

| Input | What to enter |
| --- | --- |
| `mode` | One of the three modes above. The sample is preselected. |
| `boardToken` | Required outside the sample. Use 1–100 letters, digits, hyphens or underscores, beginning with a letter or digit. |
| `previousJobs` | Complete previous array. Required in snapshot mode. Optional in fetch mode without a saved baseline. |
| `currentJobs` | Complete current array for snapshot mode only. Use `[]` only for a verified empty board. |
| `priorMissingIds` | Optional array of IDs provisionally missing in the last complete observation. |
| `authorizedToAccessBoard` | Set to `true` for a fetch only if you have permission. |
| `baselineKey` | Optional fetch setting. Use 1–64 letters, digits, hyphens or underscores, starting with a letter or digit. Omit both previous jobs and missing IDs when using it. |
| `maxJobs` | Maximum raw entries per snapshot, from 1 to 250. Defaults to 250. |

### Example snapshot input

```json
{
  "mode": "snapshot_diff",
  "boardToken": "example",
  "previousJobs": [{ "id": 12, "title": "Engineer" }],
  "currentJobs": [{ "id": 12, "title": "Senior Engineer" }]
}
```

Each listing needs a positive numeric `id` or `jobId` and a `title`. Optional fields are `location` (text or an object with `name`), `departments` (names or objects with `name`), `updatedAt` (timestamp with time zone) and `absoluteUrl` (public HTTPS listing). The corresponding `updated_at` and `absolute_url` names also work. Supply comparable fields on both sides. The basic jobs feed may omit departments. The Actor keeps matching Greenhouse listing and application links and leaves custom careers links blank.

## Read the results

| Dataset field | Meaning |
| --- | --- |
| `status` | `new`, `changed`, `unchanged`, `provisional_missing` or `confirmed_missing`. A failed observation produces one `unknown` diagnostic instead. |
| `boardToken`, `jobId` | The board and listing ID used for matching. IDs are exported as text. |
| `title`, `location`, `departments`, `updatedAt`, `absoluteUrl` | Normalized listing fields. Missing jobs show the last supplied details when available. |
| `changedFields` | Each edited field maps to its `prior` and `current` values. |
| `reopened` | True if the ID reappeared after a reported absence. |
| `recordSha256` | Fingerprint of the listing. Empty when only a missing ID is known. |
| `reason`, `truncated` | Diagnostic code and incomplete-data flag for unknown results. |

Find the counts, duplicate IDs, snapshot digests, comparison ID and SHA-256 receipt in **Storage → Key-value store → OUTPUT**. Identical duplicates collapse to one row. Conflicting duplicates invalidate the comparison.

## Pricing

| Result | Comparison event price |
| --- | ---: |
| One complete board comparison, even if nothing changed | $0.025 |
| Synthetic demo, invalid input, failed fetch, incomplete feed or other unknown observation | $0 |

The Actor requests one `board-comparison` event per complete comparison. Check Apify for any platform start fee or plan discount. Even in snapshot mode, the Actor keeps a small billing history in its own key-value store and request queue to prevent duplicate charges on retries.

An identical comparison already billed against that history adds no event. If the budget or pricing check fails, look for `budget_or_pricing` in `OUTPUT`. The Actor writes no dataset rows and preserves the saved baseline. A timeout, rejected request, mismatched board, invalid response or over-limit feed also leaves the baseline intact.

## FAQ

**Does missing mean closed?** No. The first complete absence is provisional. A second complete absence confirms only that the ID was absent twice. A listing may return, and the employer may still be hiring.

**How do I carry the result forward?** Reuse the same saved name in fetch mode. For manual comparisons, copy `previousJobs` and `priorMissingIds` from `NEXT_BASELINE` into the next input. Confirmed IDs drop out of that handoff. Keep an ID in your manual history if you need to detect later returns.

**What may I submit?** Only public listing metadata you have permission to use. Never submit applications, personal information, descriptions or credentials. Apify retains run inputs and outputs according to your storage settings. A named baseline saves the normalized current listings and pending missing IDs across runs.

This independent Actor is unaffiliated with Greenhouse.
