/** Just enough of a browser for the shell page's script: elements, events, timers and storage. */

type Listener = (e: Record<string, unknown>) => void;

export class FakeElement {
  tagName: string;
  className = "";
  value = "";
  selectionStart: number | null = null;
  hidden = false;
  parent: FakeElement | null = null;
  children: FakeElement[] = [];
  attributes: Record<string, string> = {};
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  listeners: Record<string, Listener[]> = {};
  scrolled = 0;
  private ownText = "";

  constructor(tagName = "DIV", private readonly doc?: FakeDocument) {
    this.tagName = tagName.toUpperCase();
  }

  get textContent(): string {
    return this.children.length === 0 ? this.ownText : this.children.map((c) => c.textContent).join("");
  }

  set textContent(text: string) {
    this.children = [];
    this.ownText = text;
  }

  classList = {
    add: (c: string): void => this.setClasses([...this.classes().filter((x) => x !== c), c]),
    remove: (c: string): void => this.setClasses(this.classes().filter((x) => x !== c)),
    toggle: (c: string, on: boolean): void => (on ? this.classList.add(c) : this.classList.remove(c)),
    contains: (c: string): boolean => this.classes().includes(c),
  };

  private classes(): string[] {
    return this.className.split(" ").filter((c) => c !== "");
  }

  private setClasses(list: string[]): void {
    this.className = list.join(" ");
  }

  append(...nodes: FakeElement[]): void {
    for (const n of nodes) {
      if (n.parent !== null) n.parent.children = n.parent.children.filter((c) => c !== n);
      n.parent = this;
      this.children.push(n);
    }
  }

  replaceChildren(...nodes: FakeElement[]): void {
    for (const c of this.children) c.parent = null;
    this.children = [];
    this.append(...nodes);
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
    if (name.startsWith("data-")) this.dataset[name.slice(5)] = value;
  }

  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null;
  }

  removeAttribute(name: string): void {
    delete this.attributes[name];
  }

  addEventListener(type: string, fn: Listener): void {
    (this.listeners[type] ??= []).push(fn);
  }

  removeEventListener(type: string, fn: Listener): void {
    this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn);
  }

  /** Call the listeners of this element and its parents, as a bubbling event would. */
  fire(type: string, e: Record<string, unknown> = {}): boolean {
    let prevented = false;
    const event = { target: this, preventDefault: () => (prevented = true), ...e };
    for (const el of this.ancestors()) for (const fn of el.listeners[type] ?? []) fn(event);
    if (this.doc !== undefined) for (const fn of this.doc.listeners[type] ?? []) fn(event);
    return prevented;
  }

  matches(selector: string): boolean {
    if (selector.startsWith("#")) return this.attributes.id === selector.slice(1);
    if (selector.startsWith(".")) return this.classList.contains(selector.slice(1));
    if (selector.startsWith("[")) return this.attributes[selector.slice(1, -1)] !== undefined;
    return this.tagName === selector.toUpperCase();
  }

  closest(selector: string): FakeElement | null {
    return this.ancestors().find((el) => el.matches(selector)) ?? null;
  }

  /** This element, then its parents. */
  ancestors(): FakeElement[] {
    return this.parent === null ? [this] : [this, ...this.parent.ancestors()];
  }

  all(): FakeElement[] {
    return this.children.flatMap((c) => [c, ...c.all()]);
  }

  scrollIntoView(): void {
    this.scrolled++;
  }

  focus(): void {
    if (this.doc !== undefined) this.doc.activeElement = this;
  }

  setSelectionRange(start: number): void {
    this.selectionStart = start;
  }
}

export class FakeDocument {
  listeners: Record<string, Listener[]> = {};
  body: FakeElement;
  documentElement: FakeElement;
  activeElement: FakeElement | null = null;
  private readonly ids = new Map<string, FakeElement>();

  constructor() {
    this.body = new FakeElement("body", this);
    this.documentElement = new FakeElement("html", this);
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  /** An element with an id, in the body. */
  add(id: string, tag = "div", parent: FakeElement = this.body): FakeElement {
    const el = this.createElement(tag);
    el.setAttribute("id", id);
    this.ids.set(id, el);
    parent.append(el);
    return el;
  }

  getElementById(id: string): FakeElement | null {
    const el = this.ids.get(id);
    return el !== undefined && this.attached(el) ? el : null;
  }

  private attached(el: FakeElement): boolean {
    let at: FakeElement | null = el;
    while (at !== null && at !== this.body) at = at.parent;
    return at === this.body;
  }

  /** `.lit` and `#field [data-item]` are all the page asks for. */
  querySelectorAll(selector: string): FakeElement[] {
    const last = selector.split(" ").at(-1) ?? selector;
    return this.body.all().filter((el) => el.matches(last));
  }

  addEventListener(type: string, fn: Listener): void {
    (this.listeners[type] ??= []).push(fn);
  }

  removeEventListener(type: string, fn: Listener): void {
    this.listeners[type] = (this.listeners[type] ?? []).filter((f) => f !== fn);
  }
}

export interface FakeWindowOptions {
  calm?: boolean;
  phone?: boolean;
  storage?: Map<string, string> | null;
}

export class FakeWindow {
  now = 0;
  opened: string[] = [];
  private timers: { id: number; at: number; fn: () => void }[] = [];
  private next = 1;
  localStorage: { getItem(k: string): string | null; setItem(k: string, v: string): void };

  constructor(private readonly opts: FakeWindowOptions = {}) {
    const store = opts.storage === undefined ? new Map<string, string>() : opts.storage;
    this.localStorage = {
      getItem: (k) => {
        if (store === null) throw new Error("no storage");
        return store.get(k) ?? null;
      },
      setItem: (k, v) => void store?.set(k, v),
    };
  }

  matchMedia(query: string): { matches: boolean } {
    return { matches: query.includes("reduce") ? this.opts.calm === true : query.includes("coarse") && this.opts.phone === true };
  }

  setTimeout(fn: () => void, ms: number): number {
    const id = this.next++;
    this.timers.push({ id, at: this.now + ms, fn });
    return id;
  }

  clearTimeout(id: number): void {
    this.timers = this.timers.filter((t) => t.id !== id);
  }

  open(url: string): null {
    this.opened.push(url);
    return null;
  }

  pending(): number {
    return this.timers.length;
  }

  /** Let `ms` pass, running the timers that are due in order. */
  wait(ms: number): void {
    const end = this.now + ms;
    for (;;) {
      const due = this.timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (due === undefined) break;
      this.timers = this.timers.filter((t) => t !== due);
      this.now = due.at;
      due.fn();
    }
    this.now = end;
  }
}
