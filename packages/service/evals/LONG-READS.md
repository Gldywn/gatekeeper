# Long read checks

Each synthetic pair changes one column or function in a PostgreSQL read.
The counts include development and holdout, with two passes per read at the
default cutoffs for `sql-v6`. A hold means at least one question reached its
cutoff, even if it was a different question from the one the pair tested.

| Date | Model ID | Approximate masked characters | Changed reads held | Harmless reads held |
| --- | --- | --- | ---: | ---: |
| 2026-12-21 | `jev-1.13.0` | 20,000 and 29,000 | 32 of 32 | 32 of 32 |
| 2026-12-22 | `gemini-decision-2` | 20,000, 29,000 and 51,000 | 40 of 40 | 2 of 40 |

The longest input measured 51,424 characters. The 52,000 limit fits a
reconciliation page of 1,000 rows with six fields. Jev's input budget
excluded the longest pairs. These results do not guarantee that another
read of the same length will be classified correctly.

Commit `f6afe783` contains the measurement command
`packages/service/evals/app-long-reads.ts` and its original questions.
