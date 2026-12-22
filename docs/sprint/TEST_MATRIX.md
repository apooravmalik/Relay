# Test matrix

Environment values: fixture, local, disposable SSH, live guest, browser-emulated, physical phone.

| Case ID | Milestone | Environment | Command | Result | Artifact | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| BASE-NPM | M0 | local | `npm test` | PASS | - | 153 tests, 152 pass, 0 fail, 1 skipped (d917532). |
| BASE-PY | M0 | local | `python3 -m unittest discover -s relay_lib -p 'test_*.py'` | PASS | - | 146 tests OK (2 skipped), 327 s (d917532). |
| BASE-CLI | M0 | local | `bash scripts/check-cli-package.sh` | PASS | - | Passed (d917532). |
| M1-INC1 | M1 | TBD | - | NOT_RUN | - | Missing alias. |
| M1-INC2 | M1 | TBD | - | NOT_RUN | - | Unpaired push. |
| M1-INC3 | M1 | TBD | - | NOT_RUN | - | Secrets consent. |
| M1-INC4 | M1 | TBD | - | NOT_RUN | - | EMFILE fence. |
| M1-INC5 | M1 | TBD | - | NOT_RUN | - | Commit approval. |
| M1-INC6 | M1 | TBD | - | NOT_RUN | - | Stale helper. |
| M1-PROG | M1 | TBD | - | NOT_RUN | - | Progress/heartbeat. |
