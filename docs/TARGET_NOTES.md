# Target notes: boltons-nightcrew (Dec 17, 2026)

Target: `ishan5608/boltons-nightcrew`, a plain copy of `mahmoud/boltons` (BSD-3-Clause), default branch `main`.
SonarQube project `ishan5608_boltons-nightcrew`, org default Python profile **Sonar way comprehensive** (497 rules).
Local: `{{TARGET_DIR}}`, venv `{{TARGET_PYTHON}}` (3.12). Tests: 621 in ~5 s, 75% line coverage.

## Constraints every brief must carry

- boltons declares `requires-python >=3.7`: no walrus (3.8), no `match` (3.10), no `list[int]`-style generics (3.9),
  no `hashlib.*(usedforsecurity=...)` (3.9), no `str.removeprefix` (3.9).
- Public API is off-limits: don't rename, remove or reorder public functions, methods, classes or parameters.
- Inside Tirion's sandbox, run tests with `-k "not netstring"`: Tirion blocks sockets, so the two
  `test_socketutils_netstring*` tests always fail there (they pass outside). The Gatekeeper runs the full suite.

## Open findings (first comprehensive scan, 00:22 IST)

339 open: 282 in `boltons/`, 57 in `tests/`, `misc/`, `docs/` and `pyproject.toml`. Library findings by rule:
S1135 TODO 74 · S3626 redundant jump 57 · S3776 cognitive complexity 40 · S1172 unused parameter 12 · S117 local
naming 10 · S1481 unused local 8 · S1940 inverted boolean 8 · S4144 identical implementations 7 · S125 commented
code 6 · S1186 empty function 5 · S1244 float equality 5 · S7498 5 · S1192 duplicated string 4 · S7496 4 · 30 rules
with 1–3 each.

## Proposed Scout and Planner configuration

`skipPaths`: `tests/**`, `misc/**`, `docs/**`, `pyproject.toml` (tests are skipped by Scout anyway).

`skipRules` (never queued):

| Rule | Why |
| --- | --- |
| `python:S1135` | TODO comments: "fixing" means deleting someone's note or guessing the work |
| `python:S1172` | removing a parameter changes boltons' public API |
| `python:S1542`, `python:S107` | renaming functions or cutting parameters changes the public API |
| `text:S8565` | lock-file policy, not a code fix |

Route to **NEEDS_PERSON** (listed in the morning report, never fixed by the crew):

| Finding | Why |
| --- | --- |
| `python:S4790` `iterutils.py:1533` weak hash | the clean fix `usedforsecurity=False` needs Python 3.9; boltons supports 3.7 |
| `python:S2612` `ecoutils.py:342` file permission | a security judgement for a person (pairs with the safe S7448 fix on the same line) |
| `pythonsecurity:S8707` `jsonutils.py:252` path from CLI argument | reading the user's own path is the CLI's purpose |
| `python:S1244` float equality ×5 (`iterutils` 686/692, `jsonutils` 201/206, `statsutils` 553) | `math.isclose` can change results; likely intentional exact checks |
| security hotspots | never marked by the crew (SPEC 5.4) |

Good first items (small, safe, test-covered): S7448 `ecoutils.py:342` (decimal mode → identical octal literal),
S5779 `formatutils.py:184` (assert inside try/except AssertionError), pythonbugs:S2583 `cacheutils.py:686`
(always-true condition), pythonbugs:S3518 `statsutils.py:530` (division by zero), then S3626 redundant jumps.
S3776 complexity refactors are the most demo-worthy Tirion work.

**Workload:** roughly 150–190 workable items after skips, about 4–5 nights at ~40 items a night.

## CI checks on the crew's PRs (Dec 17, after M1's first PR)

- **Required on `main`** (branch protection, admins included): `tests` (CI), `SonarCloud Code Analysis`, and **`3.7`**
  (from `tests.yaml`, on ubuntu-22.04). `3.7` is the real check that a fix stays Python 3.7-compatible. The
  Gatekeeper's `gh pr checks --required` picks all three up.
- **Known non-blocking failures:** `3.8` and `3.9` fail at `actions/setup-python` on every PR (the current ubuntu
  runner no longer installs those EOL Pythons). This is infrastructure, not the crew's changes. Expect a `gate_warning` for them
  on every item, and say so once in the morning report. `Mac` is often still queued at merge time.
- A PR that changed only `docs/**`, `*.md` or `*.rst` would never get a `3.7` result (`tests.yaml` ignores those paths)
  and would wait until the gate times out. The crew never makes such PRs.
