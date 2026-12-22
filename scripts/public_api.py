"""Compare the public API of Python sources, or find which public function's signature a line is in.

Reads one JSON object on stdin and writes one on stdout. Standard library only, Python 3.7+. The sources are parsed with
`ast`, never imported or run. Any error (a syntax error too) goes to stderr with exit code 1.

    {"job": "compare", "files": [{"path": "a.py", "before": "..." or null, "after": "..." or null}]}
        -> {"changes": [{"path": "a.py", "change": "Cls.update(E → other)"}]}
    {"job": "owner", "source": "...", "lines": [287]}
        -> {"owners": [{"line": 287, "function": "Cls.update" or null}]}

Public: no part of the dotted name starts with `_`, except dunder names such as `__init__`.

How `compare` works: `collect` records what each module and class body binds in a `Scope`, `find` looks a name up the way
a caller would (aliases and base classes in the same file included), and `scope_changes` compares the two versions.
"""
import ast
import json
import sys

FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
# Statement lists of compound statements (if, try, with, for, while), and the wrappers that hold more of them.
BLOCKS = ("body", "handlers", "orelse", "finalbody", "cases")
ACCESSORS = ("setter", "deleter", "getter")
# Decorators that turn a method into an attribute (`cachedproperty` is boltons' own).
PROPERTIES = ("property", "cached_property", "cachedproperty")


def is_public(name):
    return not name.startswith("_") or (len(name) > 4 and name.startswith("__") and name.endswith("__"))


def accessor(node):
    """` setter` for `@x.setter`, so a property's getter and setter aren't taken for variants of one function."""
    for decorator in node.decorator_list:
        if isinstance(decorator, ast.Attribute) and decorator.attr in ACCESSORS:
            return " " + decorator.attr
    return ""


def last_name(node):
    """`overload` for `overload`, `typing.overload` and `overload(...)`; None for anything else."""
    if isinstance(node, ast.Call):
        node = node.func
    return getattr(node, "attr", getattr(node, "id", None))


def is_decorated(node, names):
    return any(last_name(d) in names for d in node.decorator_list)


def statements(nodes, conditional=False):
    """Yield (statement, is it inside a compound statement); never looks inside a function or class."""
    for node in nodes:
        yield node, conditional
        if isinstance(node, FUNCTIONS + (ast.ClassDef,)):
            continue
        for block in BLOCKS:
            children = getattr(node, block, None)
            if isinstance(children, list):
                yield from statements(children, True)


class Entry:
    """Everything one name is bound to in a scope; several things when `if`/`else` branches differ."""

    def __init__(self):
        self.definitions = []
        self.scope = None  # of a class
        self.aliases = []  # `b` in `a = b`
        self.assigned = False  # to a value this script can't look into
        self.imported = False

    def is_opaque(self):
        return bool(self.assigned or self.imported or self.aliases)

    def is_defined_here(self):
        """False for a name that is only imported: removing an unused import is fine."""
        return bool(self.definitions or self.scope or self.aliases or self.assigned)


class Scope:
    """The names a module body (no parent) or class body binds."""

    def __init__(self, parent=None):
        self.parent = parent
        self.bases = []
        self.entries = {}

    def bind(self, name, conditional):
        """The entry to record a binding in: an unconditional one replaces what the name was bound to before."""
        if name not in self.entries or not conditional:
            self.entries[name] = Entry()
        return self.entries[name]


def collect(nodes, scope, conditional=False):
    """Record in `scope` what the statements bind."""
    for node, nested in statements(nodes, conditional):
        if isinstance(node, FUNCTIONS):
            bind_function(node, scope, nested)
        elif isinstance(node, ast.ClassDef):
            bind_class(node, scope, nested)
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            bind_imports(node, scope, nested)
        elif isinstance(node, (ast.Assign, ast.AnnAssign)):
            bind_targets(node, scope, nested)
        elif isinstance(node, ast.Delete) and not nested:
            # After a conditional `del` the name may still be there, so it stays public.
            unbind(node, scope)
    return scope


