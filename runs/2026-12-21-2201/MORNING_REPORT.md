# Night Crew morning report · night of Dec 21 to 22
Ran 22:01 to 05:01 (7 h 0 min) · no restarts · spent $7.02 of $40.00 (Tirion's estimate, covered by the Claude plan)

## Headline
44 fixes merged. Open issues 260 → 187. Coverage 88.8% → 88.8%. Gate on main: passed. Of 52 items tried: 8 didn't make it, 0 need a person, 0 still open.

## Merged (44)
| Item | What changed | PR | Tries |
| --- | --- | --- | --- |
| NC-038 | Replaced constructor call with a literal. | [#95](https://github.com/ishan5608/boltons-nightcrew/pull/95) | 1 |
| NC-040 | Removed redundant return statement. | [#96](https://github.com/ishan5608/boltons-nightcrew/pull/96) | 1 |
| NC-013 | Renamed parameter E to conform to naming conventions. | [#97](https://github.com/ishan5608/boltons-nightcrew/pull/97) | 1 |
| NC-042 | Replaced list comprehension with generator. | [#98](https://github.com/ishan5608/boltons-nightcrew/pull/98) | 1 |
| NC-014 | Removed redundant return statement. | [#99](https://github.com/ishan5608/boltons-nightcrew/pull/99) | 1 |
| NC-043 | Handled empty except clause properly. | [#100](https://github.com/ishan5608/boltons-nightcrew/pull/100) | 1 |
| NC-008 | Removed redundant return statement. | [#103](https://github.com/ishan5608/boltons-nightcrew/pull/103) | 1 |
| NC-074 | Replaced unused local variable step with underscore. | [#105](https://github.com/ishan5608/boltons-nightcrew/pull/105) | 1 |
| NC-079 | Replaced constructor call with a literal. | [#106](https://github.com/ishan5608/boltons-nightcrew/pull/106) | 1 |
| NC-095 | Removed redundant return statement. | [#107](https://github.com/ishan5608/boltons-nightcrew/pull/107) | 1 |
| NC-100 | Removed redundant return statement. | [#108](https://github.com/ishan5608/boltons-nightcrew/pull/108) | 1 |
| NC-108 | Removed redundant return statement. | [#110](https://github.com/ishan5608/boltons-nightcrew/pull/110) | 1 |
| NC-113 | Used opposite comparison operator instead. | [#111](https://github.com/ishan5608/boltons-nightcrew/pull/111) | 1 |
| NC-114 | Removed redundant return statement. | [#113](https://github.com/ishan5608/boltons-nightcrew/pull/113) | 1 |
| NC-123 | Removed redundant return statement. | [#114](https://github.com/ishan5608/boltons-nightcrew/pull/114) | 1 |
| NC-003 | Removed redundant return statement. | [#115](https://github.com/ishan5608/boltons-nightcrew/pull/115) | 1 |
| NC-131 | Used opposite comparison operator instead. | [#117](https://github.com/ishan5608/boltons-nightcrew/pull/117) | 1 |
| NC-133 | Replaced list comprehension with generator. | [#118](https://github.com/ishan5608/boltons-nightcrew/pull/118) | 1 |
| NC-134 | Removed redundant return statement. | [#119](https://github.com/ishan5608/boltons-nightcrew/pull/119) | 1 |
| NC-136 | Refactored to use not with startswith. | [#120](https://github.com/ishan5608/boltons-nightcrew/pull/120) | 1 |
| NC-153 | Renamed parameter E to conform to naming conventions. | [#121](https://github.com/ishan5608/boltons-nightcrew/pull/121) | 1 |
| NC-004 | Renamed parameter E to conform to naming conventions. | [#122](https://github.com/ishan5608/boltons-nightcrew/pull/122) | 1 |
| NC-012 | Removed redundant return statement. | [#123](https://github.com/ishan5608/boltons-nightcrew/pull/123) | 1 |
| NC-006 | Removed redundant return statement. | [#124](https://github.com/ishan5608/boltons-nightcrew/pull/124) | 1 |
| NC-028 | Removed redundant return statement. | [#125](https://github.com/ishan5608/boltons-nightcrew/pull/125) | 1 |
| NC-007 | Replaced unused loop index i with underscore. | [#126](https://github.com/ishan5608/boltons-nightcrew/pull/126) | 1 |
| NC-030 | Removed redundant return statement. | [#127](https://github.com/ishan5608/boltons-nightcrew/pull/127) | 1 |
| NC-045 | Unpacked list comprehension expression. | [#128](https://github.com/ishan5608/boltons-nightcrew/pull/128) | 1 |
| NC-055 | Removed redundant return statement. | [#129](https://github.com/ishan5608/boltons-nightcrew/pull/129) | 1 |
| NC-071 | Removed redundant return statement. | [#130](https://github.com/ishan5608/boltons-nightcrew/pull/130) | 1 |
| NC-058 | Replaced loop with yield from statement. | [#131](https://github.com/ishan5608/boltons-nightcrew/pull/131) | 1 |
| NC-081 | Replaced unused local variable count with underscore. | [#132](https://github.com/ishan5608/boltons-nightcrew/pull/132) | 1 |
| NC-059 | Replaced constructor call with a literal. | [#133](https://github.com/ishan5608/boltons-nightcrew/pull/133) | 1 |
| NC-060 | Removed redundant return statement. | [#134](https://github.com/ishan5608/boltons-nightcrew/pull/134) | 1 |
| NC-082 | Used opposite operator not in instead. | [#135](https://github.com/ishan5608/boltons-nightcrew/pull/135) | 1 |
| NC-089 | Removed redundant return statement. | [#136](https://github.com/ishan5608/boltons-nightcrew/pull/136) | 1 |
| NC-085 | Replaced constructor call with a literal. | [#138](https://github.com/ishan5608/boltons-nightcrew/pull/138) | 1 |
| NC-086 | Removed redundant return statement. | [#139](https://github.com/ishan5608/boltons-nightcrew/pull/139) | 1 |
| NC-090 | Combined nested with statements into single statement. | [#140](https://github.com/ishan5608/boltons-nightcrew/pull/140) | 1 |
| NC-117 | Replaced unused local variable bbound with underscore. | [#141](https://github.com/ishan5608/boltons-nightcrew/pull/141) | 1 |
| NC-154 | Replaced loop with yield from statement. | [#142](https://github.com/ishan5608/boltons-nightcrew/pull/142) | 1 |
| NC-118 | Removed redundant return statement. | [#143](https://github.com/ishan5608/boltons-nightcrew/pull/143) | 1 |
| NC-156 | Replaced loop with yield from statement. | [#144](https://github.com/ishan5608/boltons-nightcrew/pull/144) | 1 |
| NC-157 | Replaced loop with yield from statement. | [#145](https://github.com/ishan5608/boltons-nightcrew/pull/145) | 1 |

## Didn't make it (8), and why
| Item | What went wrong | What a person should do |
| --- | --- | --- |
| NC-036 | The diff implements complex conditional logic instead of simply replacing 'not self >= other' with '>' and 'not self <= other' with '<'. | Simplify comparison logic using the requested operator. |
| NC-016 | The diff introduces code that uses the renamed variable f, but previously the parameter F was unused. However, adding loop usage of f changes the behavior of update_extend by processing keyword arguments, which may not have been part of the original brief requirements or could introduce regressions. | Rename parameter F without introducing unrequested logic changes. |
| NC-018 | The agent failed to replace 'not (self == other)' with 'self != other' in the __ne__ method as explicitly requested in the brief, using '(self == other) is False' instead. | Replace negation with inequality operator in __ne__. |
| NC-072 | failed checks: SonarCloud Code Analysis; SonarQube quality gate failed on the PR: new_coverage 73.3 < 80 | Remove return statement while maintaining minimum test coverage. |
| NC-098 | The brief asked to remove the unnecessary list() call around Stats.__dict__.items() in the for loop. The agent also modified the loop body and introduced separate logic for deferred deletions (_calc_names), which was not requested and changes the behavior. | Remove redundant list call without altering loop logic. |
| NC-122 | failed checks: SonarCloud Code Analysis; SonarQube quality gate failed on the PR: new_duplicated_lines_density 6.5 > 3; SonarQube issues: python:S117 at boltons/urlutils.py:1229: Rename this parameter "F" to match the regular expression ^[_a-z][a-z0-9_]*$. / python:S1172 at boltons/urlutils.py:1261: Remove the unused function parameter "F". / python:S117 at boltons/urlutils.py:1261: Rename this parameter "F" to match the regular expression ^[_a-z][a-z0-9_]*$. | Rename parameter without creating duplicate code or unused parameters. |
| NC-128 | The previous attempt failed because the parameter 'F' was flagged as unused when renamed to 'f' without being used, but the diff now loops over 'f' and adds items, making it used. However, 'update_extend' is part of the public API of OrderedMultiDict, and renaming/changing its parameter F (which is part of **kwargs) violates the constraint 'Public API is off-limits: don't rename, remove or reorder public functions, methods, classes or parameters.' (or changes how keyword arguments are named/handled in the public method signature). | Rename parameter while strictly preserving the public API. |
| NC-083 | Tirion finished without changing any file | Remove unused local variable self. |

## Needs a person (0)
Security hotspots and findings that look like false alarms, with reasons. Not marked safe.

## Hour by hour
22h ██████ 6   23h ██████ 6   00h ███████ 7   01h ████████ 8   02h █████████ 9   03h ███████ 7   04h █ 1   05h · 0

## Crew notes
Scout: We mapped out all SonarQube findings across the repository overnight.

Gatekeeper: We merged 44 fixes while enforcing strict coverage and API safety rules.

Builder: We compiled all valid patches cleanly in 420 minutes.

Known: checks 3.8 and 3.9 fail on every PR at `actions/setup-python` because GitHub's runner no longer installs those Pythons (docs/TARGET_NOTES.md). Not caused by the fixes, and not required for merging.

Other non-blocking checks that warned: 3.13, Linux, Windows (58 gate warnings in all).

## Up next tonight
The queue is empty: the Scout looks again when the next run starts.
