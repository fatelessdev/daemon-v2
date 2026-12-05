/**
 * The guest half of the oracle. It runs before the program, in the same
 * function body, so the program cannot reach any of it through `globalThis`;
 * every global it redefines keeps the worker's attributes for that slot, so
 * the program finds each slot as a real run would. The envelope inlines this
 * file's default export as an expression and calls it with the run's mode
 * and bindings, so nothing here names a guest binding directly.
 *
 * Under the taint valuation, values a tool result could reach carry taint:
 * a function-typed proxy, a string holding a mark, a NaN, or an object in
 * `uncertain` (one whose contents an unknown decided). A write made while
 * control depends on taint is tainted, and code the dry run skipped under a
 * tainted decision taints everything it could have written when the
 * decision closes. Under the real valuation the bindings are the real ones
 * and only the frames differ.
 *
 * @returns {Readonly<Record<string, unknown>>} The frozen api the envelope calls into.
 */
export default function dryRunPrelude(
  valuation,
  oracleHost,
  exitHost,
  realTools,
  realScriptTools,
  realInputs,
  complete,
  toolPaths,
  callees,
  taskPaths,
  wire,
  renderable
) {
  'use strict';
  // The worker's oracle op, which the envelope passed in; once the global
  // is gone no program code can reach it.
  delete globalThis.__script_oracle;
  /** What the host agrees on: the enum members it validates, how many calls it dispatches at once, the worker's text for a missing binding, and the kernel's limits on calls in flight. */
  const {
    status: ST,
    valuation: V,
    dispatchSlots,
    unknownBinding,
    rendered,
    limits,
  } = wire;
  /** Whether values a result could reach are tracked, the recorder stands in for the bindings, and the globals are locked; the Real valuation runs over the real bindings. */
  const tainting = valuation === V.Taint;
  const MARK = '\u0000';
  // The program may replace any builtin it reaches. Whatever the prelude
  // runs once the program has started keeps the originals, taken before the
  // program runs: it walks arrays by index rather than an iterator, keeps
  // its own arrays off Array.prototype, and reads its sets through pinned
  // methods, so none of the program runs inside its bookkeeping.
  const encode = JSON.stringify;
  const {
    apply,
    construct,
    ownKeys,
    defineProperty: defineIfAble,
    deleteProperty,
    get: getProperty,
    has: hasProperty,
    set: setProperty,
    setPrototypeOf: reflectSetPrototypeOf,
    getPrototypeOf: reflectGetPrototypeOf,
    getOwnPropertyDescriptor: reflectGetOwnPropertyDescriptor,
    isExtensible,
    preventExtensions,
  } = Reflect;
  const {
    keys: objectKeys,
    getOwnPropertyDescriptor,
    getPrototypeOf,
    defineProperty,
    hasOwn,
    create: objectCreate,
    setPrototypeOf,
    is: sameValue,
  } = Object;
  const OBJECT_PROTOTYPE = Object.prototype;
  const ARRAY_PROTOTYPE = Array.prototype;
  const { isArray, from: arrayFrom } = Array;
  const {
    toPrimitive: TO_PRIMITIVE,
    iterator: ITERATOR,
    asyncIterator: ASYNC_ITERATOR,
    hasInstance: HAS_INSTANCE,
    toStringTag: TO_STRING_TAG,
  } = Symbol;
  const RealObject = Object;
  const RealNumber = Number;
  const RealBoolean = Boolean;
  const RealTypeError = TypeError;
  const RealPromise = Promise;
  const promiseResolve = Promise.resolve;
  const RealProxy = Proxy;
  const uncurry =
    (fn) =>
    (self, ...args) =>
      apply(fn, self, args);
  const includes = uncurry(String.prototype.includes);
  const isWellFormed = uncurry(String.prototype.isWellFormed);
  const slice = uncurry(String.prototype.slice);
  const split = uncurry(String.prototype.split);
  const charCodeAt = uncurry(String.prototype.charCodeAt);
  /** The UTF-8 bytes of a JSON text, as the worker counts them: a surrogate pair's two units are four. */
  const utf8Length = (text) => {
    let bytes = 0;
    for (let i = 0; i < text.length; i++) {
      const unit = charCodeAt(text, i);
      bytes +=
        unit < 0x80
          ? 1
          : unit < 0x800 || (unit >= 0xd800 && unit < 0xe000)
            ? 2
            : 3;
    }
    return bytes;
  };
  const join = uncurry(Array.prototype.join);
  const RealJSON = JSON;
  const sourceOf = uncurry(Function.prototype.toString);
  /** How the source of a built-in ends, which no source text can end with: `[native code]` is not an expression. */
  const NATIVE_BODY = '{ [native code] }';
  const MAP_PROTOTYPE = Map.prototype;
  const SET_PROTOTYPE = Set.prototype;
  const GENERATOR_PROTOTYPE = getPrototypeOf(function* () {}).prototype;
  const generatorNext = GENERATOR_PROTOTYPE.next;
  const generatorReturn = GENERATOR_PROTOTYPE.return;
  /** An iterable a combinator steps through the original generator methods, whatever the program put on the iterator prototypes. */
  const pinnedIterable = (generator) => ({
    __proto__: null,
    [ITERATOR]: () => ({
      __proto__: null,
      next: (value) => apply(generatorNext, generator, [value]),
      return: (value) => apply(generatorReturn, generator, [value]),
    }),
  });
  const mapForEach = uncurry(MAP_PROTOTYPE.forEach);
  const setForEach = uncurry(SET_PROTOTYPE.forEach);
  /**
   * An array of the prelude's own. With no prototype, nothing the program
   * puts on Array.prototype (an index setter, a `constructor`) reaches what
   * the prelude writes to it; `push` and `sliceArray` take only these.
   */
  const list = () => setPrototypeOf([], null);
  const push = uncurry(Array.prototype.push);
  const removeAt = (array, index) => {
    for (let i = index + 1; i < array.length; i++) array[i - 1] = array[i];
    array.length--;
  };
  /** The elements from `start` up to `end`, in a list. */
  const sliceArray = (array, start = 0, end = array.length) => {
    const out = list();
    for (let i = start; i < end; i++) push(out, array[i]);
    return out;
  };
  /** A collection class whose methods are the originals, whatever the program does to the built-in's prototype. */
  const pinned = (Base, names) => {
    const Pinned = class extends Base {};
    for (let i = 0; i < names.length; i++)
      defineProperty(Pinned.prototype, names[i], {
        __proto__: null,
        value: Base.prototype[names[i]],
      });
    return Pinned;
  };
  const PinnedSet = pinned(Set, ['add', 'has', 'delete']);
  const PinnedMap = pinned(Map, ['get', 'has']);
  const PinnedWeakSet = pinned(WeakSet, ['add', 'has']);
  const PinnedWeakMap = pinned(WeakMap, ['get', 'set', 'has']);
  /** How many unknowns an unknown yields when iterated: as many as a pattern over it binds. */
  const widths = new PinnedWeakMap();
  const proxies = new PinnedWeakSet();
  /** The proxies the program made, whose traps run program code on any look. */
  const programProxies = new PinnedWeakSet();
  /**
   * Unknowns that stand for what the host hands over, a call's result or a
   * value read from one, with their targets: JSON data, whose rendering
   * reads only the call path.
   */
  const hostData = new PinnedWeakSet();
  /**
   * Unknowns that stand for a value neither null nor undefined, with their
   * targets: a call's result, which the tool result schemas make a string,
   * an array, or an object, and an allSettled entry.
   */
  const present = new PinnedWeakSet();
  /** Whether the program wrote to the host's data, so rendering it may run program code. */
  let hostDataWritten = false;
  /**
   * Whether the program may have installed code a sink's rendering runs: an
   * accessor, a function under a name rendering calls, or a proxy. The text
   * decides it for literals, classes and the writes the dry run does not
   * see (`renderable`); the run decides it for the writes and calls it does.
   */
  let renderableCode = renderable;
  /** The keys whose function a sink's rendering calls. */
  const RENDERED = new PinnedSet([
    ...rendered.keys,
    ...rendered.symbols.map((name) => Symbol[name]),
  ]);
  const uncertain = new PinnedWeakSet();
  const views = new PinnedWeakSet();
  /** The pending entry of each call's promise. */
  const callOf = new PinnedWeakMap();
  const tasks = new PinnedSet(taskPaths);
  const staticCallees = new PinnedMap(callees);
  /**
   * What the worker runtime (bootstrap.js) may read from state the program
   * can write on a call's way from its issue to the program's failure, whole:
   * every built-in its functions name, the prototypes of what it constructs
   * (errors among them) and of the JSON values it hands over, and those
   * globals' bindings. dryRun.test.ts pins the names against bootstrap.js.
   */
  const CALL_PATH_GLOBALS = [
    'Array',
    'BigInt',
    'Boolean',
    'JSON',
    'Number',
    'Object',
    'Promise',
    'Proxy',
    'Reflect',
    'String',
    'Symbol',
    'Error',
    'AggregateError',
    'EvalError',
    'RangeError',
    'ReferenceError',
    'SyntaxError',
    'TypeError',
    'URIError',
  ];
  const CALL_PATH = [
    ...CALL_PATH_GLOBALS.flatMap((name) => {
      const value = globalThis[name];
      return value.prototype ? [value, value.prototype] : [value];
    }),
    getPrototypeOf([][Symbol.iterator]()),
    Map.prototype,
    WeakMap.prototype,
    WeakSet.prototype,
  ];
  /** The call path as it stands: each object's prototype, own keys and their descriptors, then each global's descriptor. */
  const callPathState = () => {
    const owners = [];
    for (let i = 0; i < CALL_PATH.length; i++) {
      const owner = CALL_PATH[i];
      const keys = ownKeys(owner);
      const descriptors = [];
      for (let k = 0; k < keys.length; k++)
        descriptors[k] = getOwnPropertyDescriptor(owner, keys[k]);
      owners[i] = { prototype: getPrototypeOf(owner), keys, descriptors };
    }
    const globals = [];
    for (let i = 0; i < CALL_PATH_GLOBALS.length; i++)
      globals[i] = getOwnPropertyDescriptor(globalThis, CALL_PATH_GLOBALS[i]);
    return { owners, globals };
  };
  /**
   * Whether descriptor `d` is `p`, reading only the fields a descriptor of
   * its kind owns: a missing one would be looked up on Object.prototype,
   * where the program may have put a getter.
   */
  const sameDescriptor = (d, p) => {
    if (d === undefined || p === undefined) return d === p;
    const accessor = hasOwn(p, 'get');
    return (
      accessor === hasOwn(d, 'get') &&
      d.enumerable === p.enumerable &&
      d.configurable === p.configurable &&
      (accessor
        ? d.get === p.get && d.set === p.set
        : d.writable === p.writable && sameValue(d.value, p.value))
    );
  };
  /**
   * JSON of the prelude's own data (frames, encoded inputs): own keys and
   * indexes only, so no hook the program installs (a toJSON, an iterator)
   * reaches it. Primitives go through JSON.stringify, which reads no hook
   * of a string, number, or boolean.
   */
  const serialize = (v) => {
    if (v === null || typeof v !== 'object') return encode(v);
    let out = '';
    if (isArray(v)) {
      for (let i = 0; i < v.length; i++)
        out +=
          (i > 0 ? ',' : '') + (v[i] === undefined ? 'null' : serialize(v[i]));
      return '[' + out + ']';
    }
    const names = objectKeys(v);
    for (let i = 0; i < names.length; i++) {
      const x = v[names[i]];
      if (x === undefined) continue;
      out += (out === '' ? '' : ',') + encode(names[i]) + ':' + serialize(x);
    }
    return '{' + out + '}';
  };
  /** What an optional chain yields once a link short-circuited. */
  const SHORT = Symbol('short');
  const record = list();
  /**
   * Whether the program has read anything that may differ between real
   * runs. Until it has, everything it computed is the same in every real
   * run and in this one. NONDETERMINISTIC in dryRun.test.ts lists every
   * such source the worker realm exposes, against the realm's whole surface
   * pinned beside it, so a new one fails there. A value that varies is a
   * taint proxy (a result, the clock, randomness, a pending input), whose
   * first read is a trap of `handler` or a test of `isT` on what was made
   * from it. A moment that varies sets this where it happens: a timer
   * firing, code a racing settlement resumes (`racing`; what it writes is
   * tainted), a registration a collector may call back, and a stack
   * overflow the program catches, which a real run's smaller frames may
   * not reach.
   */
  let observed = false;
  let recordedBytes = 0;
  let ticks = 0;
  let halted = false;
  /**
   * Divergences so far: recorded calls (each may reject), tainted decisions
   * (each may have gone the other way or thrown), values an unknown produced
   * (each operation may have thrown), and throws swallowed into taint. A try
   * whose body diverged may have run its handler.
   */
  let divergences = 0;
  /** Whether a branch, loop, or callback was decided on a tainted value. */
  let undecided = false;
  /**
   * Whether the real run may have left the code that follows before
   * reaching it: an arm that ends the run was skipped on a tainted test, or
   * an operation over an unknown may have thrown. Nothing after either is
   * certain to run.
   */
  let mayHaveLeft = false;
  /** Unknowns a literal's shape took so far (spreads, computed keys); a literal that took one is uncertain. */
  let spreads = 0;
  /** Open tainted decisions and callbacks, across every activation. */
  let G = 0;
  /**
   * Calls pending together settle in an order the dry run cannot know. Each
   * settles in a turn of its own with `racing` set while the code it resumes
   * runs, so what that code writes is tainted; a combinator over them resumes
   * its caller a turn later, once the last has settled, so what the caller
   * writes with every result in hand is not.
   */
  let racing = false;
  /**
   * Whether a call settled whose outcome program code could see: any but
   * one whose promise went straight into an await only the end of the run
   * follows on a rejection (`ex`). A world where that call rejected may
   * differ from this one from then on.
   */
  let seenSettlement = false;
  /**
   * Whether the run crossed the horizon, or handed a Task an output schema,
   * whose checks run program code the dry run does not.
   */
  let tampered = false;
  let pristinePath;
  /**
   * The trips where the instrumentation itself, not the world or the realm,
   * shows through: past one, nothing vouches that a call's input is what the
   * program as written would send, so none is recorded exact.
   */
  const EXECUTION_TRIPS = new PinnedSet([
    'with',
    'envelope',
    'block',
    'stack',
    'caller',
    'path',
  ]);
  let inexact = false;
  /**
   * Past the horizon nothing the program does is proven to happen in every
   * real run, so no refusal reads what follows. The program crosses it at
   * an operation the dry run does not vouch for (`vouch`), and where it
   * observes something the dry run neither shares with the worker nor
   * proves equal: a stack frame, an input the transport may reject or
   * encode differently, a call past the kernel's limits, a call path the
   * program changed.
   */
  const horizon = (why) => {
    tampered = true;
    if (EXECUTION_TRIPS.has(why)) inexact = true;
  };
  /** How deep the recorder is in a walk of its own, where program code a real run would not run may run. */
  let walking = 0;
  const TRAPS = {
    __proto__: null,
    get: getProperty,
    set: setProperty,
    has: hasProperty,
    deleteProperty,
    defineProperty: defineIfAble,
    getOwnPropertyDescriptor: reflectGetOwnPropertyDescriptor,
    ownKeys,
    getPrototypeOf: reflectGetPrototypeOf,
    setPrototypeOf: reflectSetPrototypeOf,
    isExtensible,
    preventExtensions,
  };
  const TRAP_NAMES = Object.keys(TRAPS);
  const fenced = new PinnedWeakSet();
  /**
   * A value the prelude puts where the worker has its own. The program may
   * call or construct it, as `impl` (shaped to be constructible exactly when
   * the worker's is). A read of what `impl` owns (its name, its length)
   * yields an unknown, or the value an invariant pins; one it inherits reads
   * the realm's own prototype, as the worker's does. Any other look (keys, a
   * descriptor, the prototype) sees the prelude's and has an answer no
   * unknown can stand for, so the record ends there. `members` lists reads
   * that see exactly what the worker's value shows.
   */
  const fence = (impl, members) => {
    const handler = { __proto__: null };
    for (let i = 0; i < TRAP_NAMES.length; i++) {
      const forward = TRAPS[TRAP_NAMES[i]];
      handler[TRAP_NAMES[i]] = (...args) => {
        halt(ST.Budget);
        return apply(forward, undefined, args);
      };
    }
    handler.get = (target, key, receiver) => {
      if (members && hasOwn(members, key)) return members[key];
      const own = getOwnPropertyDescriptor(target, key);
      return !tainting ||
        own === undefined ||
        (!own.configurable && hasOwn(own, 'value') && !own.writable)
        ? getProperty(target, key, receiver)
        : taint();
    };
    let proxy;
    handler.construct = (target, args, newTarget) =>
      construct(target, args, newTarget === proxy ? target : newTarget);
    proxy = new RealProxy(impl, handler);
    fenced.add(proxy);
    return proxy;
  };
  /** Put `value` in a slot the worker owns, with the worker's attributes for it. */
  const place = (holder, key, value, attributes) => {
    const was = getOwnPropertyDescriptor(holder, key);
    defineProperty(holder, key, {
      __proto__: null,
      value,
      writable: attributes?.writable ?? was?.writable ?? true,
      enumerable: attributes?.enumerable ?? was?.enumerable ?? false,
      configurable: attributes?.configurable ?? was?.configurable ?? true,
    });
    return value;
  };
  const substitute = (holder, key, impl, members, attributes) =>
    place(holder, key, fence(impl, members), attributes);
  /** An accessor slot whose getter is the prelude's; the setter stays the worker's. */
  const substituteGetter = (holder, key, get) => {
    const was = getOwnPropertyDescriptor(holder, key);
    defineProperty(holder, key, {
      __proto__: null,
      get: fence(get),
      set: was?.set,
      enumerable: was?.enumerable ?? false,
      configurable: was?.configurable ?? true,
    });
  };
  /** Settles once the code a racing settlement resumed has run. */
  let quiet = Promise.resolve();
  let endRace = () => {};
  const pending = list();
  /** Every call issued, in order, with whether the dry run settled it and whether it is a Task. */
  const issuedCalls = list();
  let issued = 0;
  /** Settlements pumped so far; calls settle in issue order, so the first this many issued have. */
  let settlements = 0;
  /** The UTF-8 bytes of the inputs issued so far, each as the worker encodes it. */
  let issuedBytes = 0;
  let pumping = false;
  const realSetTimeout = globalThis.setTimeout;
  /**
   * Wait out a turn of the worker's event loop. Scheduling it is a host op,
   * which reads the call path no real run reads here, so program code on a
   * changed path runs inside the dry run's own bookkeeping.
   */
  const turn = (callback) => {
    checkPath();
    realSetTimeout(callback, 0);
  };
  const nextTurn = () => new RealPromise(turn);
  const pump = async () => {
    if (pumping) return;
    pumping = true;
    // The calls a program issues together are all pending before the first
    // settles, as they would be against real tools; they settle in issue
    // order.
    await nextTurn();
    while (pending.length) {
      const batch = sliceArray(pending);
      pending.length = 0;
      for (let i = 0; i < batch.length; i++) {
        const call = batch[i];
        racing = call.overlapped;
        if (racing) quiet = new RealPromise((resolve) => (endRace = resolve));
        if (!call.exempt) seenSettlement = true;
        call.settled = true;
        settlements++;
        sendSettled();
        call.resolve(taint(2, true, true));
        await nextTurn();
        racing = false;
        endRace();
      }
    }
    pumping = false;
    // Nothing but a settlement or a timer resumes the program, and a dry
    // timer fires in a microtask: a program still running a turn after its
    // last settlement waits on what never settles, so the record ends there
    // rather than at the host's deadline.
    turn(() => {
      if (!pumping && pending.length === 0 && !halted) halt(ST.Budget);
    });
  };
  const settledQuiet = (promise) =>
    apply(realThen, promise, [
      (value) => apply(realThen, quiet, [() => value]),
      (error) =>
        apply(realThen, quiet, [
          () => {
            throw error;
          },
        ]),
    ]);
  const TICK_BUDGET = 100000;
  const CALL_BUDGET = 2000;
  /**
   * The host holds every recorded input until the run is confirmed, so the
   * record stops, like at CALL_BUDGET, before its inputs outgrow this; the
   * largest legitimate total among measured programs is about 192 KiB.
   */
  const RECORD_BYTES = 1048576;
  const STRING_CAP = 65536;
  /** The site and path of each missing-binding error that every real run throws alike. */
  const unbound = new PinnedWeakMap();
  /** How many calls of the record the host has; each was final when sent. */
  let sent = 0;
  /**
   * Send the host the record's calls up to `end` it does not have yet, with
   * the run's state so far. The worker's oracle op writes the frame at once
   * and spends neither the program's output budget nor the identifiers its
   * timers share, so a frame may go at any moment. A send that throws (a
   * frame the op refuses, which only a prelude bug makes, or any send under
   * the real valuation, which has no op) leaves a gap, so none follows it;
   * the host reads such a run as cut off, as at its deadline.
   */
  const send = (status, end, error) => {
    try {
      oracleHost(
        serialize({
          status,
          calls: sliceArray(record, sent, end),
          undecided: undecided ? true : undefined,
          unbound: unbound.get(error),
        })
      );
      sent = end;
    } catch {
      halted = true;
    }
  };
  /**
   * Send every call settled since the last frame, up to the first Task. A
   * settled call's entry no longer changes, unlike a pending call's or a
   * Task's, which the run's end may mark observed, so what a deadline cuts
   * off is only what the host never had.
   */
  const sendSettled = () => {
    let end = sent;
    while (end < settlements && !issuedCalls[end].task) end++;
    if (end > sent) send(ST.Running, end);
  };
  /** The rest of the record, once, after the program's last step. */
  const flush = (status, error) => {
    if (halted) return;
    halted = true;
    // A call the run ends with still unsettled may never have reached the
    // host: an exit, a throw, or the record's own end may come first. So may
    // a Task, settled or not: the worker launches it two microtasks after the
    // call, a launch a busy host may not reach before the end. A program that
    // completes has sent everything it issued: the worker marks completion
    // microtasks after the program's last step, behind any Task's launch.
    if (status !== ST.Done)
      for (let i = 0; i < issuedCalls.length; i++)
        if (!issuedCalls[i].settled || issuedCalls[i].task)
          issuedCalls[i].entry.observed = true;
    send(status, record.length, error);
  };
  const halt = (status) => {
    flush(status);
    exitHost();
  };
  /**
   * What a body's edge stored before handing it to `caught` (a store, so it
   * needs no stack). It stays set until something has examined it: an edge
   * stores only into an empty slot, and `caught` and `unexamined` clear it
   * last, so an overflow anywhere in their work leaves it set. One still there
   * when the prelude next runs, or that a later edge finds holding another
   * value, is a throw nothing examined; an async body or a swallowing native
   * may have turned it into a rejection no one reads.
   */
  const stack = { __proto__: null, thrown: undefined };
  const unexamined = () => {
    if (stack.thrown === undefined) return;
    horizon('stack');
    stack.thrown = undefined;
  };
  const tick = () => {
    if (walking) horizon('input');
    unexamined();
    if (++ticks > TICK_BUDGET) halt(ST.Budget);
  };
  /** What an unknown reads as wherever the program turns it into text. */
  const UNKNOWN_TEXT = MARK + MARK;
  /** Whether the read `handler.get` is answering is the program's member read (`idx`, `mg`), and whether it is optional; otherwise the engine reads. */
  let memberRead;
  const PLAIN_READ = 1;
  const OPTIONAL_READ = 2;
  const readMember = (obj, key, optional) => {
    memberRead = optional ? OPTIONAL_READ : PLAIN_READ;
    try {
      return obj[key];
    } finally {
      memberRead = undefined;
    }
  };
  /**
   * Every trap is an operation over an unknown, and crosses `mayThrow`
   * unless it is one that cannot throw for any value the unknown stands for.
   * A member read throws only on null or undefined, which a call's result
   * never is; an optional one cannot throw over the host's data, which has
   * no getters. The program's read yields a field whatever its name, a
   * `then`, `toString`, or `toJSON` included: JSON may hold `then: true` or
   * `toString: 0`, so its value is unknown and calling it goes through
   * `apply`. The engine reads a conversion hook (`Symbol.toPrimitive`,
   * `toJSON`) only to convert, and an iterator only to iterate, both of
   * which may throw. Its read of `then` is the await machinery's, which
   * finds none: JSON holds no function, and only a write the program made
   * could have put one there, a write that crossed already. A pattern reads
   * through the engine too, so dryRunEdits marks where an object pattern
   * that may read `then` binds (`mt`).
   */
  const handler = {
    get(target, key) {
      const read = memberRead;
      memberRead = undefined;
      const host = hostData.has(target);
      if (read !== undefined) {
        if (!present.has(target) && !(read === OPTIONAL_READ && host))
          mayThrow();
        observed = true;
        return taint(2, host);
      }
      if (key === 'then') return undefined;
      observed = true;
      const converts = key === TO_PRIMITIVE || key === 'toJSON';
      if (converts || key === ITERATOR || key === ASYNC_ITERATOR) mayThrow();
      else if (!present.has(target)) mayThrow();
      if (converts) return () => UNKNOWN_TEXT;
      if (key === ITERATOR)
        return function* () {
          const width = widths.get(target);
          for (let i = 0; i < width; i++) yield taint(width, host);
        };
      if (key === ASYNC_ITERATOR)
        return async function* () {
          const width = widths.get(target);
          for (let i = 0; i < width; i++) yield taint(width, host);
        };
      if (typeof key === 'symbol') return undefined;
      return taint(2, host);
    },
    apply(target, _this, args) {
      observed = true;
      mayThrow();
      // A callback runs once over tainted arguments, so what it writes is
      // seen; a tainted argument is itself a function-typed proxy and is not.
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (typeof arg === 'function' && !proxies.has(arg))
          callUnder(() => arg(taint(), taint(), taint()));
      }
      return taint();
    },
    construct(target) {
      observed = true;
      mayThrow();
      return taint();
    },
    has: () => (mayThrow(), (observed = true)),
    set: (target) => written(target),
    deleteProperty: (target) => written(target),
    defineProperty: (target) => written(target),
    setPrototypeOf: (target, prototype) => (
      written(target),
      reflectSetPrototypeOf(target, prototype)
    ),
    // The function target keeps a non-configurable 'prototype', which the
    // ownKeys invariant requires to be reported; it is non-enumerable, so
    // spreads and Object.keys still see only the two tainted entries, whose
    // names are themselves marks.
    ownKeys: (target) => (
      listed(target),
      [UNKNOWN_TEXT + '0', UNKNOWN_TEXT + '1', 'prototype']
    ),
    getOwnPropertyDescriptor: (target, key) => (
      listed(target),
      key === 'prototype'
        ? getOwnPropertyDescriptor(target, key)
        : typeof key === 'string' && key[0] === MARK
          ? {
              __proto__: null,
              value: taint(2, hostData.has(target)),
              writable: true,
              enumerable: true,
              configurable: true,
            }
          : undefined
    ),
    getPrototypeOf: () => OBJECT_PROTOTYPE,
  };
  const written = (target) => {
    mayThrow();
    if (hostData.has(target)) hostDataWritten = true;
    return (observed = true);
  };
  /** A listing or a descriptor of an unknown, which throws on null or undefined. */
  const listed = (target) => {
    if (!present.has(target)) mayThrow();
    observed = true;
  };
  const taint = (width = 2, host = false, nonNullish = false) => {
    const target = function () {};
    widths.set(target, width);
    const proxy = new RealProxy(target, handler);
    proxies.add(proxy);
    if (host) {
      hostData.add(target);
      hostData.add(proxy);
    }
    if (nonNullish) {
      present.add(target);
      present.add(proxy);
    }
    return proxy;
  };
  /** An operation over an unknown may have thrown here. */
  const mayThrow = () => {
    divergences++;
    mayHaveLeft = true;
  };
  /** A value an operation over an unknown produced: the operation may have thrown. */
  const made = () => {
    mayThrow();
    return taint();
  };
  /**
   * How many times the program met an unknown so far. A built-in during
   * which this moved ran program code (a toString, a getter) that read one
   * while converting what it was given.
   */
  let hits = 0;
  const isT = (v) => {
    if (!tainting) return false;
    const t =
      typeof v === 'string'
        ? includes(v, MARK)
        : typeof v === 'number'
          ? v !== v
          : (typeof v === 'object' && v !== null) || typeof v === 'function'
            ? proxies.has(v) || uncertain.has(v)
            : false;
    if (t) {
      observed = true;
      hits++;
    }
    return t;
  };
  /**
   * Whether `v` is an unknown that may stand for any value, so a write that
   * may not happen leaves it as it is. One that stands for the host's data
   * does not: what the other world left there may be anything.
   */
  const unconstrained = (v) => isT(v) && !hostData.has(v);
  /** Unknowns that stand in for a call's argument under an open decision, which no unknown decided. */
  const standIns = new PinnedWeakSet();
  const standIn = (v) => {
    const t = taint();
    if (!isT(v)) standIns.add(t);
    return t;
  };
  const firstT = (values) => {
    for (let i = 0; i < values.length; i++)
      if (isT(values[i])) return values[i];
    return undefined;
  };
  /** The first unknown among a program array's own elements, read through descriptors: an accessor's value is unknown, and it is not run. */
  const heldT = (array) => {
    for (let i = 0; i < array.length; i++) {
      const d = getOwnPropertyDescriptor(array, i);
      if (d === undefined) continue;
      if (!('value' in d)) return taint();
      if (isT(d.value)) return d.value;
    }
    return undefined;
  };
  /**
   * The first unknown in `v` or in what it holds, a few levels down. An
   * accessor is never run, since the program did not read it here; what it
   * would yield is unknown.
   */
  const deepT = (v, depth = 0, seen = new PinnedSet()) => {
    if (isT(v)) return v;
    if (depth > 3 || v === null || typeof v !== 'object' || seen.has(v))
      return undefined;
    seen.add(v);
    try {
      const names = objectKeys(v);
      for (let i = 0; i < names.length; i++) {
        const descriptor = getOwnPropertyDescriptor(v, names[i]);
        if (descriptor === undefined) continue;
        if (!('value' in descriptor)) return taint();
        const unknown = deepT(descriptor.value, depth + 1, seen);
        if (unknown !== undefined) return unknown;
      }
    } catch {
      return undefined;
    }
    return undefined;
  };
  /**
   * The worker's own output: what it renders and checks is the real run's,
   * so a sink stays the worker's. Handed an unknown, it may render, throw,
   * or spend the output budget differently in each real run: reading it
   * there crosses the horizon, and the dry run renders nothing. Skipping a
   * sink whose rendering may run program code skips that code too, so past
   * that no call is recorded exact.
   */
  const SINKS = new PinnedSet([
    globalThis.text,
    globalThis.image,
    globalThis.notify,
    console.log,
    console.info,
    console.warn,
    console.error,
    console.debug,
  ]);
  /** Whether a sink was skipped, so the output budget a real run has left is unknown. */
  let outputVaries = false;
  const sunk = (fn, args) => {
    if (!tainting || !SINKS.has(fn)) return false;
    const skipped = deepT(args) !== undefined;
    // Either may throw in a real run where this one cannot tell, as a value
    // an unknown produced may: a skipped sink renders and checks what the
    // unknown stands for (a BigInt, a cycle, a Date's toJSON on an object
    // that is not a Date, an image block, the output budget), and once one
    // was skipped the budget a real run has left varies, so any sink may be
    // refused.
    // Only a sink handed an unknown may throw on what a result holds, so only
    // it leaves what follows uncertain to run; a stand-in for a known
    // argument under an open decision does not count.
    let handed = false;
    for (let i = 0; i < args.length && !handed; i++) {
      const unknown = deepT(args[i]);
      handed = unknown !== undefined && !standIns.has(unknown);
    }
    if (handed) mayThrow();
    else if (skipped || outputVaries) divergences++;
    if (!skipped) return false;
    outputVaries = true;
    if (rendersProgramCode(args)) inexact = true;
    return true;
  };
  /**
   * Whether a sink's rendering of `args` may run program code. The worker
   * sends every rendering through a host op, which reads the call path; it
   * renders a primitive with `String`, which runs none, and an object with
   * JSON.stringify, which runs only code the program installed where
   * rendering looks (`renderableCode`) or put in the host's data.
   */
  const rendersProgramCode = (args) => {
    if (pathChanged()) return true;
    for (let i = 0; i < args.length; i++)
      if (isObject(args[i])) return renderableCode || hostDataWritten;
    return false;
  };
  const STATICS = new PinnedSet([
    Object,
    JSON,
    Array,
    Math,
    Number,
    String,
    Boolean,
    Reflect,
    Symbol,
    BigInt,
    Promise,
    console,
  ]);
  /**
   * Mark an object whose contents an unknown decided, or a function that
   * captured one (a `bind` over an unknown, a constructor given one), with
   * every object it holds: a write the mark stands for may have landed on
   * any of them, and the program may hold them by other names. Each object
   * visited is a step of the budget, so a graph too large to mark ends the
   * record instead of leaving an alias exact.
   */
  const U = (root) => {
    if (!tainting) return;
    const reached = new PinnedSet();
    const work = list();
    const held = (x) => push(work, x);
    held(root);
    while (work.length > 0) {
      const v = work[work.length - 1];
      work.length--;
      if (v === null || (typeof v !== 'object' && typeof v !== 'function'))
        continue;
      if (reached.has(v)) continue;
      reached.add(v);
      if (hostData.has(v)) hostDataWritten = true;
      if (proxies.has(v) || views.has(v) || STATICS.has(v)) continue;
      uncertain.add(v);
      if (typeof v !== 'object') continue;
      tick();
      try {
        if (isPrototypeOf(MAP_PROTOTYPE, v)) mapForEach(v, held);
        else if (isPrototypeOf(SET_PROTOTYPE, v)) setForEach(v, held);
        const keys = objectKeys(v);
        for (let i = 0; i < keys.length; i++) {
          const descriptor = getOwnPropertyDescriptor(v, keys[i]);
          if (descriptor && 'value' in descriptor) held(descriptor.value);
        }
      } catch {
        // A revoked proxy or a throwing own key: nothing more to reach.
      }
    }
  };
  /** The function `v` has under `name`, without running an accessor. */
  const methodOf = (v, name) => {
    // An unknown owns no such key and inherits from Object.prototype, as its
    // traps would answer; asking them would be an operation of the program's.
    for (
      let o = proxies.has(v) ? OBJECT_PROTOTYPE : v;
      o !== null;
      o = getPrototypeOf(o)
    ) {
      const descriptor = getOwnPropertyDescriptor(o, name);
      if (descriptor) return descriptor.value;
    }
    return undefined;
  };
  /** A receiver skipped code called through read methods' names: unchanged only when every one is the built-in. */
  const Ur = (v, names) => {
    if (v === null || (typeof v !== 'object' && typeof v !== 'function'))
      return;
    if (proxies.has(v) || uncertain.has(v) || views.has(v) || STATICS.has(v))
      return;
    for (let i = 0; i < names.length; i++)
      if (!READS.has(methodOf(v, names[i]))) return U(v);
  };
  /** Arguments skipped code handed to a method of `owner`: unchanged only when the method is a built-in that leaves its arguments alone. */
  const Ua = (owner, name, ...targets) => {
    const fn =
      owner === null ||
      (typeof owner !== 'object' && typeof owner !== 'function')
        ? undefined
        : methodOf(owner, name);
    if (BUILT_IN.has(fn) && !ARGUMENT_MUTATORS.has(fn)) return;
    for (let i = 0; i < targets.length; i++) U(targets[i]);
  };
  /**
   * A global skipped code may have written, read and written through its
   * closures: one that does not exist cannot be read, and one that cannot
   * take a write (a locked one) did not take the skipped one either.
   */
  const Tg = (get, set) => {
    if (!tainting) return;
    let v;
    try {
      v = get();
    } catch {
      return;
    }
    if (unconstrained(v)) return;
    try {
      set(taint());
    } catch {
      // A read-only or undeclared-in-strict-code global: the skipped write
      // would not have landed either.
    }
  };
  /**
   * A global object skipped code may have written through (`Math.c = v`):
   * every read of it is unknown from here on, the built-ins it holds
   * included, since no name of the program reaches what was written.
   */
  const Ug = (get) => {
    if (!tainting) return;
    let v;
    try {
      v = get();
    } catch {
      return;
    }
    if (v === null || (typeof v !== 'object' && typeof v !== 'function'))
      return;
    if (hostData.has(v)) hostDataWritten = true;
    if (proxies.has(v) || views.has(v) || uncertain.has(v)) return;
    uncertain.add(v);
  };
  /** A receiver or argument a call may have changed; a function captures nothing through a call. */
  const mutated = (v) => {
    if (typeof v !== 'function') U(v);
  };
  /** An unknown handed to code that reads it without an instrumented read. */
  const lift = (v) => (isT(v) && !proxies.has(v) ? taint() : v);
  const liftAll = (args) => {
    if (firstT(args) === undefined) return args;
    const lifted = list();
    for (let i = 0; i < args.length; i++) push(lifted, lift(args[i]));
    return lifted;
  };
  const callUnder = (fn) => {
    undecided = true;
    G++;
    try {
      const r = fn();
      if (r && typeof r.then === 'function') r.then(undefined, () => {});
    } catch {
      mayThrow();
    } finally {
      G--;
    }
  };
  /**
   * A frame per function activation: `c` counts the open tainted decisions
   * control depends on, `c0` how many it started with (one when the caller
   * was under taint), `l` the loops open over an unknown, `d` the decisions open,
   * both by the offset of the statement or expression that made them, and
   * `n` the divergences before it started.
   */
  const frame = (parent) => {
    tick();
    const c = (parent && under(parent)) || G > 0 ? 1 : 0;
    return {
      c,
      c0: c,
      l: objectCreate(null),
      d: objectCreate(null),
      n: divergences,
    };
  };
  const under = (F) => F.c > 0;
  /** Whether every real run reaches this point of frame `F`: no tainted decision is open, and nothing before it may have ended the run or thrown past it. */
  const certain = (F) => !under(F) && !mayHaveLeft && G === 0;
  /** Whether the run has read anything that may differ between real runs, a call's outcome included. */
  const varied = () => observed || racing || seenSettlement || tampered;
  /** Whether the call path differs from the program's starting state. */
  const pathChanged = () => {
    const { owners, globals } = pristinePath;
    for (let i = 0; i < CALL_PATH.length; i++) {
      const owner = CALL_PATH[i];
      const { prototype, keys, descriptors } = owners[i];
      if (getPrototypeOf(owner) !== prototype) return true;
      const now = ownKeys(owner);
      if (now.length !== keys.length) return true;
      for (let k = 0; k < keys.length; k++)
        if (
          now[k] !== keys[k] ||
          !sameDescriptor(
            getOwnPropertyDescriptor(owner, keys[k]),
            descriptors[k]
          )
        )
          return true;
    }
    for (let i = 0; i < CALL_PATH_GLOBALS.length; i++)
      if (
        !sameDescriptor(
          getOwnPropertyDescriptor(globalThis, CALL_PATH_GLOBALS[i]),
          globals[i]
        )
      )
        return true;
    return false;
  };
  /**
   * The worker runtime reads the call path at every host op and where a call
   * settles. A path the program changed may run program code there or break
   * the transport, so past it no call is exact; a change undone between two
   * of those reads reached no runtime code. A settlement needs no check of
   * its own: the turn the dry run waits out after each checks before the
   * program resumes.
   */
  const checkPath = () => {
    if (tainting && !inexact && pristinePath !== undefined && pathChanged())
      horizon('path');
  };
  /** Whether a decision this activation made was tainted. */
  const own = (F) => F.c > F.c0;
  const enter = (F) => {
    F.c++;
    G++;
  };
  const leave = (F) => {
    F.c--;
    G--;
  };
  /** Whether a write made now may not happen, or not in this order; only the taint valuation marks one. */
  const writes = (F) => tainting && (under(F) || racing);
  /** Take an open decision on an unknown: control depends on it until it closes. */
  const decide = (F, decision) => {
    if (decision.t) return;
    decision.t = true;
    divergences++;
    undecided = true;
    enter(F);
  };
  const rootFrame = frame();
  let scratch;
  const api = {
    get v() {
      return scratch;
    },
    set v(x) {
      scratch = x;
    },
    get n0() {
      return divergences;
    },
    get sn() {
      return spreads;
    },
    frame,
    tick,
    st: stack,
    /** Its arguments in order, then the last: a sequence that starts with a name, so no line break before it joins a call. */
    seq: (...steps) => steps[steps.length - 1],
    /** A name skipped code may have written. */
    T: (v) => (!tainting || unconstrained(v) ? v : taint()),
    U,
    Ur,
    Ua,
    Tg,
    Ug,
    /**
     * A call that attached a rejection handler, whose promise `p` is: the
     * real run may run the handler as `p` settles, so what it could write
     * (`merge`) is unknown from then on. The dry run's own reaction is
     * registered before any the program adds after the call.
     */
    rc(p, merge) {
      vouch('rc');
      if (tainting && nativePromise(p)) apply(realThen, p, [merge, merge]);
      return p;
    },
    /**
     * What a call at `site` returned, going straight into an await only the
     * end of the run follows on a rejection. When it is the promise the
     * recorder made for that very call, no program code held it, so the
     * await is its only reaction; a call through a value the program put in
     * `tools` carries no site. The await reads `p.constructor`, on the call
     * path, which the issue just compared with nothing run in between.
     */
    ex(p, site) {
      vouch('ex', p);
      const call = callOf.get(p);
      if (call?.site === site) call.exempt = true;
      return p;
    },
    /** The value an optional chain carries once a link short-circuited. */
    S: SHORT,
    /** Whether a chain's object or callee short-circuits before what follows it is evaluated. */
    sv: (v, optional) => (vouch('sv'), v === SHORT || (optional && v == null)),
    /** Whether a method read short-circuits before the call's arguments are evaluated. */
    sm: (ref, optional) => (
      vouch('sm'),
      ref === SHORT || (optional && !isT(ref.k) && ref.f == null)
    ),
    /**
     * The decision at `K` on the test's value `v`. `merge` taints what the
     * arms could write, run when the decision closes under taint. `guard`
     * says the consequent ends the run, `alt` that the alternate does:
     * under taint the dry run skips an arm that ends the run, since
     * nothing after runs in the world that took it.
     */
    b(F, K, v, merge, guard, alt) {
      vouch('b', v);
      const decision = { t: false, merge };
      F.d[K] = decision;
      if (!isT(v)) return v;
      decide(F, decision);
      if (guard || alt) mayHaveLeft = true;
      return guard ? false : v;
    },
    /** A case expression of the switch decision at `K`: an unknown one taints it like an unknown discriminant. */
    cs(F, K, v) {
      vouch('cs');
      if (isT(v)) decide(F, F.d[K]);
      return v;
    },
    /** Close a statement's decision; a test that threw made none. */
    e(F, K) {
      const decision = F.d[K];
      if (!decision) return;
      F.d[K] = undefined;
      if (!decision.t) return;
      leave(F);
      if (decision.merge) decision.merge();
    },
    /** An expression's decision on the test's value `v`, which the expression carries to `q`. */
    bq(F, v, merge) {
      vouch('bq');
      const decision = { __proto__: null, F, v, t: false, merge };
      if (isT(v)) decide(F, decision);
      return decision;
    },
    /** A logical assignment's decision on what `obj[key]` holds, carrying the reference to `qs`. */
    bm(F, obj, key) {
      vouch('bm');
      const decision = api.bq(F, api.idx(obj, key));
      decision.o = obj;
      decision.k = key;
      return decision;
    },
    /** Close an expression's decision, tainting the value it selected. */
    q(decision, v) {
      vouch('q');
      if (!decision.t) return v;
      leave(decision.F);
      if (decision.merge) decision.merge();
      return unconstrained(v) ? v : taint();
    },
    /** A logical assignment's write through the reference `bm` read. */
    qs(decision, v, strict) {
      vouch('qs');
      return api.q(
        decision,
        api.set(decision.F, decision.o, decision.k, v, strict)
      );
    },
    /** A compound assignment's reference and what it holds, read before the right side runs. */
    cget: (obj, key) => (
      vouch('cget'),
      { __proto__: null, o: obj, k: key, v: api.idx(obj, key) }
    ),
    cset: (F, ref, v, op, strict) => (
      vouch('cset'),
      api.set(F, ref.o, ref.k, api.bin(ref.v, v, op), strict)
    ),
    /**
     * Whether the binding a name was just assigned `v` must hold an unknown
     * instead, which `v` then is. A global the write may reach is a
     * property whose setter would run again, so it keeps `v`; the decision
     * the write depends on already made the run observed.
     */
    wd(F, v, global) {
      if (!writes(F) || unconstrained(v) || global) return false;
      scratch = taint();
      return true;
    },
    /** Code the dry run cannot keep as written runs from here. */
    hz: (why) => horizon(why),
    loop(F, K, v) {
      vouch('loop', v);
      tick();
      if (!isT(v)) return v;
      divergences++;
      undecided = true;
      const n = (F.l[K] = (F.l[K] ?? 0) + 1);
      if (n === 1) enter(F);
      return n <= 2;
    },
    iter(F, K, v) {
      vouch('iter', v);
      iterates([v]);
      if (!isT(v)) return v;
      divergences++;
      undecided = true;
      if (!F.l[K]) {
        F.l[K] = 1;
        enter(F);
      }
      return lift(v);
    },
    /** A loop ended; `merge` taints what its body could write when it ran over an unknown. */
    x(F, K, merge) {
      if (!F.l[K]) return;
      leave(F);
      F.l[K] = 0;
      if (merge) merge();
    },
    /** A break or continue under a tainted decision skips the rest of what it leaves. */
    k(F, merge) {
      vouch('k');
      if (own(F)) merge();
    },
    /** What a return leaving a try body computed: once the body diverged past `token`, the handler may have run instead. */
    te(v, token, merge) {
      vouch('te');
      if (divergences !== token) merge();
      return v;
    },
    /** A return under a tainted decision skips the rest of the function. */
    ret(F, v, merge) {
      // A merge reads the program's objects and globals (`Ur`, `Tg`), whose
      // getters are program code, so a return that would merge is `ret:?`.
      vouch('ret', merge && divergences !== F.n ? undefined : v);
      if (!own(F)) return api.cut(F, v, merge);
      if (merge) merge();
      return unconstrained(v) ? v : taint();
    },
    /**
     * Where a function hands control back (an await, a yield, a return, its
     * end): once it diverged, a throw may have cut it short, and an async
     * body's caller, a reaction's next one, or a try's handler goes on
     * without what the rest of it wrote (`merge`).
     */
    cut(F, v, merge) {
      if (merge && tainting && divergences !== F.n) merge();
      return v;
    },
    w(F, v) {
      return writes(F) && !unconstrained(v) ? taint() : v;
    },
    /** A call's argument: the call, if it happens, gets `v` itself, so a stand-in for a known `v` is no unknown a sink may throw on. */
    wa(F, v) {
      return writes(F) && !unconstrained(v) ? standIn(v) : v;
    },
    ws(F, v) {
      vouch('ws');
      if (!writes(F) || isT(v)) return v;
      try {
        return arrayFrom(v, (x) => (unconstrained(x) ? x : standIn(x)));
      } catch {
        return v;
      }
    },
    /**
     * What a destructuring pattern reads from: an unknown as wide as the
     * pattern, down through the arrays a nested pattern reads.
     */
    ds(v, width) {
      vouch('ds');
      if (width > 0) iterates([v]);
      // Any pattern throws on null or undefined, an empty one included.
      if (proxies.has(v) && !present.has(v)) mayThrow();
      // An array that holds no unknown is read as it is: the pattern binds
      // its elements, and the program may hold them elsewhere. Elements are
      // looked at through their descriptors, so no getter runs here that
      // the pattern would not run.
      const widen = (x, depth) => {
        if (isT(x))
          return taint(width > 2 ? width : 2, hostData.has(x), present.has(x));
        if (depth >= 4 || !isArray(x)) return x;
        let copy;
        for (let i = 0; i < x.length; i++) {
          const d = getOwnPropertyDescriptor(x, i);
          if (d === undefined || !('value' in d)) continue;
          const e = widen(d.value, depth + 1);
          if (e === d.value) continue;
          copy ??= setPrototypeOf(sliceArray(x), ARRAY_PROTOTYPE);
          copy[i] = e;
        }
        return copy ?? x;
      };
      return widen(v, 0);
    },
    /**
     * Where a pattern dryRunEdits finds `misbinds` binds, handing on what it
     * binds from: over an unknown it may bind what no real run binds, so the
     * run may go on where no real run does.
     */
    mt: (v) => (mayThrow(), v),
    /**
     * What a spread iterates, or an object spread copies (`object`): an
     * unknown spreads as two unknowns. Iterating throws for anything but a
     * string or an iterable. Copying reads fields, which the host's data
     * holds without getters; any other object may have getters that throw.
     */
    sp(v, object) {
      vouch('sp', v);
      if (!isT(v)) return v;
      if (object ? isObject(v) && !hostData.has(v) : typeof v !== 'string')
        mayThrow();
      spreads++;
      return [taint(), taint()];
    },
    /** A computed key: a literal keyed by an unknown has a shape it decided. */
    ck(k) {
      vouch('ck');
      k = toPrimitive(k, 'string');
      if (isT(k)) spreads++;
      return k;
    },
    /**
     * A literal is uncertain when it spread an unknown or was keyed by one:
     * its shape is unknown, while what it holds is what it was given.
     */
    lit(token, v) {
      vouch('lit', v);
      if (spreads !== token) uncertain.add(v);
      return v;
    },
    /** The chain's value: undefined once a link short-circuited. */
    ch: (v) => (vouch('ch'), v === SHORT ? undefined : v),
    /** A parenthesized chain's member, called as it ends: one that short-circuited calls undefined. */
    cr: (ref) => (
      vouch('cr'),
      ref === SHORT ? { o: undefined, k: undefined, f: undefined } : ref
    ),
    n(v) {
      vouch('n', v);
      const p = toPrimitive(v, 'number');
      if (isT(p)) return p;
      return typeof p === 'bigint' ? p : RealNumber(p);
    },
    u(F, v, op) {
      vouch('u', v);
      if (isT(v)) return v;
      const r =
        typeof v === 'bigint'
          ? op === '++'
            ? v + 1n
            : v - 1n
          : op === '++'
            ? v + 1
            : v - 1;
      return writes(F) ? taint() : r;
    },
    /** `obj[key]++` and friends. */
    mu(F, obj, key, op, prefix, strict) {
      vouch('mu');
      // V8 converts the key for the read and again for the write.
      const read = keyOf(obj, key);
      if (isT(read)) return made();
      if (isT(obj) && !proxies.has(obj)) return made();
      const old = api.n(obj[read]);
      const r = api.u(F, old, op);
      const write = keyOf(obj, key);
      if (isT(write)) {
        U(obj);
        return made();
      }
      assign(obj, write, r, strict);
      if (writes(F)) U(obj);
      return prefix ? r : old;
    },
    /** `obj[key] = v`; the object is uncertain when the write may not happen. */
    set(F, obj, key, v, strict) {
      vouch('set');
      key = keyOf(obj, key);
      if (isT(key)) {
        // The key may name a setter, or a property that takes no write.
        mayThrow();
        if (typeof v === 'function') renderableCode = true;
        U(obj);
        return v;
      }
      const value = api.w(F, v);
      if (typeof value === 'function' && RENDERED.has(key))
        renderableCode = true;
      assign(obj, key, value, strict);
      if (writes(F)) U(obj);
      return value;
    },
    del(F, obj, key, strict, optional) {
      vouch('del');
      if (obj === SHORT || (optional && obj == null)) return true;
      key = keyOf(obj, key);
      if (isT(key)) {
        // The key may name a property that cannot go: the result is unknown
        // and, in strict code, so is whether the delete throws.
        U(obj);
        return made();
      }
      const r = remove(obj, key, strict);
      if (writes(F)) U(obj);
      return r;
    },
    s: (v, hint = 'string') => (vouch('s', v), asText(v, hint)),
    bin(a, b, op) {
      vouch('bin', a, b, op);
      tick();
      if (op === '+') {
        const x = asText(a, 'default');
        const y = asText(b, 'default');
        // A BigInt added to a number throws, and an unknown may be a number.
        if (
          (typeof x === 'bigint' && isT(y)) ||
          (typeof y === 'bigint' && isT(x))
        )
          mayThrow();
        return x + y;
      }
      if (
        op === 'instanceof' &&
        isT(a) &&
        hostData.has(a) &&
        !isT(b) &&
        ordinaryClass(b)
      )
        return taint();
      // The operators that convert their operands convert them here, so
      // an unknown a conversion yields (a `valueOf` over a result) is read.
      if (COERCING.has(op)) {
        const hint = op === '==' || op === '!=' ? 'default' : 'number';
        // Equality converts only an object against a primitive.
        const mixed =
          op !== '==' && op !== '!='
            ? true
            : isObject(a) !== isObject(b) && a != null && b != null;
        if (mixed) {
          a = toPrimitive(a, hint);
          b = toPrimitive(b, hint);
        }
      } else if (op === 'in' && isObject(b)) {
        a = toPrimitive(a, 'string');
      }
      // Strict equality cannot throw, so it leaves what follows certain.
      if (isT(a) || isT(b))
        return op === '===' || op === '!==' ? taint() : made();
      switch (op) {
        case '-':
          return a - b;
        case '*':
          return a * b;
        case '/':
          return a / b;
        case '%':
          return a % b;
        case '**':
          return a ** b;
        case '==':
          return a == b;
        case '!=':
          return a != b;
        case '===':
          return a === b;
        case '!==':
          return a !== b;
        case '<':
          return a < b;
        case '<=':
          return a <= b;
        case '>':
          return a > b;
        case '>=':
          return a >= b;
        case '<<':
          return a << b;
        case '>>':
          return a >> b;
        case '>>>':
          return a >>> b;
        case '&':
          return a & b;
        case '|':
          return a | b;
        case '^':
          return a ^ b;
        case 'in':
          return a in b;
        case 'instanceof':
          return instanceOf(a, b);
      }
    },
    un(op, v) {
      vouch('un');
      if (op === '-' || op === '+' || op === '~') v = toPrimitive(v, 'number');
      // `!` and `typeof` cannot throw; the numeric operators convert.
      if (isT(v))
        return op === 'void'
          ? undefined
          : op === '!' || op === 'typeof'
            ? taint()
            : made();
      switch (op) {
        case '!':
          return !v;
        case '-':
          return -v;
        case '+':
          return +v;
        case '~':
          return ~v;
        case 'typeof':
          return typeof v;
        case 'void':
          return undefined;
      }
    },
    /**
     * `typeof` of a name no scope declares: 'undefined' when no global of
     * that name exists, whatever a global's getter throws when one does.
     */
    typeof(name, fn) {
      vouch('typeof');
      const exists = hasProperty(globalThis, name);
      let v;
      try {
        v = fn();
      } catch (error) {
        if (!exists && isPrototypeOf(REFERENCE_ERROR_PROTOTYPE, error))
          return 'undefined';
        throw error;
      }
      return isT(v) ? taint() : typeof v;
    },
    idx(obj, key, optional) {
      vouch(optional ? 'idx?' : 'idx', obj, key);
      if (obj === SHORT) return SHORT;
      if (optional && obj == null) return SHORT;
      key = keyOf(obj, key);
      if (isT(key)) return made();
      if (isT(obj))
        return proxies.has(obj) ? readMember(obj, key, optional) : made();
      return obj[key];
    },
    /** A method read, before its arguments are evaluated. */
    mg(obj, key, optional) {
      vouch(optional ? 'mg?' : 'mg', obj, key);
      if (obj === SHORT) return SHORT;
      if (optional && obj == null) return SHORT;
      key = keyOf(obj, key);
      return {
        o: obj,
        k: key,
        f: isT(key)
          ? undefined
          : proxies.has(obj)
            ? readMember(obj, key, optional)
            : obj[key],
      };
    },
    /** A direct eval: the string it runs is not instrumented, so the record ends here. */
    ev() {
      if (tainting) halt(ST.Budget);
    },
  };
  // The program's property writes run here, outside its code, so its
  // strictness travels with them: a write a strict program cannot make
  // throws as it would there. A primitive receiver takes a write only
  // through a setter it inherits.
  const assign = (obj, key, value, strict) => {
    if (obj === null || obj === undefined) obj[key] = value;
    else if (!setProperty(RealObject(obj), key, value, obj) && strict)
      throw new RealTypeError('Cannot assign to read only property');
  };
  const remove = (obj, key, strict) => {
    if (obj === null || obj === undefined) return delete obj[key];
    const r = deleteProperty(RealObject(obj), key);
    if (!r && strict) throw new RealTypeError('Cannot delete property');
    return r;
  };
  const isObject = (v) =>
    (typeof v === 'object' && v !== null) || typeof v === 'function';
  /** Errors whose text a real run's are word for word: the program built them, or the recorder throws the worker's own. */
  const ownText = new PinnedWeakSet();
  const isPrototypeOf = uncurry(Object.prototype.isPrototypeOf);
  const ERROR_PROTOTYPE = Error.prototype;
  const RANGE_ERROR_PROTOTYPE = RangeError.prototype;
  const REFERENCE_ERROR_PROTOTYPE = ReferenceError.prototype;
  const realThen = Promise.prototype.then;
  const ERROR_CONSTRUCTORS = new PinnedSet(
    CALL_PATH_GLOBALS.filter((name) => name.endsWith('Error')).map(
      (name) => globalThis[name]
    )
  );
  const PROMISE_PROTOTYPE = Promise.prototype;
  const PROMISE_CONSTRUCTOR = getOwnPropertyDescriptor(
    PROMISE_PROTOTYPE,
    'constructor'
  );
  /**
   * A promise the original `then` reacts to without running program code:
   * a built-in one whose species lookup (`constructor`) finds the built-in.
   * Read through descriptors, so asking runs nothing either.
   */
  const nativePromise = (p) =>
    isObject(p) &&
    !proxies.has(p) &&
    !fenced.has(p) &&
    getPrototypeOf(p) === PROMISE_PROTOTYPE &&
    !hasOwn(p, 'constructor') &&
    sameDescriptor(
      getOwnPropertyDescriptor(PROMISE_PROTOTYPE, 'constructor'),
      PROMISE_CONSTRUCTOR
    );
  /**
   * An error neither the program nor the recorder built: the engine's or the
   * prelude's, whose text may print the instrumented source. Before the
   * horizon the program holds no proxy of its own, so the prototype walk
   * runs no trap there.
   */
  const foreign = (e) =>
    isObject(e) &&
    !proxies.has(e) &&
    !fenced.has(e) &&
    !views.has(e) &&
    !ownText.has(e) &&
    isPrototypeOf(ERROR_PROTOTYPE, e);
  /**
   * A thrown value as a handler of the program's receives it (`bound`), or
   * a handler that binds none runs. A foreign error's message is unknown to
   * a handler that binds it, and a stack overflow any handler swallows
   * crosses the horizon.
   */
  const caught = (e, bound = true) => {
    if (tainting && foreign(e)) {
      if (isPrototypeOf(RANGE_ERROR_PROTOTYPE, e)) horizon('stack');
      if (bound)
        defineIfAble(e, 'message', {
          __proto__: null,
          value: UNKNOWN_TEXT,
          writable: true,
          configurable: true,
        });
    }
    if (stack.thrown !== e) unexamined();
    stack.thrown = undefined;
    return e;
  };
  api.caught = (e, bound) => {
    vouch('caught', e);
    return caught(e, bound);
  };
  if (tainting) {
    // A function's source and an error's stack show the instrumentation, and
    // a stand-in's or a tool's source shows the prelude's, so none is the
    // real run's. The worker leaves the stack hook configurable only for a
    // dry run; it is locked again here.
    substitute(
      Function.prototype,
      'toString',
      {
        toString() {
          const text = sourceOf(this);
          return slice(text, -NATIVE_BODY.length) === NATIVE_BODY &&
            !fenced.has(this) &&
            !views.has(this) &&
            !proxies.has(this)
            ? text
            : UNKNOWN_TEXT;
        },
      }.toString
    );
    // V8 calls the hook the first time anything reads a stack, and only a
    // plain function: shaped like the worker's (a method named `value` of
    // two parameters), its source a look that crosses the horizon. What it
    // returns is unknown text, so a stack decides nothing the record trusts.
    place(
      Error,
      'prepareStackTrace',
      {
        value(_error, _frames) {
          return UNKNOWN_TEXT;
        },
      }.value,
      { writable: false, enumerable: false, configurable: false }
    );
    // Who called a function is the instrumentation, never the program.
    for (const key of ['caller', 'arguments']) {
      const read = getOwnPropertyDescriptor(Function.prototype, key)?.get;
      if (read)
        substituteGetter(
          Function.prototype,
          key,
          {
            [key]() {
              horizon('caller');
              return apply(read, this, []);
            },
          }[key]
        );
    }
    // The clock behind Temporal.Now, and behind a date format given no date.
    for (const name of [
      'instant',
      'plainDateISO',
      'plainDateTimeISO',
      'plainTimeISO',
      'zonedDateTimeISO',
    ])
      substitute(Temporal.Now, name, { [name]: () => taint() }[name]);
    const DATE_FORMAT = Intl.DateTimeFormat.prototype;
    const formatOf = getOwnPropertyDescriptor(DATE_FORMAT, 'format').get;
    const formatToParts = DATE_FORMAT.formatToParts;
    const formats = new PinnedWeakMap();
    substituteGetter(
      DATE_FORMAT,
      'format',
      getOwnPropertyDescriptor(
        {
          get format() {
            const format = apply(formatOf, this, []);
            if (!formats.has(format))
              formats.set(
                format,
                fence((date) => (date === undefined ? taint() : format(date)))
              );
            return formats.get(format);
          },
        },
        'format'
      ).get
    );
    substitute(
      DATE_FORMAT,
      'formatToParts',
      {
        formatToParts(date) {
          return date === undefined
            ? taint()
            : apply(formatToParts, this, [date]);
        },
      }.formatToParts
    );
    // A rejection reaches the program through `then`, which `catch`,
    // `finally`, and the combinators call.
    substitute(
      Promise.prototype,
      'then',
      {
        then(onFulfilled, onRejected) {
          return apply(realThen, this, [
            onFulfilled,
            typeof onRejected === 'function'
              ? (e) => onRejected(caught(e))
              : onRejected,
          ]);
        },
      }.then
    );
    // Every route to Promise.try (a borrowed call, a callback, a hook)
    // reaches this one, which runs the callee inside the prelude's edge.
    const realTry = Promise.try;
    substitute(
      Promise,
      'try',
      {
        try(_callee) {
          return unswallowed(sliceArray(arguments), (given) =>
            apply(realTry, this, given)
          );
        },
      }.try
    );
  }
  /** Operators that convert both operands to primitives before comparing or computing. */
  const COERCING = new PinnedSet([
    '-',
    '*',
    '/',
    '%',
    '**',
    '==',
    '!=',
    '<',
    '<=',
    '>',
    '>=',
    '<<',
    '>>',
    '>>>',
    '&',
    '|',
    '^',
  ]);
  /**
   * ToPrimitive as the language does it, except that an unknown a
   * conversion method yields is the result: the real method yielded a
   * primitive the dry run does not know. Converting an unknown object may
   * throw, even for the host's data: JSON may hold `toString: 0`.
   */
  const toPrimitive = (v, hint) => {
    if (!isObject(v)) return v;
    if (isT(v)) {
      mayThrow();
      return v;
    }
    const primitive = (r) => !isObject(r) || isT(r);
    const exotic = v[TO_PRIMITIVE];
    if (exotic != null) {
      const r = apply(exotic, v, [hint]);
      if (primitive(r)) return r;
      throw new RealTypeError('Cannot convert object to primitive value');
    }
    const order =
      hint === 'string' ? ['toString', 'valueOf'] : ['valueOf', 'toString'];
    for (let i = 0; i < order.length; i++) {
      const method = v[order[i]];
      if (typeof method === 'function') {
        const r = apply(method, v, []);
        if (primitive(r)) return r;
      }
    }
    throw new RealTypeError('Cannot convert object to primitive value');
  };
  // A tainted non-string has no mark of its own; as text it gets one. An
  // object is converted first, as the text context would convert it, so
  // what its own conversion yields is read.
  const asText = (v, hint) => {
    const p = toPrimitive(v, hint);
    if (typeof p === 'string' || !isT(p)) return p;
    return UNKNOWN_TEXT;
  };
  /**
   * ToPropertyKey, once, where the program's access converts the key, so an
   * unknown its conversion reads is the key. Nullish bases keep the key as
   * written: the access throws before converting it.
   */
  const keyOf = (obj, key) => (obj == null ? key : toPrimitive(key, 'string'));
  const ORDINARY_HAS_INSTANCE = Function.prototype[HAS_INSTANCE];
  /** `a instanceof b`, with a custom hook called here, so an unknown it returns is read before it becomes a boolean. */
  const instanceOf = (a, b) => {
    if (!isObject(b)) return a instanceof b;
    const hook = b[HAS_INSTANCE];
    if (hook == null) {
      if (typeof b !== 'function')
        throw new RealTypeError(
          "Right-hand side of 'instanceof' is not callable"
        );
      return apply(ORDINARY_HAS_INSTANCE, b, [a]);
    }
    const r = apply(hook, b, [a]);
    return isT(r) ? taint() : !!r;
  };
  const FUNCTION_PROTOTYPE = Function.prototype;
  /**
   * Whether `x instanceof b` only walks the prototypes of `x`, which for the
   * host's data runs nothing and cannot throw: `b` is a built-in
   * constructor with the ordinary hook and a prototype object.
   */
  const ordinaryClass = (b) => {
    if (
      !BUILT_IN.has(b) ||
      getPrototypeOf(b) !== FUNCTION_PROTOTYPE ||
      hasOwn(b, HAS_INSTANCE)
    )
      return false;
    const prototype = getOwnPropertyDescriptor(b, 'prototype');
    return prototype !== undefined && isObject(prototype.value);
  };
  const BUILTINS = new Set([
    String,
    Number,
    Boolean,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    encodeURIComponent,
    decodeURIComponent,
    encodeURI,
    decodeURI,
    escape,
    unescape,
  ]);
  const A = Array.prototype;
  /** Methods whose result depends on every element and on what a callback decided for each. */
  const ELEMENT_DEPENDENT = new PinnedSet([
    A.filter,
    A.find,
    A.findIndex,
    A.findLast,
    A.findLastIndex,
    A.some,
    A.every,
    A.reduce,
    A.reduceRight,
    A.sort,
    A.toSorted,
    A.indexOf,
    A.lastIndexOf,
    A.includes,
  ]);
  /**
   * Methods that call a function argument at once and keep none of them, by
   * where that argument stands. Not `replace`: it hands its callback to a
   * program's `Symbol.replace` as it is, and converts what it returns to
   * text, which carries any unknown itself.
   */
  const CALLBACK_AT = new PinnedMap([
    ...[
      A.filter,
      A.find,
      A.findIndex,
      A.findLast,
      A.findLastIndex,
      A.some,
      A.every,
      A.reduce,
      A.reduceRight,
      A.sort,
      A.toSorted,
      A.map,
      A.flatMap,
      A.forEach,
      Map.prototype.forEach,
      Set.prototype.forEach,
    ].map((fn) => [fn, 0]),
    [Array.from, 1],
  ]);
  /** Methods that leave their receiver and arguments as they were. */
  const PURE = new PinnedSet([
    ...ELEMENT_DEPENDENT,
    A.at,
    A.concat,
    A.entries,
    A.flat,
    A.flatMap,
    A.forEach,
    A.join,
    A.keys,
    A.map,
    A.slice,
    A.toReversed,
    A.toSpliced,
    A.toString,
    A.values,
    A.with,
    Map.prototype.get,
    Map.prototype.has,
    Map.prototype.entries,
    Map.prototype.keys,
    Map.prototype.values,
    Map.prototype.forEach,
    Set.prototype.has,
    Set.prototype.entries,
    Set.prototype.keys,
    Set.prototype.values,
    Set.prototype.forEach,
    Object.prototype.hasOwnProperty,
    Object.prototype.isPrototypeOf,
    Object.prototype.propertyIsEnumerable,
    Object.prototype.toString,
    Object.prototype.valueOf,
    Function.prototype.bind,
  ]);
  PURE.delete(A.sort);
  /** Methods that leave their receiver as it was, whatever they return. */
  const READS = new PinnedSet([
    ...PURE,
    Promise.prototype.then,
    Promise.prototype.catch,
    Promise.prototype.finally,
  ]);
  const ownFunctions = (owner) =>
    Object.getOwnPropertyNames(owner)
      .map((name) => Object.getOwnPropertyDescriptor(owner, name).value)
      .filter((value) => typeof value === 'function');
  /** Functions of the host whose result an unknown argument shapes, called bare or through their owner. */
  const NATIVE = new PinnedSet(BUILTINS);
  for (const owner of STATICS)
    for (const fn of ownFunctions(owner)) NATIVE.add(fn);
  /** Every function the host's core objects come with, on the owners and their prototypes. */
  const BUILT_IN = new PinnedSet(NATIVE);
  for (const owner of [
    ...STATICS,
    Map,
    Set,
    WeakMap,
    WeakSet,
    RegExp,
    Date,
    Error,
    Function,
  ]) {
    for (const fn of ownFunctions(owner)) BUILT_IN.add(fn);
    if (owner.prototype)
      for (const fn of ownFunctions(owner.prototype)) BUILT_IN.add(fn);
  }
  // A settled entry is known only for a primitive the program passed: any
  // object may be, or wait on, a call that rejects in a real run. Settling
  // through the stand-in takes a turn the original does not.
  const realAllSettled = Promise.allSettled;
  if (tainting)
    substitute(
      Promise,
      'allSettled',
      {
        allSettled(iterable) {
          const known = list();
          const calls = list();
          const entries = pinnedIterable(
            (function* () {
              for (const entry of iterable) {
                push(known, !isObject(entry));
                push(calls, callOf.has(entry));
                yield entry;
              }
            })()
          );
          return apply(realThen, apply(realAllSettled, this, [entries]), [
            (results) => {
              // A call's entry is the realm's record of what the host
              // handed over, data as the result itself is.
              const settled = list();
              for (let i = 0; i < results.length; i++)
                push(settled, known[i] ? results[i] : taint(2, calls[i], true));
              return setPrototypeOf(settled, ARRAY_PROTOTYPE);
            },
          ]);
        },
      }.allSettled
    );
  /** Combinators over calls pending together: their caller resumes with every result in hand. */
  const COMBINATORS = new PinnedSet([
    Promise.all,
    Promise.allSettled,
    Promise.race,
    Promise.any,
  ]);
  /** Combinators that settle with the entry that settled first, which the dry run cannot know among several. */
  const FIRST_SETTLED = new PinnedSet([Promise.race, Promise.any]);
  /**
   * Built-ins that install what they are handed under a key the call picks
   * (an accessor, a function under any key, a proxy), and those that do so
   * only given a second argument (descriptors, a reviver).
   */
  const INSTALLERS = new PinnedSet([
    Object.defineProperty,
    Object.defineProperties,
    Reflect.defineProperty,
    OBJECT_PROTOTYPE.__defineGetter__,
    OBJECT_PROTOTYPE.__defineSetter__,
    Object.fromEntries,
    Reflect.set,
    RealProxy.revocable,
  ]);
  const SECOND_INSTALLERS = new PinnedSet([Object.create, JSON.parse]);
  /**
   * Whether calling `ran` over `args` may install renderable code: it is an
   * installer, or hands one on to be called. Called `direct`ly, `args` are
   * its own, so a second installer without a second argument installs none.
   */
  const installs = (ran, args, direct) => {
    if (INSTALLERS.has(ran)) return true;
    if (SECOND_INSTALLERS.has(ran) && (!direct || args[1] !== undefined))
      return true;
    for (let i = 0; i < args.length; i++)
      if (INSTALLERS.has(args[i])) return true;
    return false;
  };
  const INSTALLER_NAMES = new PinnedSet();
  setForEach(INSTALLERS, (fn) => INSTALLER_NAMES.add(fn.name));
  const SECOND_INSTALLER_NAMES = new PinnedSet();
  setForEach(SECOND_INSTALLERS, (fn) => SECOND_INSTALLER_NAMES.add(fn.name));
  /** The same for an unknown callee, by the name it was read under. */
  const installsByName = (key, args) =>
    INSTALLER_NAMES.has(key) ||
    (SECOND_INSTALLER_NAMES.has(key) && args[1] !== undefined);
  /** Natives that call or bind their receiver over arguments they are given, so an unknown inside those is read. */
  const BORROWERS = new PinnedSet([
    Function.prototype.call,
    Function.prototype.apply,
    Function.prototype.bind,
    Reflect.apply,
    Reflect.construct,
  ]);
  // JSON.stringify writes the mark as the six characters of its escape.
  const ESCAPED_MARK = '\\u0000';
  const escaped = (res) =>
    typeof res === 'string' && includes(res, ESCAPED_MARK);
  /** Methods whose first argument is the object they change. */
  const ARGUMENT_MUTATORS = new PinnedSet([
    Object.assign,
    Object.defineProperty,
    Object.defineProperties,
    Object.setPrototypeOf,
    Object.freeze,
    Object.seal,
    Object.preventExtensions,
    Reflect.preventExtensions,
    Reflect.set,
    Reflect.defineProperty,
    Reflect.deleteProperty,
    Reflect.setPrototypeOf,
    Function.prototype.call,
    Function.prototype.apply,
  ]);
  /** A call whose arguments were unknown may have changed what it could reach. */
  const touched = (fn, obj, args) => {
    if (PURE.has(fn)) return;
    mutated(obj);
    for (let i = 0; i < args.length; i++) mutated(args[i]);
  };
  /** A call that may not happen, or not in this order, may have changed its receiver, and its target when it is one that changes its argument. */
  const guarded = (fn, obj, args) => {
    if (PURE.has(fn)) return;
    mutated(obj);
    if (ARGUMENT_MUTATORS.has(fn)) mutated(args[0]);
  };
  // A callback keeps the receiver the method gives it (`thisArg`); every
  // other argument, a function among them, is handed over as it is.
  const wrapCallback = (args, at, onDecision) => {
    const callback = args[at];
    if (typeof callback !== 'function' || proxies.has(callback)) return args;
    const wrapped = sliceArray(args);
    wrapped[at] = function (...xs) {
      const seen = hits;
      const r = apply(callback, this, xs);
      const t = isT(r);
      // What the callback reads reaches the method through its result alone.
      hits = seen;
      if (t) onDecision(r);
      return r;
    };
    return wrapped;
  };
  /**
   * The Promise constructor and Promise.try call a program function at once
   * (the executor, the callee) and turn what it throws into a rejection. A
   * stack overflow at that function's entry, before its body's own edge can
   * catch it, would vanish there. So the function runs inside an edge of
   * the prelude's, as a body does; a native that returns without entering
   * that edge overflowed entering it.
   */
  const unswallowed = (args, run) => {
    const callee = args[0];
    if (typeof callee !== 'function') return run(args);
    let reached = false;
    const edged = sliceArray(args);
    edged[0] = (...given) => {
      reached = true;
      try {
        return apply(callee, undefined, given);
      } catch (error) {
        stack.thrown ??= error;
        throw caught(error, false);
      }
    };
    const res = run(edged);
    if (!reached) horizon('stack');
    return res;
  };
  /** Iteration methods of the realm's own that BUILT_IN, built from string keys, misses. */
  const ITERATION = new PinnedSet([
    String.prototype[ITERATOR],
    getPrototypeOf(Uint8Array.prototype)[ITERATOR],
    getPrototypeOf(GENERATOR_PROTOTYPE)[ITERATOR],
    generatorReturn,
    getPrototypeOf(async function* () {}).prototype.return,
    getPrototypeOf([].values().map((x) => x)).return,
    getPrototypeOf(Iterator.from({ next: () => ({ done: true }) })).return,
  ]);
  /**
   * Whether a loop or pattern over `v` may close an iterator in program
   * code. One left abruptly calls its iterator's `return` behind the
   * completion that left it, so an overflow entering that function
   * vanishes, at a depth the real run's frames do not share. A program
   * `Symbol.iterator`, or a program `return` on an iterator that is its own
   * iterable, stands for the iterator's. Slots are read through
   * descriptors, so no getter runs; a program proxy is not read at all.
   */
  const closesInProgram = (v) => {
    if (v === null || (typeof v !== 'object' && typeof v !== 'function'))
      return false;
    if (proxies.has(v) || fenced.has(v)) return false;
    return programSlot(v, ITERATOR) || programSlot(v, 'return');
  };
  const programSlot = (v, key) => {
    for (let o = v; o !== null; o = getPrototypeOf(o)) {
      if (programProxies.has(o)) return true;
      const d = getOwnPropertyDescriptor(o, key);
      if (d === undefined) continue;
      if (!hasOwn(d, 'value')) return true;
      return (
        typeof d.value === 'function' &&
        !BUILT_IN.has(d.value) &&
        !ITERATION.has(d.value)
      );
    }
    return false;
  };
  /** Cross the horizon before an iteration over any of `values` that may close in program code. */
  const iterates = (values) => {
    if (!tainting || inexact) return;
    for (let i = 0; i < values.length; i++)
      if (closesInProgram(values[i])) return horizon('stack');
  };
  /** Built-ins that, handed the Promise constructor, make it the prototype a class's `super()` calls. */
  const EXPOSING = new PinnedSet([
    Object.setPrototypeOf,
    Reflect.setPrototypeOf,
  ]);
  /**
   * Whether `callee` is handed the Promise constructor where it may run an
   * executor of the program's that no edge wraps: `new Promise(...)` is the
   * one way in the prelude wraps. Only the arguments themselves count: the
   * callee reads an argument list or a handler object that holds it, and a
   * second read here could run program code the real run does not.
   */
  const handsPromise = (callee, args) => {
    if (BUILT_IN.has(callee) && !EXPOSING.has(callee)) return false;
    for (let i = 0; i < args.length; i++)
      if (args[i] === RealPromise) return true;
    return false;
  };
  /** A class built on the Promise constructor runs its executor in `super()`, where no edge wraps it. */
  api.hx = (heritage) => {
    vouch('hx');
    if (tainting && heritage === RealPromise) horizon('stack');
    return heritage;
  };
  api.mc = (F, ref, args, optional) => {
    vouch(optional ? 'mc?' : 'mc', ref, args);
    tick();
    if (ref === SHORT) return SHORT;
    const { o: obj, k: key, f: fn } = ref;
    if (isT(key)) {
      renderableCode = true;
      return made();
    }
    if (optional && fn == null) return SHORT;
    if (typeof fn !== 'function') {
      if (isT(obj)) return made();
      return apply(fn, obj, args);
    }
    if (proxies.has(obj)) {
      if (installsByName(key, args)) renderableCode = true;
      return apply(fn, obj, args);
    }
    if (isT(obj) || isT(fn)) {
      if (
        proxies.has(fn) ? installsByName(key, args) : installs(fn, args, true)
      )
        renderableCode = true;
      if (typeof obj === 'object' || typeof obj === 'function') {
        // The receiver or the method is partly unknown: run the method for
        // the callbacks it runs and the writes it makes, and know nothing
        // of its result.
        callUnder(() => apply(fn, obj, liftAll(args)));
        return made();
      }
      // A marked string or NaN is tainted by value; what its methods compute
      // (an index, a match, a slice without the mark) is tainted too.
      let res;
      try {
        res = apply(fn, obj, args);
      } catch {
        return made();
      }
      return isT(res) ? res : made();
    }
    if (sunk(fn, args)) return undefined;
    iterates(args);
    args = liftAll(args);
    const borrowing = BORROWERS.has(fn);
    // A borrowed native reads what the arguments hold (`includes.call([r], x)`).
    let unknownArg = borrowing ? deepT(args) : firstT(args);
    // What a borrower runs is its receiver, or Reflect's first argument.
    const ran = !borrowing
      ? fn
      : fn === apply || fn === construct
        ? args[0]
        : obj;
    if (
      tainting &&
      ((borrowing &&
        (ran === RealPromise || BORROWERS.has(ran) || EXPOSING.has(ran))) ||
        handsPromise(ran, args))
    )
      horizon('stack');
    if (installs(ran, args, !borrowing)) renderableCode = true;
    let decided;
    const callbackAt = CALLBACK_AT.get(fn);
    if (callbackAt !== undefined) {
      args = wrapCallback(args, callbackAt, (r) => {
        decided ??= r;
      });
    }
    let entries;
    if (tainting && obj === Promise && FIRST_SETTLED.has(fn)) {
      // The entries, read once as the combinator would read them.
      try {
        entries = [...args[0]];
        args = [
          pinnedIterable(
            (function* () {
              for (let i = 0; i < entries.length; i++) yield entries[i];
            })()
          ),
        ];
      } catch {
        // Not iterable: the combinator rejects as written.
      }
    }
    const seen = hits;
    let res;
    try {
      res = apply(fn, obj, args);
    } catch (error) {
      unknownArg ??= consumed(ran, seen);
      // A program function's throw is its own: its body accounts for the
      // unknowns it reads, so only a built-in's may stem from one.
      if (unknownArg === undefined || !BUILT_IN.has(ran)) throw error;
      touched(fn, obj, args);
      return made();
    }
    unknownArg ??= consumed(ran, seen);
    const argT = unknownArg !== undefined;
    if (tainting && obj === Promise && COMBINATORS.has(fn)) {
      res = settledQuiet(res);
      if (entries !== undefined && entries.length > 1) {
        // Which of several entries settles first depends on the calls
        // behind them.
        res = apply(realThen, res, [(v) => (isT(v) ? v : made())]);
      }
    }
    if (argT || decided !== undefined) {
      touched(fn, obj, args);
    } else if (writes(F)) {
      // A write under a tainted decision may not happen; one racing with
      // another call's settlement lands in an unknown order.
      guarded(fn, obj, args);
    }
    if (escaped(res)) return made();
    if (STATICS.has(obj) && argT) return made();
    if (isArray(obj) && ELEMENT_DEPENDENT.has(fn)) {
      // What a search, test, or sort over the elements yields depends on
      // every element and on what the callback decided for each.
      const unknown = deepT(obj);
      if (unknown !== undefined) return made();
    }
    if (decided !== undefined) return made();
    if (
      isArray(obj) &&
      !isObject(res) &&
      !isT(res) &&
      heldT(obj) !== undefined
    ) {
      return made();
    }
    if (argT && !isT(res)) {
      if (!isObject(res)) return made();
      U(res);
    }
    return res;
  };
  /** An unknown standing for one a built-in's own conversions read since `seen`. */
  const consumed = (fn, seen) =>
    hits !== seen && BUILT_IN.has(fn) ? taint() : undefined;
  api.call = (fn, args, optional) => {
    vouch(optional ? 'call?' : 'call', fn, args);
    tick();
    if (fn === SHORT) return SHORT;
    if (optional && fn == null) return SHORT;
    if (proxies.has(fn)) {
      // An unknown callee may install what it is handed.
      for (let i = 0; i < args.length; i++)
        if (isObject(args[i]) && !hostData.has(args[i])) renderableCode = true;
      return apply(fn, undefined, args);
    }
    if (isT(fn)) {
      // A function that captured an unknown: run it for what it writes, and
      // know nothing of its result.
      callUnder(() => apply(fn, undefined, liftAll(args)));
      return made();
    }
    if (sunk(fn, args)) return undefined;
    iterates(args);
    args = liftAll(args);
    if (
      tainting &&
      (((fn === apply || fn === construct) &&
        (BORROWERS.has(args[0]) || EXPOSING.has(args[0]))) ||
        handsPromise(fn, args))
    )
      horizon('stack');
    const borrowing = fn === apply || fn === construct;
    if (installs(borrowing ? args[0] : fn, args, !borrowing))
      renderableCode = true;
    let unknownArg = firstT(args);
    const seen = hits;
    let res;
    try {
      res = apply(fn, undefined, args);
    } catch (error) {
      unknownArg ??= consumed(fn, seen);
      if (unknownArg !== undefined && NATIVE.has(fn)) return made();
      throw error;
    }
    // An error a constructor called without `new` built is the program's.
    if (ERROR_CONSTRUCTORS.has(fn)) ownText.add(res);
    unknownArg ??= consumed(fn, seen);
    if (escaped(res)) return made();
    if (unknownArg !== undefined && NATIVE.has(fn)) {
      touched(fn, undefined, args);
      // Boolean converts nothing, so it returns for every argument.
      return isT(res) ? res : fn === RealBoolean ? taint() : made();
    }
    return res;
  };
  api.nw = (constructor, args) => {
    vouch('nw');
    tick();
    if (proxies.has(constructor)) return construct(constructor, args);
    iterates(args);
    args = liftAll(args);
    const res =
      tainting && constructor === RealPromise
        ? unswallowed(args, (given) => construct(RealPromise, given))
        : construct(constructor, args);
    if (isPrototypeOf(ERROR_PROTOTYPE, res)) ownText.add(res);
    // An unknown anywhere in the arguments shapes what was built: a
    // collection's size and keys, a pattern, a function's body.
    const unknown = isT(constructor) ? constructor : deepT(args);
    if (unknown !== undefined) U(res);
    return res;
  };
  // The record: plain JSON with every tainted stretch marked structurally,
  // encoded as the transport's JSON.stringify would see the input. A
  // function is an object to JSON.stringify: its toJSON is honored.
  const toJSONOf = (value, key) => {
    if (
      value === null ||
      (typeof value !== 'object' && typeof value !== 'function')
    )
      return value;
    const toJSON = value.toJSON;
    return typeof toJSON === 'function' ? apply(toJSON, value, [key]) : value;
  };
  /**
   * Whether an object is plain data, which the transport encodes as its own
   * keys; anything else (a class instance, a boxed primitive, a schema the
   * worker converts) is not known here. JSON.stringify never asks for a
   * prototype, so program code that runs to answer (a proxy's trap) is a
   * side effect the real run will not have, and the record ends there.
   */
  const plain = (value, walk) => {
    const before = ticks;
    const proto = getPrototypeOf(value);
    if (ticks !== before) walk.trapped = true;
    return proto === OBJECT_PROTOTYPE || proto === null;
  };
  const encodeValue = (raw, key, path, taintList, depth, walk) => {
    // Every value costs the record at least a byte, and a string the
    // characters it keeps. The walk ends as the cost passes the byte budget:
    // the input could not be recorded whole either way.
    if (++walk.bytes > RECORD_BYTES) return undefined;
    const value = isT(raw) ? raw : toJSONOf(raw, key);
    if (isT(value)) {
      if (typeof value === 'string') {
        const parts = split(value, MARK);
        const segments = list();
        for (let i = 0; i < parts.length; i++) {
          if (i % 2 === 1) {
            walk.bytes++;
            push(segments, { $gap: true });
          } else if (parts[i] !== '') {
            const kept = slice(parts[i], 0, STRING_CAP);
            walk.bytes += kept.length;
            push(segments, kept);
          }
          if (walk.bytes > RECORD_BYTES) return undefined;
        }
        push(taintList, { path });
        return { $gaps: segments };
      }
      push(taintList, { path });
      return { $gap: true };
    }
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'number') {
      // JSON writes a non-finite number as null.
      if (value - value !== 0) walk.odd = true;
      return value;
    }
    if (typeof value === 'string') {
      walk.bytes += value.length < STRING_CAP ? value.length : STRING_CAP;
      if (walk.bytes > RECORD_BYTES) return undefined;
      // The kernel's decoder refuses a lone surrogate at issue.
      if (!isWellFormed(value)) walk.odd = true;
      if (value.length <= STRING_CAP) return value;
      // The kernel refuses a request over 10 MiB. What the record carries is
      // under RECORD_BYTES characters, 3 MiB as UTF-8; what it cuts off may
      // take 6 bytes a character as JSON.
      walk.cut += value.length - STRING_CAP;
      if (walk.cut > 1000000) walk.odd = true;
      // A string the record cannot carry whole is known only as far as it goes.
      push(taintList, { path });
      return {
        $gaps: [slice(value, 0, STRING_CAP), { $gap: true }],
      };
    }
    if (typeof value === 'undefined' || typeof value === 'function')
      return undefined;
    // Only an ancestor makes a cycle; an object reached twice is written
    // twice, as JSON.stringify writes it.
    if (typeof value !== 'object' || depth > 32 || walk.ancestors.has(value)) {
      // A BigInt or a cycle the transport throws on; a symbol it omits.
      if (typeof value !== 'symbol') walk.odd = true;
      push(taintList, { path });
      return { $gap: true };
    }
    walk.ancestors.add(value);
    let out;
    // An array is read as JSON.stringify reads it: its length once, then
    // by index.
    if (isArray(value)) {
      out = list();
      const length = value.length;
      for (let index = 0; index < length; index++) {
        const encoded = encodeValue(
          value[index],
          '' + index,
          path + '[' + index + ']',
          taintList,
          depth + 1,
          walk
        );
        if (walk.bytes > RECORD_BYTES) return undefined;
        push(out, encoded === undefined ? null : encoded);
      }
    } else if (!plain(value, walk)) {
      walk.odd = true;
      push(taintList, { path });
      out = { $gap: true };
    } else {
      out = { __proto__: null };
      const names = objectKeys(value);
      for (let i = 0; i < names.length; i++) {
        const name = names[i];
        if (!isWellFormed(name)) walk.odd = true;
        const encoded = encodeValue(
          value[name],
          name,
          path === '' ? name : path + '.' + name,
          taintList,
          depth + 1,
          walk
        );
        if (walk.bytes > RECORD_BYTES) return undefined;
        if (encoded !== undefined) out[name] = encoded;
      }
    }
    walk.ancestors.delete(value);
    return out;
  };
  const recordCall = (site, F, path, raw) => {
    if (halted) return new RealPromise(() => {});
    unexamined();
    checkPath();
    // The kernel refuses a call while its calls in flight reach a count or
    // their inputs a byte total; real calls stay in flight longer than
    // recorded ones, so only what was issued bounds them. A refused call
    // throws.
    if (++issued > limits.outstandingCalls) {
      horizon('cap');
      mayThrow();
    }
    const task = tasks.has(join(path, '.'));
    // Before the input is read: reading it may touch an unknown it holds,
    // which taints only that field. A call issued while every dispatch slot
    // is taken may wait for one, and never dispatch if the run ends first.
    // A Task neither takes a slot nor waits for one.
    let slotsTaken = 0;
    for (let i = 0; i < pending.length; i++) if (!pending[i].task) slotsTaken++;
    const seen = varied() || (!task && slotsTaken >= dispatchSlots);
    if (raw === undefined) raw = {};
    if (task && !isT(raw)) {
      if (raw === null || typeof raw !== 'object' || isArray(raw))
        throw new RealTypeError('Task requires an object argument');
      // Launch options the worker strips before the call reaches the host.
      raw = { ...raw };
      delete raw.await;
      delete raw.run_in_background;
      // The worker serializes its copy at launch, a turn or more later, by
      // which time what a field holds by reference may have changed.
      const keys = objectKeys(raw);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (raw[key] !== null && typeof raw[key] === 'object' && !isT(raw[key]))
          raw[key] = taint();
      }
    }
    // The worker checks and converts an output schema with zod before it
    // issues the call. That runs program code (a z.lazy getter, a hook on
    // z.ZodObject) the dry run never runs, and throws for an output that is
    // not a schema, which an unknown input may hold.
    if (task && (isT(raw) || raw.output !== undefined)) {
      tampered = true;
      mayThrow();
    }
    const taintList = list();
    // The input is the transport's only when it is plain JSON the kernel
    // takes as it is: an object of plain data, no accessor or toJSON run, no
    // value the transport throws on or writes otherwise. Program code that
    // runs during the walk (a getter, a trap) crosses the horizon at once.
    const walk = {
      ancestors: new PinnedSet(),
      bytes: 0,
      cut: 0,
      trapped: false,
      odd: false,
    };
    walking++;
    let input;
    try {
      input = encodeValue(raw, '', '', taintList, 0, walk);
    } finally {
      walking--;
    }
    // A trap the transport never runs changed state only this run has.
    if (walk.trapped) {
      halt(ST.Budget);
      return new RealPromise(() => {});
    }
    if (input === null || typeof input !== 'object' || isArray(input)) {
      input = {};
      push(taintList, { path: '' });
      walk.odd = true;
    }
    const json = walk.bytes > RECORD_BYTES ? undefined : serialize(input);
    // What a string cut short holds past the cut is up to three bytes a unit.
    issuedBytes +=
      json === undefined ? Infinity : utf8Length(json) + 3 * walk.cut;
    if (issuedBytes > limits.inputBytes) {
      horizon('cap');
      mayThrow();
    }
    if (walk.odd) {
      horizon('input');
      mayThrow();
    }
    if (inexact) {
      taintList.length = 0;
      push(taintList, { path: '' });
    }
    const bytes = json === undefined ? Infinity : json.length;
    if (recordedBytes + bytes > RECORD_BYTES) {
      halt(ST.Budget);
      return new RealPromise(() => {});
    }
    recordedBytes += bytes;
    divergences++;
    const entry = {
      site,
      path,
      input,
      taint: taintList,
      conditional: !certain(F),
      // Crossing the horizon while this call is issued, by a walk that ran
      // program code as well, leaves the call itself past it.
      observed: seen || tampered || undefined,
      settled: settlements || undefined,
    };
    push(record, entry);
    if (record.length >= CALL_BUDGET) {
      entry.observed = true;
      halt(ST.Budget);
      return new RealPromise(() => {});
    }
    let call;
    const result = new RealPromise((resolve) => {
      for (let i = 0; i < pending.length; i++) pending[i].overlapped = true;
      call = {
        resolve,
        site,
        entry,
        overlapped: pending.length > 0,
        exempt: false,
        settled: false,
        task,
      };
      push(pending, call);
      push(issuedCalls, call);
    });
    callOf.set(result, call);
    void pump();
    if (!task) return result;
    // The worker launches a Task, a host op that reads the call path, from
    // the first of its three methods called or two microtasks after the
    // call, whichever comes first.
    void apply(realThen, apply(promiseResolve, RealPromise, []), [
      () =>
        apply(realThen, apply(promiseResolve, RealPromise, []), [checkPath]),
    ]);
    // The worker hands back a thenable for a Task, not a promise: awaiting it
    // or calling its three methods is the worker's; any other look at it is
    // the prelude's.
    const thenable = fence(
      { __proto__: null },
      {
        __proto__: null,
        then: fence(
          {
            then: (onFulfilled, onRejected) => {
              checkPath();
              return result.then(onFulfilled, onRejected);
            },
          }.then
        ),
        catch: fence(
          {
            catch: (onRejected) => {
              checkPath();
              return result.catch(onRejected);
            },
          }.catch
        ),
        finally: fence(
          {
            finally: (onFinally) => {
              checkPath();
              return result.finally(onFinally);
            },
          }.finally
        ),
        [TO_STRING_TAG]: 'Promise',
      }
    );
    callOf.set(thenable, call);
    return thenable;
  };
  // The binding tree the recorder reports: nested null-prototype objects
  // whose leaves are the tools, shaped like the worker's own.
  const LEAF = Symbol('tool');
  const tree = Object.create(null);
  for (const path of toolPaths) {
    let node = tree;
    for (let i = 0; i < path.length - 1; i++) {
      node = node[path[i]] ??= Object.create(null);
    }
    node[path[path.length - 1]] = LEAF;
  }
  const extended = (path, key) => {
    const longer = sliceArray(path);
    push(longer, key);
    return longer;
  };
  // A leaf is shaped as the worker's, an arrow function of one defaulted
  // parameter, so any look but its source answers as the worker's does.
  const leaf = (site, F, path) => {
    const proxy = new RealProxy((input = {}) => {}, {
      __proto__: null,
      apply: (_target, _this, args) => recordCall(site, F, path, args[0]),
    });
    views.add(proxy);
    return proxy;
  };
  const view = (site, F, node, path) => {
    const members = objectCreate(null);
    const member = (key) =>
      (members[key] ??=
        node[key] === LEAF
          ? leaf(site, F, extended(path, key))
          : view(site, F, node[key], extended(path, key)));
    const proxy = new RealProxy(node, {
      get(target, key) {
        if (typeof key !== 'string') return getProperty(target, key);
        if (!hasOwn(target, key)) {
          const missing = extended(path, key);
          const error = new RealTypeError(unknownBinding);
          ownText.add(error);
          // A key no result computed, read where every real run reads it
          // and computes what this run did.
          if (tainting && site !== undefined && !isT(key) && !varied())
            unbound.set(error, {
              site,
              path: missing,
              callee: staticCallees.get(site),
              settled: settlements || undefined,
            });
          throw error;
        }
        return member(key);
      },
      // Stated, so a trap the program adds to Object.prototype is not the
      // view's: the run's bindings are the dry run's, and so is each answer.
      has: hasProperty,
      ownKeys,
      getOwnPropertyDescriptor(target, key) {
        const descriptor = getOwnPropertyDescriptor(target, key);
        return (
          descriptor && { __proto__: null, ...descriptor, value: member(key) }
        );
      },
      set: () => false,
      defineProperty: () => false,
      deleteProperty: () => false,
    });
    views.add(proxy);
    return proxy;
  };
  const noop = () => {};
  // text, image, and notify stay the worker's own: their rendering, checks
  // and output budget are the real run's. exit must flush the record first.
  if (tainting)
    substitute(
      globalThis,
      'exit',
      {
        exit() {
          halt(ST.Exited);
        },
      }.exit
    );
  // Code built from a string at run time is never instrumented, so building
  // it ends the record, as a direct eval does: through `Function`, any
  // function's `constructor`, or an indirect eval.
  function DryFunction() {
    halt(ST.Budget);
    return function () {};
  }
  Object.defineProperties(DryFunction, {
    name: { __proto__: null, value: 'Function' },
    length: { __proto__: null, value: 1 },
    prototype: { __proto__: null, value: Function.prototype },
  });
  if (tainting) {
    const members = {
      __proto__: null,
      prototype: Function.prototype,
      [HAS_INSTANCE]: Function.prototype[HAS_INSTANCE],
    };
    place(
      Function.prototype,
      'constructor',
      substitute(globalThis, 'Function', DryFunction, members)
    );
    substitute(globalThis, 'eval', (_code) => halt(ST.Budget));
    for (const fn of [
      async function () {},
      function* () {},
      async function* () {},
    ])
      substitute(getPrototypeOf(fn), 'constructor', DryFunction);
  }
  // A proxy's traps run wherever the engine asks them, a sink's rendering
  // included, and a trap that is a bound built-in runs no program code the
  // dry run could notice: making one may install code where rendering looks.
  function DryProxy(target, handler) {
    renderableCode = true;
    // A proxy over the Promise constructor constructs it unwrapped.
    if (target === RealPromise) horizon('stack');
    const proxy = new.target
      ? construct(RealProxy, [target, handler])
      : apply(RealProxy, undefined, [target, handler]);
    programProxies.add(proxy);
    return proxy;
  }
  // Owned, writable and configurable, as the worker's is, so a read of it
  // is unknown rather than a proxy made where no horizon sees it.
  defineProperty(DryProxy, 'revocable', {
    __proto__: null,
    value: RealProxy.revocable,
    writable: true,
    configurable: true,
  });
  if (tainting) substitute(globalThis, 'Proxy', DryProxy);
  const timers = list();
  let timerId = 0;
  let draining = false;
  // A timer fires at a point the dry run cannot place, so its callback runs
  // under taint and anything it decides is conditional, and fires at once.
  const drain = () => {
    if (draining) return;
    draining = true;
    while (timers.length) {
      observed = true;
      const t = timers[0];
      removeAt(timers, 0);
      // The record is the receiver, as the worker's timer record is.
      callUnder(() => apply(t.timer.callback, t.timer, t.timer.args));
    }
    draining = false;
  };
  // The worker schedules and clears a timer with a host op, which reads the
  // call path.
  const schedule = (fn, args, repeat) => {
    if (typeof fn !== 'function')
      throw new RealTypeError('Timers require a function');
    checkPath();
    const id = ++timerId;
    const timer = { callback: fn, args, repeat };
    push(timers, { id, timer });
    if (repeat) push(timers, { id, timer });
    void apply(realThen, apply(promiseResolve, RealPromise, []), [drain]);
    return id;
  };
  const clear = (id) => {
    checkPath();
    for (let i = timers.length - 1; i >= 0; i--)
      if (timers[i].id === id) removeAt(timers, i);
  };
  if (tainting)
    for (const [name, impl] of [
      [
        'setTimeout',
        { setTimeout: (fn, _d, ...args) => schedule(fn, args, false) },
      ],
      [
        'setInterval',
        { setInterval: (fn, _d, ...args) => schedule(fn, args, true) },
      ],
      ['clearTimeout', { clearTimeout: (id) => clear(id) }],
      ['clearInterval', { clearInterval: (id) => clear(id) }],
    ]) {
      const fire = impl[name];
      // Constructible, with a prototype, exactly when the worker's is.
      substitute(
        globalThis,
        name,
        hasOwn(globalThis[name], 'prototype')
          ? {
              [name]: function (...args) {
                return apply(fire, undefined, args);
              },
            }[name]
          : fire
      );
    }
  const RealDate = Date;
  // Shaped like the real constructor: a plain function named Date whose
  // instances are its own, so neither the prototype chain nor an instance's
  // constructor hands back the real clock.
  // The clock is unknown under taint.
  function DryDate(...args) {
    if (!new.target || args.length === 0) return taint();
    return construct(RealDate, args, new.target);
  }
  // Instances are the real Date's own, so only the constructor and its
  // clock are the prelude's.
  defineProperty(DryDate, 'prototype', {
    __proto__: null,
    value: RealDate.prototype,
    writable: false,
  });
  if (tainting) {
    place(
      RealDate.prototype,
      'constructor',
      substitute(globalThis, 'Date', DryDate, {
        __proto__: null,
        prototype: RealDate.prototype,
        now: fence(() => taint()),
        parse: RealDate.parse,
        UTC: RealDate.UTC,
        [HAS_INSTANCE]: Function.prototype[HAS_INSTANCE],
      })
    );
    substitute(Math, 'random', () => taint());
    // A real run calls back whenever it collects what was registered.
    substitute(
      FinalizationRegistry.prototype,
      'register',
      {
        register() {
          observed = true;
        },
      }.register
    );
    substitute(
      WeakRef.prototype,
      'deref',
      {
        deref() {
          return taint();
        },
      }.deref
    );
  }
  // An input still streaming is unknown under taint.
  const dryInputs =
    complete || !tainting
      ? realInputs
      : new RealProxy(realInputs, {
          get(target, key) {
            if (
              typeof key === 'string' &&
              !hasOwn(target, key) &&
              key !== 'then' &&
              key !== 'toJSON'
            )
              return taint();
            return getProperty(target, key);
          },
        });
  /**
   * The operations the dry run vouches for, by shape: the operation, then
   * the kinds of what it acts on (`kindOf`). They are the operations measured
   * refusals run before the calls refused, and dryRun.operands.test.ts
   * checks each against the worker over every class of operand its shape
   * admits. Before the horizon an operation of any other shape crosses it,
   * so no refusal rests on how the prelude runs anything else. A hook called
   * without operands (`sv` in an optional chain, `set`, `typeof`) has the
   * shape `op:?`, which no entry holds: any optional chain or property write
   * crosses. A function's return (`ret`) of an ordinary call's native
   * promise, a primitive no unknown made, or plain data is vouched when it
   * merges nothing: with no decision open it hands the value back as it
   * is, and resolving an async function's promise with any of them reads
   * no `then` the program wrote. A returned function, or an object with a
   * method or getter (a thenable among them), is not plain data, so its
   * return has a shape no entry holds. A branch (`b`) or a loop's test
   * (`loop`) on a boolean is vouched: a boolean is never unknown, so the arm
   * taken is every real run's, and testing it runs no program code. So is a
   * read of a plain array's property (`idx:arr`), as of a plain object's,
   * under a number key too, as a counted loop indexes it: turning a number
   * into a key runs no program code. So are the numeric
   * operators on two numbers (`bin`), a `+` of a string and a number, whose
   * conversion of the number is native, and an update's conversion (`n`) and
   * step (`u`) of one: none converts an object or a BigInt, so none runs
   * program code or throws, and a `valueOf` on an object operand makes its
   * shape one no entry holds. Operands are never unknown, so no decision is
   * open: `w` and `x` hand back what they get, `e` closes a decision made on
   * a known value, and `wd` lets the write it guards happen as written (Bun
   * prints a top-level `const f = () => {}` as that write); and no shape
   * borrows a call or catches a `RangeError`. An async callee turns an
   * overflow into a rejection no one reads, which the stack rules catch
   * (`unexamined`), so a refusal rests on them. Besides those, `frame`,
   * `siteView`, `tick` and `mt` touch only the prelude's state; `cut`
   * merges only after a divergence, and what it merges reads as unknown;
   * the hooks a merge calls (`T`, `U`, `Ur`, `Ua`, `Tg`, `Ug`) run only once
   * a decision on an unknown closed, past the horizon; `hz` and `ev` end the
   * trusted prefix themselves.
   */
  const VOUCHED = new PinnedSet([
    'ex:callP',
    'iter:arr',
    'mg:fn:Promise[skey]',
    'mg:fn:Object[skey]',
    'mg:realm:JSON[skey]',
    'mg:callP[skey]',
    'mg:str[skey]',
    'mg:num[skey]',
    'mg:arr[skey]',
    'idx:obj[skey]',
    'idx:arr[skey]',
    'idx:arr[nkey]',
    'idx:realm:inputs[skey]',
    's:str',
    'bin:+:str,str',
    'bin:+:str,num',
    'bin:+:num,str',
    'bin:+:num,num',
    'bin:-:num,num',
    'bin:*:num,num',
    'bin:/:num,num',
    'bin:%:num,num',
    'bin:**:num,num',
    'bin:<:num,num',
    'bin:<=:num,num',
    'bin:>:num,num',
    'bin:>=:num,num',
    'bin:==:num,num',
    'bin:!=:num,num',
    'bin:===:num,num',
    'bin:!==:num,num',
    'n:num',
    'u:num',
    'b:bool',
    'loop:bool',
    'ret:callP',
    'ret:str',
    'ret:num',
    'ret:bool',
    'ret:null',
    'ret:arr',
    'ret:obj',
    'sp:str',
    'lit:arr',
    'mc:String.prototype.charCodeAt@str(num)',
    'mc:String.prototype.padStart@str(num,str)',
    'mc:String.prototype.slice@str(num,num)',
    'mc:String.prototype.replace@str(inst:RegExp,str)',
    'mc:Number.prototype.toString@num(num)',
    'mc:Array.prototype.map@arr(fn:prog)',
    'mc:Array.prototype.join@arr(str)',
    'mc:Array.prototype.push@arr(str)',
    'mc:Object.entries@fn:Object(obj)',
    'mc:JSON.stringify@realm:JSON(str)',
    'mc:JSON.stringify@realm:JSON(obj,null,num)',
    'mc:Promise.prototype.then@callP(fn:text)',
    'mc:Promise.prototype.then@callP(fn:prog)',
    'call:prog()',
    'call:prog(str,str)',
    'call:text(str)',
    'call:String(inst:TypeError)',
    'caught:inst:TypeError',
  ]);
  /** The realm's functions the vouched shapes name, as the program finds them. */
  const NAMES = new PinnedMap(
    [
      'Promise',
      'Object',
      'String',
      'text',
      'Promise.prototype.then',
      'String.prototype.charCodeAt',
      'String.prototype.padStart',
      'String.prototype.slice',
      'String.prototype.replace',
      'Number.prototype.toString',
      'Array.prototype.map',
      'Array.prototype.join',
      'Array.prototype.push',
      'Object.entries',
      'JSON.stringify',
    ].map((path) => [
      split(path, '.').reduce((owner, key) => owner[key], globalThis),
      path,
    ])
  );
  /** A function's name in a shape: its realm path, `prog` for one the program wrote, `fence` for a stand-in, `?` otherwise. */
  const calleeOf = (f) => {
    if (typeof f !== 'function') return '?';
    const name = NAMES.get(f);
    if (name !== undefined) return name;
    if (fenced.has(f)) return 'fence';
    if (proxies.has(f) || uncertain.has(f) || views.has(f)) return '?';
    const source = sourceOf(f);
    return slice(source, -NATIVE_BODY.length) === NATIVE_BODY ||
      slice(source, 0, 5) === 'class'
      ? '?'
      : 'prog';
  };
  /**
   * Whether `v` is plain data all the way down: arrays of index keys and
   * objects of data properties, on the realm's own prototypes, ending in
   * primitives that are not unknown. A shared or circular part counts once.
   */
  const plainData = (v) => {
    let budget = 1000;
    const seen = new PinnedSet();
    const walk = (x, depth) => {
      if (--budget < 0) return false;
      switch (typeof x) {
        case 'string':
          return !includes(x, MARK);
        case 'number':
          return x === x;
        case 'function':
          return false;
        case 'object':
          break;
        default:
          return true;
      }
      if (x === null || seen.has(x)) return true;
      if (depth > 8 || opaque(x)) return false;
      seen.add(x);
      const array = isArray(x);
      const prototype = getPrototypeOf(x);
      if (
        array
          ? prototype !== ARRAY_PROTOTYPE
          : prototype !== OBJECT_PROTOTYPE && prototype !== null
      )
        return false;
      const keys = ownKeys(x);
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (typeof key === 'symbol') return false;
        if (array && key !== 'length' && key !== '' + (key >>> 0)) return false;
        const d = getOwnPropertyDescriptor(x, key);
        if (!hasOwn(d, 'value') || !walk(d.value, depth + 1)) return false;
      }
      return true;
    };
    return walk(v, 0);
  };
  /** Objects the prelude made or tracks, and the worker's `inputs` proxy, whose kind no shape names. */
  const opaque = (x) =>
    x === dryInputs ||
    proxies.has(x) ||
    programProxies.has(x) ||
    uncertain.has(x) ||
    views.has(x) ||
    fenced.has(x) ||
    callOf.has(x);
  /** Whether every own property of `v` holds data, `stack` aside (the prelude owns an error's stack hook). */
  const ownData = (v) => {
    const keys = ownKeys(v);
    for (let i = 0; i < keys.length; i++) {
      if (keys[i] === 'stack') continue;
      if (!hasOwn(getOwnPropertyDescriptor(v, keys[i]), 'value')) return false;
    }
    return true;
  };
  const INSTANCES = new PinnedMap([
    [TypeError.prototype, 'inst:TypeError'],
    [RegExp.prototype, 'inst:RegExp'],
  ]);
  /**
   * An operand's kind in a shape: `str` and `num` (no unknown made them),
   * `bool`, `null`, `fn:<callee>` (`calleeOf`), `callP` (an ordinary call's native
   * promise), `realm:JSON` and `realm:inputs` (the worker's own objects),
   * `arr` and `obj` (`plainData`), `inst:TypeError` and `inst:RegExp` (an
   * instance holding only data), and `?` for anything else: an unknown,
   * `undefined`, a BigInt, a Task's thenable, any other object.
   */
  const kindOf = (v) => {
    switch (typeof v) {
      case 'string':
        return includes(v, MARK) ? '?' : 'str';
      case 'number':
        return v === v ? 'num' : '?';
      case 'boolean':
        return 'bool';
      case 'function':
        return 'fn:' + calleeOf(v);
      case 'object':
        break;
      default:
        return '?';
    }
    if (v === null) return 'null';
    if (callOf.has(v) && !fenced.has(v)) return 'callP';
    if (v === RealJSON) return 'realm:JSON';
    if (v === dryInputs) return 'realm:inputs';
    if (opaque(v)) return '?';
    if (plainData(v)) return isArray(v) ? 'arr' : 'obj';
    const instance = INSTANCES.get(getPrototypeOf(v));
    return instance !== undefined && ownData(v) ? instance : '?';
  };
  const argsOf = (args) => {
    if (!isArray(args) || args.length > 3) return '(?)';
    let out = '(';
    for (let i = 0; i < args.length; i++)
      out += (i > 0 ? ',' : '') + kindOf(args[i]);
    return out + ')';
  };
  /** A property key's kind in a shape: `skey` and `nkey` (no unknown made them), `?` for anything else. */
  const keyKindOf = (k) => {
    const kind = kindOf(k);
    return kind === 'str' ? 'skey' : kind === 'num' ? 'nkey' : '?';
  };
  const shapeOf = (op, a, b, c) => {
    switch (op) {
      case 'mg':
      case 'idx':
        return `${op}:${kindOf(a)}[${keyKindOf(b)}]`;
      case 'mc':
        return `mc:${calleeOf(a.f)}@${kindOf(a.o)}${argsOf(b)}`;
      case 'call':
        return `call:${calleeOf(a)}${argsOf(b)}`;
      case 'bin':
        return `bin:${c}:${kindOf(a)},${kindOf(b)}`;
      default:
        return `${op}:${kindOf(a)}`;
    }
  };
  /** Cross the horizon before an operation the dry run does not vouch for. */
  const vouch = (op, a, b, c) => {
    if (tainting && !varied() && !VOUCHED.has(shapeOf(op, a, b, c)))
      horizon('unvouched');
  };
  // The call path the program starts from, which `pathChanged` compares against.
  if (tainting) pristinePath = callPathState();
  return Object.freeze(
    Object.assign(api, {
      tools: tainting ? view(undefined, rootFrame, tree, []) : realTools,
      siteView: tainting
        ? (site, F) => view(site, F, tree, [])
        : (site) => realScriptTools(site),
      inputs: dryInputs,
      flush: tainting ? flush : noop,
      /** The program's end, observed through the original `then`: the envelope is not the program's handler. */
      ended: (run) => {
        return apply(realThen, run, [
          () => api.flush(ST.Done),
          (error) => {
            api.flush(ST.Failed, error);
            throw error;
          },
        ]);
      },
    })
  );
}
