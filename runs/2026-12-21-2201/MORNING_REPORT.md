# Night Crew morning report · night of Dec 21 to 22
Ran 22:01 to 05:01 (7 h 0 min) · no restarts · spent $7.02 of $40.00 (Tirion's estimate, covered by the Claude plan) · written again on Dec 23, 03:01 from the same log

## Headline
Good morning. While you slept, the crew merged 44 fixes and took SonarQube from 260 open issues to 187. The gate on main is green.

**Your turn:** 2 merged fixes changed the public API, and 8 items didn't make it. Start with the first table.

Of the merged fixes: 33 confirmed closed by SonarQube, 11 with findings left. 6 more were already fixed by another merge. 52 items tried.

[Watch the night](https://ishan5608.github.io/night-crew/runs/2026-12-21-2201/REPLAY.html) · [Open this report as a page](https://ishan5608.github.io/night-crew/runs/2026-12-21-2201/MORNING_REPORT.html)

## Crew notes
Scout: 260 open issues at bedtime, 187 at breakfast. Nothing new crept in. From 04:01 on I had nothing left to find, and I kept looking anyway.

Gatekeeper: 14 changes came without the right papers: 5 stopped by SonarQube or a failed check, 9 by the Verifier.

Builder: 9 merges between 02:00 and 03:00. That was my best hour. The cheapest fix cost $0.08, the slowest took 3 min (NC-013).

## Look at these first (2)
These passed every test and the SonarQube gate, and were merged. A check of the public API, run when this report was written, says they can break code that uses the library.

| Item | What changed | PR | What a person should do |
| --- | --- | --- | --- |
| NC-013 | In `boltons/dictutils.py`: OrderedMultiDict.update(E → other) | [#97](https://github.com/ishan5608/boltons-nightcrew/pull/97) | Put the old name back, or release it as a breaking change. |
| NC-004 | In `boltons/cacheutils.py`: LRI.update(E → other_map) | [#122](https://github.com/ishan5608/boltons-nightcrew/pull/122) | Put the old name back, or release it as a breaking change. |

## Hour by hour
22h ██████ 6   23h ██████ 6   00h ███████ 7   01h ████████ 8   02h █████████ 9   03h ███████ 7   04h █ 1   05h · 0

## Didn't make it (8), and why
Tirion and the Verifier disagree. One of them is wrong, and the crew didn't guess.

| Item | The Verifier says | Tirion says | PR |
| --- | --- | --- | --- |
| NC-036 | The diff implements complex conditional logic instead of simply replacing 'not self >= other' with '>' and 'not self <= other' with '<'. | I removed the two inverted comparisons from partial_ordering in boltons/funcutils.py (old lines 233–234), but not the way the brief said to. | [#94](https://github.com/ishan5608/boltons-nightcrew/pull/94) |
| NC-016 | The diff introduces code that uses the renamed variable f, but previously the parameter F was unused. | I fixed the "unused parameter f" issue (python:S1172) that failed the earlier attempt. | [#101](https://github.com/ishan5608/boltons-nightcrew/pull/101) |
| NC-018 | The agent failed to replace 'not (self == other)' with 'self != other' in the \_\_ne\_\_ method as explicitly requested in the brief, using '(self == other) is False' instead. | I fixed the inverted check in OrderedMultiDict.\_\_ne\_\_ in boltons/dictutils.py, but not with the exact line the brief asked for. That line would make the method call itself forever. | [#102](https://github.com/ishan5608/boltons-nightcrew/pull/102) |
| NC-098 | The brief asked to remove the unnecessary list() call around Stats.\_\_dict\_\_.items() in the for loop. | The loop in boltons/statsutils.py now runs for attr_name, attr in Stats.\_\_dict\_\_.items(): directly, with no list() wrapper and no _stats_props list comprehension. | [#109](https://github.com/ishan5608/boltons-nightcrew/pull/109) |
| NC-128 | The previous attempt failed because the parameter 'F' was flagged as unused when renamed to 'f' without being used, but the diff now loops over 'f' and adds items, making it used. | I fixed the "unused parameter" issue that made the last attempt fail, and the test suite passes. | [#116](https://github.com/ishan5608/boltons-nightcrew/pull/116) |
| NC-083 | The brief specifically asked to remove the unused 'self' variable at line 962 within the difference_update method, but the agent changed 'self -= other' to 'operator.isub(self, other) # mutates self… | I made no new edits this run. The fix for NC-083 is already in HEAD (5cfe0a1), and I think the previous rejection was mistaken. It then stood by its change. | [#137](https://github.com/ishan5608/boltons-nightcrew/pull/137) |

Read both sides in the PR and decide who is right. If it's the Verifier, there is nothing to do. If it's Tirion, take the change by hand, or give the crew another try: `npm run requeue -- NC-036 NC-016 NC-018 NC-098 NC-128 NC-083`

SonarQube or a check said no.

| Item | What went wrong | What a person should do |
| --- | --- | --- |
| NC-072 | SonarQube said no: tests cover 73.3% of the new code, the gate needs 80%. | See PR [#104](https://github.com/ishan5608/boltons-nightcrew/pull/104). Fix it by hand, or try again: `npm run requeue -- NC-072` |
| NC-122 | SonarQube said no: 6.5% of the new code is duplicated, the gate allows 3%, and it has 3 new issues. | See PR [#112](https://github.com/ishan5608/boltons-nightcrew/pull/112). Fix it by hand, or try again: `npm run requeue -- NC-122` |

## What it fixed, by rule
| Rule | Merged | Didn't make it |
| --- | --- | --- |
| python:S3626 | 20 | 1 |
| python:S1481 | 4 | 1 |
| python:S7498 | 4 | 0 |
| python:S9407 | 4 | 0 |
| python:S117 | 3 | 3 |
| python:S1940 | 3 | 2 |
| python:S7496 | 2 | 0 |
| python:S2737 | 1 | 0 |

and 4 more rules

## Merged (44)

<details>
<summary>All 44 merged fixes</summary>

| Item | What changed | PR | Tries |
| --- | --- | --- | --- |
| NC-038 | Replaced dict() call with a dictionary literal in update_wrapper in boltons/funcutils.py. | [#95](https://github.com/ishan5608/boltons-nightcrew/pull/95) | 1 |
| NC-040 | Removed two redundant trailing return statements in FunctionBuilder.\_\_init\_\_ and remove_arg. | [#96](https://github.com/ishan5608/boltons-nightcrew/pull/96) | 1 |
| NC-013 | Renamed parameter E to other in OrderedMultiDict.update and two helpers. | [#97](https://github.com/ishan5608/boltons-nightcrew/pull/97) | 1 |
| NC-042 | Replaced list comprehensions inside tuple() calls with generator expressions in boltons/funcutils.py. | [#98](https://github.com/ishan5608/boltons-nightcrew/pull/98) | 1 |
| NC-014 | Removed redundant return at end of OrderedMultiDict.update in boltons/dictutils.py. | [#99](https://github.com/ishan5608/boltons-nightcrew/pull/99) | 1 |
| NC-043 | Removed try/except re-raise clause from FunctionBuilder._compile in boltons/funcutils.py. | [#100](https://github.com/ishan5608/boltons-nightcrew/pull/100) | 1 |
| NC-008 | Removed five redundant trailing return statements in boltons/debugutils.py functions. | [#103](https://github.com/ishan5608/boltons-nightcrew/pull/103) | 1 |
| NC-074 | Replaced unused step local variable with _ in BarrelList.\_\_setitem\_\_ in boltons/listutils.py. | [#105](https://github.com/ishan5608/boltons-nightcrew/pull/105) | 1 |
| NC-079 | Replaced dict() calls with dict literals in namedtuple and namedlist in boltons/namedutils.py. | [#106](https://github.com/ishan5608/boltons-nightcrew/pull/106) | 1 |
| NC-095 | Removed redundant bare return at end of Stats.clear_cache in boltons/statsutils.py. | [#107](https://github.com/ishan5608/boltons-nightcrew/pull/107) | 1 |
| NC-100 | Removed redundant bare return at end of iter_splitlines in boltons/strutils.py. | [#108](https://github.com/ishan5608/boltons-nightcrew/pull/108) | 1 |
| NC-108 | Removed redundant trailing return at end of Table._fill in boltons/tableutils.py. | [#110](https://github.com/ishan5608/boltons-nightcrew/pull/110) | 1 |
| NC-113 | Updated _DeferredLine.\_\_ne\_\_ to use standard != operator instead of inverted ==. | [#111](https://github.com/ishan5608/boltons-nightcrew/pull/111) | 1 |
| NC-114 | Removed redundant return statements in ContextualCallpoint context/local helper methods. | [#113](https://github.com/ishan5608/boltons-nightcrew/pull/113) | 1 |
| NC-123 | Removed redundant bare return at end of register_scheme in boltons/urlutils.py. | [#114](https://github.com/ishan5608/boltons-nightcrew/pull/114) | 1 |
| NC-003 | Removed three redundant return statements in _print_ll, \_\_setitem\_\_, update in boltons/cacheutils.py. | [#115](https://github.com/ishan5608/boltons-nightcrew/pull/115) | 1 |
| NC-131 | Replaced negated equality check with != operator in URL.\_\_eq\_\_ in boltons/urlutils.py. | [#117](https://github.com/ishan5608/boltons-nightcrew/pull/117) | 1 |
| NC-133 | Replaced list comprehensions with generator expressions in tuple() in boltons/urlutils.py. | [#118](https://github.com/ishan5608/boltons-nightcrew/pull/118) | 1 |
| NC-134 | Removed redundant return statements from path setter and normalize() in boltons/urlutils.py. | [#119](https://github.com/ishan5608/boltons-nightcrew/pull/119) | 1 |
| NC-136 | Replaced string slice equality checks with startswith calls in URL.to_text. | [#120](https://github.com/ishan5608/boltons-nightcrew/pull/120) | 1 |
| NC-153 | Renamed E parameter to e in _update_from_omd in boltons/urlutils.py. | [#121](https://github.com/ishan5608/boltons-nightcrew/pull/121) | 1 |
| NC-004 | Renamed parameter E to other_map in LRI.update in boltons/cacheutils.py. | [#122](https://github.com/ishan5608/boltons-nightcrew/pull/122) | 1 |
| NC-012 | Removed redundant return statement from deprecate_module_member in boltons/deprutils.py. | [#123](https://github.com/ishan5608/boltons-nightcrew/pull/123) | 1 |
| NC-006 | Removed redundant return statement at end of ThresholdCounter.add in boltons/cacheutils.py. | [#124](https://github.com/ishan5608/boltons-nightcrew/pull/124) | 1 |
| NC-028 | Removed five redundant trailing return statements across functions in boltons/fileutils.py. | [#125](https://github.com/ishan5608/boltons-nightcrew/pull/125) | 1 |
| NC-007 | Replaced unused loop index i with _ in ThresholdCounter.update in boltons/cacheutils.py. | [#126](https://github.com/ishan5608/boltons-nightcrew/pull/126) | 1 |
| NC-030 | Removed redundant trailing returns from six functions in boltons/fileutils.py. | [#127](https://github.com/ishan5608/boltons-nightcrew/pull/127) | 1 |
| NC-045 | Replaced list comprehensions with generator expressions in MultiFileReader.\_\_init\_\_ in boltons/ioutils.py. | [#128](https://github.com/ishan5608/boltons-nightcrew/pull/128) | 1 |
| NC-055 | Removed redundant return statement from GUIDerator.reseed in boltons/iterutils.py. | [#129](https://github.com/ishan5608/boltons-nightcrew/pull/129) | 1 |
| NC-071 | Removed redundant trailing return at end of _main in boltons/jsonutils.py. | [#130](https://github.com/ishan5608/boltons-nightcrew/pull/130) | 1 |
| NC-058 | Replaced loop with yield from iterator in lstrip_iter in boltons/iterutils.py. | [#131](https://github.com/ishan5608/boltons-nightcrew/pull/131) | 1 |
| NC-081 | Replaced unused local variable count with _ in _cull in boltons/queueutils.py. | [#132](https://github.com/ishan5608/boltons-nightcrew/pull/132) | 1 |
| NC-059 | Replaced dict() list call with [] literal in rstrip_iter in boltons/iterutils.py. | [#133](https://github.com/ishan5608/boltons-nightcrew/pull/133) | 1 |
| NC-060 | Removed redundant trailing return statement in unique_iter in boltons/iterutils.py. | [#134](https://github.com/ishan5608/boltons-nightcrew/pull/134) | 1 |
| NC-082 | Replaced inverted in operator check with not in in _ComplementSet.\_\_contains\_\_. | [#135](https://github.com/ishan5608/boltons-nightcrew/pull/135) | 1 |
| NC-089 | Removed four redundant return statements from BufferedSocket methods in boltons/socketutils.py. | [#136](https://github.com/ishan5608/boltons-nightcrew/pull/136) | 1 |
| NC-085 | Replaced dict() constructor call with {} literal in IndexedSet.\_\_init\_\_ in boltons/setutils.py. | [#138](https://github.com/ishan5608/boltons-nightcrew/pull/138) | 1 |
| NC-086 | Removed redundant trailing returns from iter_intersection and iter_difference in boltons/setutils.py. | [#139](https://github.com/ishan5608/boltons-nightcrew/pull/139) | 1 |
| NC-090 | Combined nested with statements into single with statement in BufferedSocket methods. | [#140](https://github.com/ishan5608/boltons-nightcrew/pull/140) | 1 |
| NC-117 | Replaced unused local variable bbound with underscore in decimal_relative_time in boltons/timeutils.py. | [#141](https://github.com/ishan5608/boltons-nightcrew/pull/141) | 1 |
| NC-154 | Replaced directory loop in iter_find_files with yield from in boltons/fileutils.py. | [#142](https://github.com/ishan5608/boltons-nightcrew/pull/142) | 1 |
| NC-118 | Removed redundant trailing return at end of daterange() in boltons/timeutils.py. | [#143](https://github.com/ishan5608/boltons-nightcrew/pull/143) | 1 |
| NC-156 | Replaced for loop with yield from _split_groups in split_iter in boltons/iterutils.py. | [#144](https://github.com/ishan5608/boltons-nightcrew/pull/144) | 1 |
| NC-157 | Replaced for loop with yield from in _reverse_raw_lines in boltons/jsonutils.py. | [#145](https://github.com/ishan5608/boltons-nightcrew/pull/145) | 1 |

</details>

## Up next tonight
The next 10 items in the queue:
- NC-196 · coverage · Raise test coverage of boltons/iterutils.py (82.1%, 110 lines uncovered)
- NC-197 · coverage · Raise test coverage of boltons/listutils.py (83.5%, 46 lines uncovered)
- NC-198 · coverage · Raise test coverage of boltons/socketutils.py (86.1%, 43 lines uncovered)
- NC-199 · coverage · Raise test coverage of boltons/cacheutils.py (92.8%, 29 lines uncovered)
- NC-200 · coverage · Raise test coverage of boltons/fileutils.py (92%, 27 lines uncovered)
- NC-201 · coverage · Raise test coverage of boltons/ecoutils.py (85.9%, 26 lines uncovered)
- NC-202 · coverage · Raise test coverage of boltons/formatutils.py (83.8%, 24 lines uncovered)
- NC-203 · coverage · Raise test coverage of boltons/ioutils.py (93.5%, 22 lines uncovered)
- NC-204 · coverage · Raise test coverage of boltons/queueutils.py (80.2%, 17 lines uncovered)
- NC-205 · coverage · Raise test coverage of boltons/namedutils.py (85.9%, 14 lines uncovered)

## Small print
Known: checks 3.8 and 3.9 fail on every PR at `actions/setup-python` because GitHub's runner no longer installs those Pythons (docs/TARGET_NOTES.md). Not caused by the fixes, and not required for merging.

Other non-blocking checks that warned: 3.13, Linux, Windows (58 gate warnings in all).