def bind_imports(node, scope, conditional):
    for alias in node.names:
        scope.bind((alias.asname or alias.name).split(".")[0], conditional).imported = True


def bind_targets(node, scope, conditional):
    if node.value is None:
        return  # `x: int` binds nothing.
    for target in getattr(node, "targets", None) or [node.target]:
        bind_target(target, node.value, scope, conditional)


def unbind(node, scope):
    for target in node.targets:
        scope.entries.pop(getattr(target, "id", None), None)


def bind_function(node, scope, conditional):
    if is_decorated(node, ("overload",)):
        return  # A type-checking stub: the implementation that follows is the function.
    is_method = scope.parent is not None and not is_decorated(node, ("staticmethod",))
    definition = Definition(
        Signature(node.args, is_method), is_decorated(node, PROPERTIES), isinstance(node, ast.AsyncFunctionDef)
    )
    scope.bind(node.name + accessor(node), conditional).definitions.append(definition)


def bind_class(node, scope, conditional):
    entry = scope.bind(node.name, conditional)
    merging = entry.scope is not None
    if not merging:
        entry.scope = Scope(scope)
    # `Base` and `Base[T]`; a base from another module can't be looked into.
    bases = [b.value if isinstance(b, ast.Subscript) else b for b in node.bases]
    entry.scope.bases.extend(b.id for b in bases if isinstance(b, ast.Name))
    collect(node.body, entry.scope, merging)


def bind_target(target, value, scope, conditional):
    if isinstance(target, ast.Name):
        bind_value(target.id, value, scope, conditional)
        return
    for node in ast.walk(target):
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
            scope.bind(node.id, conditional).assigned = True


def bind_value(name, value, scope, conditional):
    """`name = value`: an alias, a `property(...)`, or a value this script can't look into."""
    if isinstance(value, ast.Call) and last_name(value) in PROPERTIES:
        entry = scope.bind(name, conditional)
        entry.definitions.append(Definition(None, is_property=True))
        entry.assigned = True
    elif isinstance(value, ast.Name) and value.id != name:
        scope.bind(name, conditional).aliases.append(value.id)
    else:
        # `f = wrap(f)` keeps the definition of `f`.
        wraps = any(isinstance(n, ast.Name) and n.id == name for n in ast.walk(value))
        scope.bind(name, conditional or wraps).assigned = True


def resolve(scope, name, seen=()):
    """The entry of `name` in `scope` with aliases of names in the same scope followed."""
    entry = scope.entries[name]
    out = Entry()
    out.definitions = list(entry.definitions)
    out.scope = entry.scope
    out.assigned = entry.assigned or entry.imported
    for target in entry.aliases:
        if target not in scope.entries or target in seen:
            out.assigned = True
            continue
        other = resolve(scope, target, seen + (name,))
        out.definitions += other.definitions
        out.scope = out.scope or other.scope
        out.assigned = out.assigned or other.assigned
    return out


def base_scope(scope, base):
    """The scope of the class `base` names, seen from the class `scope`; None when it isn't in this file."""
    place = scope.parent
    while place is not None and base not in place.entries:
        place = place.parent
    return resolve(place, base).scope if place else None


def lineage(scope, seen):
    """Yield `scope` and the scopes of its base classes in the same file."""
    if scope is None or scope in seen:
        return
    seen.append(scope)
    yield scope
    for base in scope.bases:
        yield from lineage(base_scope(scope, base), seen)


def find(scope, name):
    """What `name` gives a caller of `scope`, inherited names included; None when nothing binds it."""
    owner = name.split(" ")[0]
    for place in lineage(scope, []):
        if name in place.entries:
            return resolve(place, name)
        if owner in place.entries:
            # `x setter` where `x` is bound without a decorated setter: `x = property(get, set)` may have one.
            unknown = Entry()
            unknown.assigned = True
            return unknown if place.entries[owner].is_opaque() else None
    return None


