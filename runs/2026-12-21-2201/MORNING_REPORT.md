# Night Crew morning report · night of Dec 21 to 22
Ran 22:01 to 05:01 (7 h 0 min) · no restarts · spent $7.02 of $40.00 (Tirion's estimate, covered by the Claude plan) · written again on Dec 22, 11:33 from the same log

## Headline
44 merged (33 confirmed closed by SonarQube, 11 with findings left). 6 more were already fixed by another merge. Open issues 260 → 187. Coverage 88.8% → 88.8%. Gate on main: passed. Of 52 items tried: 8 didn't make it, 0 need a person, 0 still in flight.

[Watch the night](REPLAY.html)

## Crew notes
Scout: 260 open issues at bedtime, 187 at breakfast. Nothing new crept in. From 04:01 on I had nothing left to find, and I kept looking anyway.

Gatekeeper: 14 changes came without the right papers: 5 stopped by SonarQube or a failed check, 9 by the Verifier.

Builder: 9 merges between 02:00 and 03:00. That was my best hour. The cheapest fix cost $0.08, the slowest took 3 min (NC-013).

## Hour by hour
22h ██████ 6   23h ██████ 6   00h ███████ 7   01h ████████ 8   02h █████████ 9   03h ███████ 7   04h █ 1   05h · 0

## Didn't make it (8), and why
| Item | What went wrong | What a person should do |
| --- | --- | --- |
| NC-036 | The Verifier rejected it: The diff implements complex conditional logic instead of simply replacing 'not self >= other' with '>' and 'not self <= other' with '<'. | Tirion's note: "I removed the two inverted comparisons from partial_ordering in boltons/funcutils.py (old lines 233–234), but not the way the brief said to." Compare it with the Verifier's reason in PR [#94](https://github.com/ishan5608/boltons-nightcrew/pull/94) and decide. |
| NC-016 | The Verifier rejected it: The diff introduces code that uses the renamed variable f, but previously the parameter F was unused. | Tirion's note: "I fixed the "unused parameter f" issue (python:S1172) that failed the earlier attempt." Compare it with the Verifier's reason in PR [#101](https://github.com/ishan5608/boltons-nightcrew/pull/101) and decide. |
| NC-018 | The Verifier rejected it: The agent failed to replace 'not (self == other)' with 'self != other' in the \_\_ne\_\_ method as explicitly requested in the brief, using '(self == other) is False' instead. | Tirion's note: "I fixed the inverted check in OrderedMultiDict.\_\_ne\_\_ in boltons/dictutils.py, but not with the exact line the brief asked for. That line would make the method call itself forever." Compare it with the Verifier's reason in PR [#102](https://github.com/ishan5608/boltons-nightcrew/pull/102) and decide. |
| NC-072 | SonarQube said no: tests cover 73.3% of the new code, the gate needs 80%. | See PR [#104](https://github.com/ishan5608/boltons-nightcrew/pull/104). Fix it by hand, or try again: `npm run requeue -- NC-072` |
| NC-098 | The Verifier rejected it: The brief asked to remove the unnecessary list() call around Stats.\_\_dict\_\_.items() in the for loop. | Tirion's note: "The loop in boltons/statsutils.py now runs for attr_name, attr in Stats.\_\_dict\_\_.items(): directly, with no list() wrapper and no _stats_props list comprehension." Compare it with the Verifier's reason in PR [#109](https://github.com/ishan5608/boltons-nightcrew/pull/109) and decide. |
| NC-122 | SonarQube said no: 6.5% of the new code is duplicated, the gate allows 3%, and it has 3 new issues. | See PR [#112](https://github.com/ishan5608/boltons-nightcrew/pull/112). Fix it by hand, or try again: `npm run requeue -- NC-122` |
| NC-128 | The Verifier rejected it: The previous attempt failed because the parameter 'F' was flagged as unused when renamed to 'f' without being used, but the diff now loops over 'f' and adds items, making it used. | Tirion's note: "I fixed the "unused parameter" issue that made the last attempt fail, and the test suite passes." Compare it with the Verifier's reason in PR [#116](https://github.com/ishan5608/boltons-nightcrew/pull/116) and decide. |
| NC-083 | The Verifier rejected it: The brief specifically asked to remove the unused 'self' variable at line 962 within the difference_update method, but the agent changed 'self -= other' to 'operator.isub(self, other) # mutates self… Tirion then stood by its change. | Tirion's note: "I made no new edits this run. The fix for NC-083 is already in HEAD (5cfe0a1), and I think the previous rejection was mistaken." Compare it with the Verifier's reason in PR [#137](https://github.com/ishan5608/boltons-nightcrew/pull/137) and decide. |

## Merged (44)
| Item | What changed | PR | Tries |
| --- | --- | --- | --- |
| NC-038 | Replaced dict() call with dict literal in update_wrapper. | [#95](https://github.com/ishan5608/boltons-nightcrew/pull/95) | 1 |
| NC-040 | Removed redundant trailing return statements in FunctionBuilder. | [#96](https://github.com/ishan5608/boltons-nightcrew/pull/96) | 1 |
| NC-013 | Renamed parameter E to other in OrderedMultiDict.update. | [#97](https://github.com/ishan5608/boltons-nightcrew/pull/97) | 1 |
| NC-042 | Replaced list comprehensions with generator expressions in get_arg_names and remove_arg. | [#98](https://github.com/ishan5608/boltons-nightcrew/pull/98) | 1 |
| NC-014 | Removed redundant return statement at the end of OrderedMultiDict.update. | [#99](https://github.com/ishan5608/boltons-nightcrew/pull/99) | 1 |
| NC-043 | Removed try/except wrapper from FunctionBuilder._compile. | [#100](https://github.com/ishan5608/boltons-nightcrew/pull/100) | 1 |
| NC-008 | Removed redundant trailing return statements in debugutils. | [#103](https://github.com/ishan5608/boltons-nightcrew/pull/103) | 1 |
| NC-074 | Replaced unused step variable with _ in BarrelList.\_\_setitem\_\_. | [#105](https://github.com/ishan5608/boltons-nightcrew/pull/105) | 1 |
| NC-079 | Changed dictionary constructor calls to literals in namedtuple and namedlist. | [#106](https://github.com/ishan5608/boltons-nightcrew/pull/106) | 1 |
| NC-095 | Removed redundant bare return at the end of Stats.clear_cache. | [#107](https://github.com/ishan5608/boltons-nightcrew/pull/107) | 1 |
| NC-100 | Removed redundant bare return at the end of iter_splitlines. | [#108](https://github.com/ishan5608/boltons-nightcrew/pull/108) | 1 |
| NC-108 | Removed redundant trailing return at the end of Table._fill. | [#110](https://github.com/ishan5608/boltons-nightcrew/pull/110) | 1 |
| NC-113 | _DeferredLine.\_\_ne\_\_ now compares directly with !=. | [#111](https://github.com/ishan5608/boltons-nightcrew/pull/111) | 1 |
| NC-114 | Removed redundant bare return statements in ContextualCallpoint. | [#113](https://github.com/ishan5608/boltons-nightcrew/pull/113) | 1 |
| NC-123 | Removed redundant bare return at the end of register_scheme. | [#114](https://github.com/ishan5608/boltons-nightcrew/pull/114) | 1 |
| NC-003 | Removed redundant return statements in cacheutils. | [#115](https://github.com/ishan5608/boltons-nightcrew/pull/115) | 1 |
| NC-131 | Changed URL.\_\_eq\_\_ to use != operator. | [#117](https://github.com/ishan5608/boltons-nightcrew/pull/117) | 1 |
| NC-133 | Removed square brackets inside tuple calls in URL.\_\_init\_\_ and path setter. | [#118](https://github.com/ishan5608/boltons-nightcrew/pull/118) | 1 |
| NC-134 | Removed redundant return statements in path setter and normalize. | [#119](https://github.com/ishan5608/boltons-nightcrew/pull/119) | 1 |
| NC-136 | Swapped string-slicing checks for startswith calls in URL.to_text. | [#120](https://github.com/ishan5608/boltons-nightcrew/pull/120) | 1 |
| NC-153 | Renamed parameter E to e in _update_from_omd. | [#121](https://github.com/ishan5608/boltons-nightcrew/pull/121) | 1 |
| NC-004 | Renamed parameter E to other_map in LRI.update. | [#122](https://github.com/ishan5608/boltons-nightcrew/pull/122) | 1 |
| NC-012 | Removed redundant return at the end of deprecate_module_member. | [#123](https://github.com/ishan5608/boltons-nightcrew/pull/123) | 1 |
| NC-006 | Removed redundant return at the end of ThresholdCounter.add. | [#124](https://github.com/ishan5608/boltons-nightcrew/pull/124) | 1 |
| NC-028 | Removed redundant trailing return statements in fileutils. | [#125](https://github.com/ishan5608/boltons-nightcrew/pull/125) | 1 |
| NC-007 | Replaced unused loop index i with _ in ThresholdCounter.update. | [#126](https://github.com/ishan5608/boltons-nightcrew/pull/126) | 1 |
| NC-030 | Removed redundant trailing return from functions in fileutils. | [#127](https://github.com/ishan5608/boltons-nightcrew/pull/127) | 1 |
| NC-045 | Changed list comprehensions to generator expressions in MultiFileReader.\_\_init\_\_. | [#128](https://github.com/ishan5608/boltons-nightcrew/pull/128) | 1 |
| NC-055 | Removed redundant return at the end of GUIDerator.reseed. | [#129](https://github.com/ishan5608/boltons-nightcrew/pull/129) | 1 |
| NC-071 | Removed redundant trailing return at line 302 of _main. | [#130](https://github.com/ishan5608/boltons-nightcrew/pull/130) | 1 |
| NC-058 | Replaced loop with yield from statement in lstrip_iter. | [#131](https://github.com/ishan5608/boltons-nightcrew/pull/131) | 1 |
| NC-081 | Replaced unused local variable count with _ in _cull. | [#132](https://github.com/ishan5608/boltons-nightcrew/pull/132) | 1 |
| NC-059 | Replaced cache = list() with cache = [] in rstrip_iter. | [#133](https://github.com/ishan5608/boltons-nightcrew/pull/133) | 1 |
| NC-060 | Removed redundant trailing return in unique_iter. | [#134](https://github.com/ishan5608/boltons-nightcrew/pull/134) | 1 |
| NC-082 | _ComplementSet.\_\_contains\_\_ now returns item not in self._excluded. | [#135](https://github.com/ishan5608/boltons-nightcrew/pull/135) | 1 |
| NC-089 | Removed redundant trailing return statements in BufferedSocket methods. | [#136](https://github.com/ishan5608/boltons-nightcrew/pull/136) | 1 |
| NC-085 | Replaced self.item_index_map = dict() with self.item_index_map = {} in IndexedSet.\_\_init\_\_. | [#138](https://github.com/ishan5608/boltons-nightcrew/pull/138) | 1 |
| NC-086 | Removed redundant trailing return from iter_intersection and iter_difference. | [#139](https://github.com/ishan5608/boltons-nightcrew/pull/139) | 1 |
| NC-090 | Combined nested with statements into a single with statement in BufferedSocket. | [#140](https://github.com/ishan5608/boltons-nightcrew/pull/140) | 1 |
| NC-117 | Replaced unused bbound with underscore in decimal_relative_time. | [#141](https://github.com/ishan5608/boltons-nightcrew/pull/141) | 1 |
| NC-154 | Replaced directory loop with yield from statement in iter_find_files. | [#142](https://github.com/ishan5608/boltons-nightcrew/pull/142) | 1 |
| NC-118 | Removed redundant trailing return at the end of daterange. | [#143](https://github.com/ishan5608/boltons-nightcrew/pull/143) | 1 |
| NC-156 | Replaced for loop with yield from statement in split_iter. | [#144](https://github.com/ishan5608/boltons-nightcrew/pull/144) | 1 |
| NC-157 | Replaced for loop with yield from statement in _reverse_raw_lines. | [#145](https://github.com/ishan5608/boltons-nightcrew/pull/145) | 1 |

## Up next tonight
The queue is empty: the Scout looks again when the next run starts.

## Small print
Known: checks 3.8 and 3.9 fail on every PR at `actions/setup-python` because GitHub's runner no longer installs those Pythons (docs/TARGET_NOTES.md). Not caused by the fixes, and not required for merging.

Other non-blocking checks that warned: 3.13, Linux, Windows (58 gate warnings in all).