def public_functions(nodes, prefix=""):
    """Yield (dotted name, node) for every public function."""
    for node, _ in statements(nodes):
        if isinstance(node, FUNCTIONS) and is_public(node.name):
            yield prefix + node.name + accessor(node), node
        elif isinstance(node, ast.ClassDef) and is_public(node.name):
            yield from public_functions(node.body, prefix + node.name + ".")


class Definition:
    """One way a function is defined. A property has no parameters to compare."""

    def __init__(self, signature, is_property=False, is_async=False):
        self.signature = signature
        self.is_property = is_property
        self.is_async = is_async


class Signature:
    """Parameter names of a function: positional ones in order, keyword-only ones, `*args` and `**kwargs`.

    A method's first parameter (`self`, `cls`) is left out: Python passes it, not the caller.
    """

    def __init__(self, args, is_method=False):
        only = [a.arg for a in getattr(args, "posonlyargs", [])]
        positional = only + [a.arg for a in args.args]
        first = 1 if is_method else 0
        self.positional = positional[first:]
        self.positional_only = set(only[first:])
        self.keyword_only = [a.arg for a in args.kwonlyargs]
        self.vararg = "*" + args.vararg.arg if args.vararg else None
        self.kwarg = "**" + args.kwarg.arg if args.kwarg else None
        self.names = self.positional + self.keyword_only
        self.optional = set(positional[len(positional) - len(args.defaults):])
        self.optional.update(a.arg for a, d in zip(args.kwonlyargs, args.kw_defaults) if d is not None)


def renames(before, after):
    """{old: new}: a parameter that is gone, paired with a new one in the same place."""
    pairs = {}
    for old, new in zip(before.positional, after.positional):
        if old not in after.names and new not in before.names:
            pairs[old] = new
    gone = [n for n in before.keyword_only if n not in after.names]
    added = [n for n in after.keyword_only if n not in before.names]
    pairs.update(zip(gone, added))
    return pairs


def lost_changes(before, after, renamed):
    """Parameters of `before` that callers can no longer pass as they did."""
    out = []
    for name in before.names:
        if name in renamed:
            out.append("{} → {}".format(name, renamed[name]))
        elif name not in after.names:
            out.append("{} removed".format(name))
        elif name in before.optional and name not in after.optional:
            out.append("{} lost its default".format(name))
        elif name in before.positional and name not in after.positional:
            out.append("{} became keyword-only".format(name))
        elif name in after.positional_only and name not in before.positional_only:
            out.append("{} became positional-only".format(name))
    return out


def added_changes(before, after, renamed):
    """New parameters that aren't optional ones at the end."""
    out = []
    known = set(before.names) | set(renamed.values())
    out.extend("{} is new and required".format(n) for n in after.names if n not in known and n not in after.optional)
    old_places = set(before.positional) | set(renamed.values())
    kept = [i for i, n in enumerate(after.positional) if n in old_places]
    end = len(after.positional) if before.vararg else max(kept, default=-1)
    for name in after.positional[:end]:
        if name not in old_places and (name in after.optional or name in known):
            out.append("{} is new and not at the end".format(name))
    return out


def order_changes(before, after):
    old = [n for n in before.positional if n in after.positional]
    new = [n for n in after.positional if n in before.positional]
    return [] if old == new else ["reordered: {} → {}".format(", ".join(old), ", ".join(new))]


def star_changes(before, after):
    pairs = ((before.vararg, after.vararg, "*args"), (before.kwarg, after.kwarg, "**kwargs"))
    return ["{} → {}".format(old or "no " + kind, new or "no " + kind) for old, new, kind in pairs if old != new]


def signature_changes(before, after):
    renamed = renames(before, after)
    return (
        lost_changes(before, after, renamed)
        + added_changes(before, after, renamed)
        + order_changes(before, after)
        + star_changes(before, after)
    )


def definition_changes(before, after):
    if before.is_property != after.is_property:
        return ["gained @property" if after.is_property else "lost @property"]
    if before.is_property:
        return []
    kinds = ["async def" if d.is_async else "def" for d in (before, after)]
    changed = [] if kinds[0] == kinds[1] else [" → ".join(kinds)]
    return changed + signature_changes(before.signature, after.signature)


def variant_changes(before, after):
    """Compare a name's definitions as sets: each one, old or new, needs a compatible one on the other side."""
    old = [b for b in before if all(definition_changes(b, a) for a in after)]
    new = [a for a in after if all(definition_changes(b, a) for b in before)]
    # Describe an unmatched definition against the closest unmatched one, if there is any.
    pairs = [min((definition_changes(b, a) for a in new or after), key=len) for b in old]
    pairs += [min((definition_changes(b, a) for b in old or before), key=len) for a in new]
    out = []
    for changes in pairs:
        text = ", ".join(changes)
        if text and text not in out:
            out.append(text)
    return out


def parse(source, path):
    try:
        return ast.parse(source.lstrip("\ufeff"))
    except (SyntaxError, ValueError, RecursionError) as err:
        raise ValueError("{}: {}: {}".format(path, type(err).__name__, err))


def entry_changes(name, before, after):
    """Changes of the name itself, not of a class's members. `after` is None when nothing binds the name any more."""
    if after is None:
        return ["{} removed".format(name)]
    if before.scope and not after.scope and not after.assigned:
        return ["{} is no longer a class".format(name)]
    if before.definitions and not after.definitions and not after.assigned:
        return ["{} is no longer a function".format(name)]
    if not before.definitions or not after.definitions:
        return []
    return ["{}({})".format(name, c) for c in variant_changes(before.definitions, after.definitions)]


def scope_changes(before, after, prefix=""):
    out = []
    for name, entry in before.entries.items():
        if not is_public(name.split(" ")[0]) or not entry.is_defined_here():
            continue
        now = find(after, name)
        out.extend(entry_changes(prefix + name, resolve(before, name), now))
        # An alias of a class (no scope of its own) doesn't list the members' changes a second time.
        if entry.scope and now and now.scope:
            out.extend(scope_changes(entry.scope, now.scope, prefix + name + "."))
    return out


def file_changes(path, before_source, after_source):
    before, after = [
        collect([] if source is None else parse(source, path).body, Scope()) for source in (before_source, after_source)
    ]
    return scope_changes(before, after)


def compare(request):
    changes = []
    for item in request["files"]:
        for change in file_changes(item["path"], item["before"], item["after"]):
            changes.append({"path": item["path"], "change": change})
    return {"changes": changes}


def signature_end(node):
    """Last line on which a part of the signature starts (`end_lineno` needs Python 3.8)."""
    parts = [node.args] + ([node.returns] if node.returns else [])
    lines = [getattr(n, "lineno", 0) for part in parts for n in ast.walk(part)]
    return max([node.lineno] + lines)


def owner(request):
    found = public_functions(parse(request["source"], "source").body)
    spans = [(node.lineno, signature_end(node), name) for name, node in found]
    owners = []
    for line in request["lines"]:
        names = [name for start, end, name in spans if start <= line <= end]
        owners.append({"line": line, "function": names[0] if names else None})
    return {"owners": owners}


JOBS = {"compare": compare, "owner": owner}


def main():
    try:
        request = json.loads(sys.stdin.buffer.read().decode("utf-8"))
        result = JOBS[request["job"]](request)
    except Exception as err:  # Every failure is reported the same way: the caller fails closed.
        sys.stderr.write("{}: {}\n".format(type(err).__name__, err).encode("ascii", "backslashreplace").decode("ascii"))
        return 1
    sys.stdout.write(json.dumps(result) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
