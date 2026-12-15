// src/proto/types/json.ts
function parseJson(text) {
  return JSON.parse(text);
}

// src/proto/types/guard.ts
function isObj(x) {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}
var isStr = (x) => typeof x === "string";
var isNum = (x) => typeof x === "number" && Number.isFinite(x);
var isInt = (x) => Number.isSafeInteger(x);
var isBool = (x) => typeof x === "boolean";
var isNull = (x) => x === null;
function isJson(x, depth = 0) {
  if (depth > 64) return false;
  if (x === null || typeof x === "boolean" || typeof x === "string") return true;
  if (typeof x === "number") return Number.isFinite(x);
  if (Array.isArray(x)) return x.every((e) => isJson(e, depth + 1));
  if (isObj(x)) return Object.values(x).every((e) => isJson(e, depth + 1));
  return false;
}
function oneOf(...vals) {
  return (x) => typeof x === "string" && vals.includes(x);
}
function arrayOf(g) {
  return (x) => Array.isArray(x) && x.every((e) => g(e));
}
function recordOf(g) {
  return (x) => isObj(x) && Object.values(x).every((e) => g(e));
}
function orNull(g) {
  return (x) => x === null || g(x);
}
function obj(req, opt) {
  return (x) => {
    if (!isObj(x)) return false;
    for (const [k, g] of Object.entries(req)) if (!(k in x) || !g(x[k])) return false;
    if (opt !== void 0) {
      for (const [k, g] of Object.entries(opt)) if (k in x && x[k] !== void 0 && !g(x[k])) return false;
    }
    return true;
  };
}

// src/proto/types/messages.ts
var PROTO = 1;
var DEFAULT_CREDIT = 4;
var isMsg = (x) => isObj(x) && isInt(x["v"]) && isStr(x["type"]) && (x["id"] === void 0 || x["id"] === null || isInt(x["id"])) && (x["re"] === void 0 || x["re"] === null || isInt(x["re"])) && "b" in x;
var intOrNull = orNull(isInt);
var isVersion = (x) => isStr(x) && /^\d+\.\d+$/.test(x);
function major(v) {
  if (v === void 0 || !isVersion(v)) return null;
  return Number(v.slice(0, v.indexOf(".")));
}
var isRecShape = obj(
  { k: isStr, h: isInt, seq: isInt, src: isStr, b: isObj },
  { node: intOrNull, lb: intOrNull, ep: intOrNull, t: intOrNull }
);
var isRec = (x) => isRecShape(x) && (x.t === void 0 || x.t === null || isInt(x.lb) && isInt(x.ep));
var isNoticeBody = obj({ level: oneOf("info", "warn", "error"), code: isStr, text: isStr });
var isNoticeRec = (x) => isRec(x) && x.k === "notice" && isNoticeBody(x.b);
var isMinMax = obj({ min: isNum, max: isNum });
var isMinMaxAgg = (x) => {
  if (!isObj(x) || !intOrNull(x["node"]) || !isInt(x["from_h"]) || !isInt(x["to_h"])) return false;
  const fields = Object.entries(x).filter(([k]) => k !== "node" && k !== "from_h" && k !== "to_h");
  return fields.length > 0 && fields.every(([, v]) => isMinMax(v));
};
var isLeadNowAgg = (x) => obj({ h: isInt, lb: isInt, ep: isInt, t: isInt, bound_us: isNum, origin: isStr })(x) || obj({ h: isInt, unmapped: (u) => u === true })(x);
var isCountAgg = obj({ node: intOrNull, from_h: isInt, to_h: isInt, n: isInt });
var AGG_GUARDS = {
  none: isRec,
  last: isRec,
  minmax: isMinMaxAgg,
  lead_now: isLeadNowAgg,
  count: isCountAgg
};
var RECEIVED_GUARDS = {
  welcome: obj({
    proto: isInt,
    engine: isStr,
    cables: recordOf(isVersion),
    parts: recordOf(isVersion),
    take: orNull(obj({ id: isStr, inputs: oneOf("live", "script", "log"), pacing: oneOf("wall", "none"), h: isInt })),
    host: oneOf("cpython", "pyodide"),
    roots: arrayOf(isStr)
  }),
  "graph.state": obj({
    modules: arrayOf(obj({ name: isStr, kind: isStr }, { group: isStr, params: isObj })),
    cables: arrayOf(
      (x) => Array.isArray(x) && x.length === 2 && x.every((e) => isStr(e) && e.includes("."))
    )
  }, { groups: arrayOf(obj({ name: isStr, kind: isStr })) }),
  "param.state": obj({ path: isStr, value: isJson }),
  "transport.state": obj(
    {
      inputs: oneOf("live", "script", "log"),
      pacing: oneOf("wall", "none"),
      state: oneOf("idle", "run", "pause"),
      speed: isNum,
      h: isInt,
      finished: isBool
    },
    { end_h: orNull(isInt), take_log_bytes: isInt }
  ),
  data: obj({ sid: isInt, recs: Array.isArray, upto_h: isInt, dropped: isInt }),
  // A JSON.parse result is JSON by construction; its shape is the asking pane's to guard.
  r: (x) => x !== void 0,
  notice: isNoticeRec,
  error: obj({ code: isStr, text: isStr }, { re: orNull(isInt) })
};
function isReceivedType(t2) {
  return Object.prototype.hasOwnProperty.call(RECEIVED_GUARDS, t2);
}

// src/proto/conn/client.ts
var ClientError = class extends Error {
  constructor(body) {
    super(`${body.code}: ${body.text}`);
    this.body = body;
  }
};
var ProtocolClient = class {
  constructor(factory, opts) {
    this.factory = factory;
    this.opts = opts;
  }
  transport = null;
  state_ = "idle";
  nextId = 1;
  nextSid = 1;
  subs = /* @__PURE__ */ new Map();
  pending = /* @__PURE__ */ new Map();
  listeners = /* @__PURE__ */ new Map();
  stateListeners = /* @__PURE__ */ new Set();
  problemListeners = /* @__PURE__ */ new Set();
  welcomeWaiter = null;
  reconnectTimer = null;
  closedByUser = false;
  refused = false;
  // the engine refused hello (`error` before welcome): terminal, no automatic reconnect
  connecting = null;
  /** Each transport gets a generation; events from an older one (a late close, a late message) are ignored. */
  gen = 0;
  stats = { received: 0, bad: 0, credit_exceeded: 0, unknown_sid: 0, sent: 0 };
  welcome = null;
  get state() {
    return this.state_;
  }
  // ---- connection ----
  /** Opens the connection; while one is being opened, returns that attempt; while open, the welcome. */
  connect() {
    if (this.state_ === "open" && this.welcome !== null) return Promise.resolve(this.welcome);
    if (this.connecting !== null) return this.connecting;
    this.closedByUser = false;
    this.refused = false;
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const p = this.attempt().finally(() => {
      if (this.connecting === p) this.connecting = null;
    });
    this.connecting = p;
    return p;
  }
  async attempt() {
    const g = ++this.gen;
    this.setState("connecting");
    const t2 = await this.factory({
      message: (text) => {
        if (g === this.gen) this.onText(text);
      },
      closed: (why) => {
        if (g === this.gen) this.onClosed(why);
      }
    }).catch((e) => {
      if (g === this.gen) this.onClosed(e instanceof Error ? e.message : String(e));
      throw e;
    });
    if (g !== this.gen || this.closedByUser) {
      t2.close();
      throw new Error("closed while connecting");
    }
    this.transport = t2;
    let timer;
    const welcome = new Promise((ok, bad) => {
      this.welcomeWaiter = { ok, bad };
      const ms = this.opts.helloTimeoutMs ?? 5e3;
      timer = setTimeout(() => bad(new Error(`no welcome within ${ms} ms`)), ms);
    });
    const hello = { proto: [PROTO], ui: this.opts.ui };
    if (this.opts.token !== void 0) hello.token = this.opts.token;
    this.send("hello", hello, false);
    let w;
    try {
      w = await welcome;
    } catch (e) {
      if (g === this.gen) this.drop(e instanceof Error ? e.message : String(e));
      throw e;
    } finally {
      this.welcomeWaiter = null;
      clearTimeout(timer);
    }
    if (g !== this.gen || this.closedByUser) throw new Error("closed while connecting");
    if (w.proto !== PROTO) {
      this.problem({ code: "proto_version", text: `engine speaks proto ${w.proto}, this UI ${PROTO}` });
      this.refused = true;
      this.drop(`proto ${w.proto}`);
      throw new Error(`proto ${w.proto}`);
    }
    this.welcome = w;
    this.setState("open");
    for (const s2 of this.subs.values()) {
      s2.unacked = 0;
      this.sendSub(s2);
    }
    return w;
  }
  close() {
    this.closedByUser = true;
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.drop("closed by the UI");
  }
  /** Ends the current transport (if any) and makes its later events stale. */
  drop(why) {
    this.gen += 1;
    const t2 = this.transport;
    this.transport = null;
    if (t2 !== null) t2.close();
    this.onClosed(why);
  }
  onState(fn) {
    this.stateListeners.add(fn);
    return () => this.stateListeners.delete(fn);
  }
  onProblem(fn) {
    this.problemListeners.add(fn);
    return () => this.problemListeners.delete(fn);
  }
  /** Pushed messages (and `error` without a pending request). */
  on(type, fn) {
    let set = this.listeners.get(type);
    if (set === void 0) {
      set = /* @__PURE__ */ new Set();
      this.listeners.set(type, set);
    }
    const g = RECEIVED_GUARDS[type];
    const wrapped = (b) => {
      if (g(b)) fn(b);
    };
    set.add(wrapped);
    return () => set.delete(wrapped);
  }
  // ---- subscriptions (I5 §4, §5) ----
  subscribe(spec, onData) {
    checkSpec(spec);
    const sid = this.nextSid++;
    const g = AGG_GUARDS[spec.agg];
    const entry = {
      sid,
      spec,
      credit: spec.credit ?? DEFAULT_CREDIT,
      unacked: 0,
      removed: false,
      onData: (raw, upto_h, dropped) => {
        const recs = raw.filter((r) => g(r));
        onData({ recs, upto_h, dropped });
      }
    };
    this.subs.set(sid, entry);
    if (this.state_ === "open") this.sendSub(entry);
    return {
      sid,
      painted: (n = 1) => this.ack(sid, n),
      unsubscribe: () => {
        if (!this.subs.delete(sid)) return;
        entry.removed = true;
        if (this.state_ === "open") this.send("unsub", { sid }, false);
      }
    };
  }
  /** Unacked data of a subscription (for tests and the inspector). */
  unacked(sid) {
    return this.subs.get(sid)?.unacked ?? 0;
  }
  /** `sub` goes with an id, so a refusal (`sid_in_use`, an aggregator's error) names it and ends that subscription. */
  subIds = /* @__PURE__ */ new Map();
  sendSub(s2) {
    const id = this.send("sub", { sid: s2.sid, credit: s2.credit, ...s2.spec }, true);
    this.subIds.set(id, s2.sid);
  }
  ack(sid, n) {
    const s2 = this.subs.get(sid);
    if (s2 === void 0 || n <= 0 || this.state_ !== "open") return;
    const k = Math.min(n, s2.unacked);
    if (k === 0) return;
    s2.unacked -= k;
    if (this.state_ === "open") this.send("ack", { sid, n: k }, false);
  }
  // ---- requests ----
  /** `q.<module>.<name>` (I5 §3.1): resolves with the `r` body; rejects with the engine's `error`. */
  query(module, name2, body) {
    return this.request(`q.${module}.${name2}`, body);
  }
  filesList(root2, path) {
    return this.request("files.list", { root: root2, path });
  }
  filesRead(root2, path) {
    return this.request("files.read", { root: root2, path });
  }
  filesWrite(root2, path, text) {
    return this.request("files.write", { root: root2, path, text });
  }
  // Intents and commands have no positive answer; a refusal arrives as `error` with `re` = the returned id, and is
  // reported through onProblem (code "refused").
  intent(port, body) {
    return this.send("intent", { port, body }, true);
  }
  paramSet(path, value) {
    return this.send("param.set", { path, value }, true);
  }
  transportCmd(op, arg) {
    return this.send("transport.cmd", arg === void 0 ? { op } : { op, arg }, true);
  }
  /** I5 rev 7: optional `overrides` set load-time values of patch constants and module parameters (N-7). */
  patchLoad(root2, path, overrides) {
    return this.send("patch.load", overrides === void 0 ? { root: root2, path } : { root: root2, path, overrides }, true);
  }
  takeOpen(root2, path, at_h) {
    return this.send("take.open", at_h === void 0 ? { root: root2, path } : { root: root2, path, at_h }, true);
  }
  graphGet() {
    return this.send("graph.get", {}, true);
  }
  request(type, body) {
    if (this.state_ !== "open") return Promise.reject(new Error("not connected"));
    return new Promise((ok, bad) => {
      const id = this.send(type, body, true);
      this.pending.set(id, { ok, bad });
    });
  }
  send(type, b, withId) {
    const id = withId ? this.nextId++ : null;
    const t2 = this.transport;
    if (t2 === null) throw new Error(`not connected (${type})`);
    t2.send(JSON.stringify({ v: PROTO, type, id, re: null, b }));
    this.stats.sent += 1;
    return id ?? 0;
  }
  // ---- receiving ----
  onText(text) {
    this.stats.received += 1;
    let m;
    try {
      m = parseJson(text);
    } catch {
      return this.bad(`not JSON: ${text.slice(0, 80)}`, null);
    }
    if (!isMsg(m)) return this.bad("no I5 header", null);
    const hre = m.re ?? null;
    if (m.v !== PROTO) return this.bad(`v ${m.v}`, m.id ?? null, hre);
    if (!isReceivedType(m.type)) return this.bad(`type ${m.type} is not one the UI receives`, m.id ?? null, hre);
    const g = RECEIVED_GUARDS[m.type];
    if (!g(m.b)) return this.bad(`bad body for ${m.type}`, m.id ?? null, hre, m.type === "error");
    this.dispatch(m);
  }
  dispatch(m) {
    if (this.state_ !== "open" && m.type !== "welcome" && m.type !== "error") {
      return this.bad(`${m.type} before welcome`, m.id ?? null, m.re ?? null);
    }
    switch (m.type) {
      case "welcome": {
        if (!RECEIVED_GUARDS.welcome(m.b)) return;
        if (this.welcomeWaiter !== null) this.welcomeWaiter.ok(m.b);
        else this.welcome = m.b;
        this.emit("welcome", m.b);
        return;
      }
      case "data": {
        if (!RECEIVED_GUARDS.data(m.b)) return;
        this.onData(m.b, m.id ?? null);
        return;
      }
      case "r": {
        const re = m.re ?? null;
        const p = re === null ? void 0 : this.pending.get(re);
        if (p === void 0 || re === null) return this.bad(`r for no pending request (re ${String(re)})`, null);
        this.pending.delete(re);
        if (RECEIVED_GUARDS.r(m.b)) p.ok(m.b);
        return;
      }
      case "error": {
        if (!RECEIVED_GUARDS.error(m.b)) return;
        if (this.welcomeWaiter !== null) {
          this.refused = true;
          this.problem({ code: "refused", text: `hello refused: ${m.b.code}: ${m.b.text}` });
          this.welcomeWaiter.bad(new ClientError(m.b));
          return;
        }
        const re = m.b.re ?? m.re ?? null;
        const p = re === null ? void 0 : this.pending.get(re);
        const refusedSid = re === null ? void 0 : this.subIds.get(re);
        if (p !== void 0 && re !== null) {
          this.pending.delete(re);
          p.bad(new ClientError(m.b));
        } else if (refusedSid !== void 0 && re !== null) {
          this.subIds.delete(re);
          const s2 = this.subs.get(refusedSid);
          if (s2 !== void 0) s2.removed = true;
          this.subs.delete(refusedSid);
          this.problem({ code: "refused", text: `subscription ${refusedSid} refused: ${m.b.code}: ${m.b.text}`, re });
        } else this.problem({ code: "refused", text: `${m.b.code}: ${m.b.text}`, re });
        this.emit("error", m.b);
        return;
      }
      default:
        this.emit(m.type, m.b);
    }
  }
  onData(d, id) {
    const s2 = this.subs.get(d.sid);
    if (s2 === void 0) {
      this.stats.unknown_sid += 1;
      return;
    }
    const g = AGG_GUARDS[s2.spec.agg];
    if (!d.recs.every((r) => g(r))) return this.bad(`data for sid ${d.sid}: an element is not a ${s2.spec.agg} element`, id);
    if (s2.removed) return;
    if (s2.unacked >= s2.credit) {
      this.stats.credit_exceeded += 1;
      this.problem({ code: "credit_exceeded", text: `sid ${d.sid}: data beyond the credit of ${s2.credit}` });
    }
    s2.unacked += 1;
    s2.onData(d.recs, d.upto_h, d.dropped);
  }
  /** A refused message: counted, reported, answered with `error` (never an `error` to an `error`); a pending request
   *  its header names (`hre`) is rejected, so a malformed answer cannot leave a request (or LatestQuery) waiting. */
  bad(text, re, hre = null, wasError = false) {
    this.stats.bad += 1;
    this.problem({ code: "bad_message", text, re });
    const p = hre === null ? void 0 : this.pending.get(hre);
    if (p !== void 0 && hre !== null) {
      this.pending.delete(hre);
      p.bad(new Error(`bad answer: ${text}`));
    }
    if (this.transport !== null && !wasError) this.send("error", { code: "bad_message", text, re }, false);
  }
  emit(type, b) {
    for (const f of this.listeners.get(type) ?? []) f(b);
  }
  problem(p) {
    for (const f of this.problemListeners) f(p);
  }
  setState(s2) {
    if (this.state_ === s2) return;
    this.state_ = s2;
    for (const f of this.stateListeners) f(s2);
  }
  onClosed(why) {
    this.transport = null;
    this.subIds.clear();
    this.welcomeWaiter?.bad(new Error(`closed before welcome: ${why}`));
    for (const p of this.pending.values()) p.bad(new Error(`disconnected: ${why}`));
    this.pending.clear();
    this.setState("closed");
    const ms = this.opts.reconnectMs ?? 0;
    if (!this.closedByUser && !this.refused && ms > 0 && this.reconnectTimer === null) {
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.connect().catch(() => void 0);
      }, ms);
    }
  }
};
function checkSpec(spec) {
  const posInt = (x) => x === void 0 || Number.isSafeInteger(x) && x > 0;
  if ((spec.agg === "minmax" || spec.agg === "count") && spec.window_us === void 0) throw new Error(`${spec.agg} needs window_us`);
  if (!posInt(spec.window_us)) throw new Error("window_us must be a positive integer");
  if (!posInt(spec.credit)) throw new Error("credit must be a positive integer");
  if (spec.max_hz !== void 0 && !(spec.max_hz > 0 && spec.max_hz <= 60)) throw new Error("max_hz must be in (0, 60]");
}
var LatestQuery = class {
  constructor(client, module, name2) {
    this.client = client;
    this.module = module;
    this.name = name2;
  }
  inflight = false;
  queued = null;
  ask(body) {
    return new Promise((resolve) => {
      if (!this.inflight) {
        this.run(body, resolve);
        return;
      }
      if (this.queued !== null) this.queued.resolve({ kind: "superseded" });
      this.queued = { body, resolve };
    });
  }
  run(body, resolve) {
    this.inflight = true;
    this.client.query(this.module, this.name, body).then(
      (r) => this.done(resolve, { kind: "result", r }),
      (e) => this.done(resolve, { kind: "error", error: e instanceof Error ? e.message : String(e), cause: e })
    );
  }
  done(resolve, r) {
    this.inflight = false;
    resolve(r);
    const q = this.queued;
    this.queued = null;
    if (q !== null) this.run(q.body, q.resolve);
  }
};

// src/proto/conn/transport.ts
function webSocketFactory(url) {
  return (ev) => new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let open = false;
    ws.onopen = () => {
      open = true;
      resolve({ send: (t2) => ws.send(t2), close: () => ws.close() });
    };
    ws.onmessage = (e) => {
      if (typeof e.data === "string") ev.message(e.data);
      else {
        ev.closed("binary frame (I5 v1 uses none)");
        ws.close();
      }
    };
    ws.onerror = () => {
      if (!open) reject(new Error(`WebSocket ${url} failed`));
    };
    ws.onclose = (e) => {
      if (open) ev.closed(`closed ${e.code}`);
    };
  });
}
function portFactory(getPort) {
  return async (ev) => {
    const port = await getPort();
    let live = true;
    port.onmessage = (e) => {
      if (typeof e.data === "string") ev.message(e.data);
      else ev.message("\0non-text");
    };
    port.onmessageerror = () => ev.message("\0messageerror");
    port.start();
    return {
      send: (t2) => {
        if (live) port.postMessage(t2);
      },
      close: () => {
        if (!live) return;
        live = false;
        port.close();
        ev.closed("closed by the UI");
      }
    };
  };
}

// src/phone/bridge.ts
var OFFSET_WARN_US = 1e6;
function wallMs() {
  return performance.timeOrigin + performance.now();
}
var isStrs = (x) => Array.isArray(x) && x.every(isStr);
function asToPage(x) {
  if (!isObj(x)) return null;
  const { t: t2 } = x;
  if (t2 === "ping") return isInt(x["i"]) ? { t: t2, i: x["i"] } : null;
  if (t2 === "failed") return isStr(x["why"]) ? { t: t2, why: x["why"] } : null;
  if (t2 === "stage") return isStr(x["stage"]) ? { t: t2, stage: x["stage"] } : null;
  if (t2 === "report") {
    const { errors, notes } = x;
    return isStrs(errors) && isStrs(notes) ? { t: t2, errors, notes } : null;
  }
  if (t2 === "ready") {
    const { offset_ms, half_rtt_ms, page_offset_us, notes } = x;
    return isNum(offset_ms) && isNum(half_rtt_ms) && isInt(page_offset_us) && isStrs(notes) ? { t: t2, offset_ms, half_rtt_ms, page_offset_us, notes } : null;
  }
  return null;
}
function offsetWarning(page_offset_us) {
  return page_offset_us > OFFSET_WARN_US ? `warning: the page \u2194 worker time bound is ${(page_offset_us / 1e6).toFixed(3)} s, over 1 s (L75): every USB stamp is that uncertain` : null;
}
async function askPersist() {
  try {
    return "storage" in navigator && typeof navigator.storage.persist === "function" ? await navigator.storage.persist() : null;
  } catch {
    return null;
  }
}
function startEngine(w, opts) {
  const clock = opts.clock ?? wallMs;
  const usb = new MessageChannel();
  let isReady = false;
  const ready = new Promise((resolve, reject) => {
    const fail = (why) => {
      if (isReady) opts.onFailed?.(why);
      else reject(new Error(why));
    };
    w.onmessage = (e) => {
      const m = asToPage(e.data);
      if (m === null) return;
      if (m.t === "ping") w.postMessage({ t: "pong", i: m.i, page: clock() }, []);
      else if (m.t === "ready") {
        isReady = true;
        const warn = offsetWarning(m.page_offset_us);
        resolve(warn === null ? m : { ...m, notes: [warn, ...m.notes] });
      } else if (m.t === "failed") fail(m.why);
      else if (m.t === "stage") opts.onStage?.(m.stage);
      else opts.onReport?.(m.errors, m.notes);
    };
    w.onerror = (e) => {
      fail(`engine worker: ${e.message}`);
    };
  });
  w.postMessage({ t: "init", bridge: usb.port2, persisted: opts.persisted }, [usb.port2]);
  return {
    ready,
    bridge: usb.port1,
    connect: () => {
      const c = new MessageChannel();
      w.postMessage({ t: "connect", port: c.port2 }, [c.port2]);
      return c.port1;
    },
    terminate: () => {
      w.terminate();
    }
  };
}

// src/elements/h.ts
function h(tag, attrs = {}, ...children) {
  const el5 = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === void 0 || v === false) continue;
    if (k === "class") el5.className = String(v);
    else el5.setAttribute(k, v === true ? "" : String(v));
  }
  append(el5, children);
  return el5;
}
function append(el5, children) {
  for (const c of children) {
    if (c === null || c === void 0 || c === false) continue;
    el5.append(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
  }
}
function fill(el5, ...children) {
  el5.replaceChildren();
  append(el5, children);
}

// src/proto/types/view.ts
var HEXCH = "0123456789abcdefABCDEF";
function isHex(x) {
  return typeof x === "string" && x.length === 7 && x.startsWith("#") && [...x.slice(1)].every((c) => HEXCH.includes(c));
}
var FRAC = /^(0\.\d{3}|1\.000)$/;
function isBars(x) {
  if (typeof x !== "string") return false;
  const p = x.split(" ");
  return p.length === 3 && p.every((f) => FRAC.test(f));
}
var VERDICTS = ["equal", "edge", "late", "stale", "uncovered", "missing", "other owner", "commit_stop", "differ"];
var isLightSample = obj({ colour: orNull(isHex), partial: isBool }, { bars: isBars });
var isP3 = (x) => Array.isArray(x) && x.length === 3 && x.every((v) => isNum(v));
var isPaintBall = obj(
  {
    node: isInt,
    ball: orNull(isInt),
    set: isStr,
    pose: oneOf("reference", "phantom", "none"),
    p: orNull(isP3),
    state: orNull(oneOf("air", "hand", "rest", "dropped")),
    known: isBool,
    predicted: orNull(isLightSample),
    observed: orNull(isLightSample),
    verdict: orNull(oneOf(...VERDICTS)),
    ring: orNull(oneOf("rel", "imp"))
  },
  { observed_res: isStr, q: orNull(isNum), tempo_map: (x) => x === 0 || x === 1 }
);
var isPaintSample = obj({
  h_g: isInt,
  cut: isInt,
  balls: arrayOf(isPaintBall),
  beat: orNull(obj({ prev_h: isInt, next_h: isInt }, { cycle_pos: isInt, cycle: isInt })),
  pattern: orNull(obj({ shown: orNull(isStr), raw: orNull(isStr) })),
  juggle_beat: orNull(isInt)
});
var isPaintAnswer = obj({ samples: arrayOf(isPaintSample) });
var isTileColumn = obj(
  { from_h: isInt, to_h: isInt },
  { colour: orNull(isHex), partial: isBool, env: obj({ min: isNum, max: isNum }), verdict: orNull(oneOf(...VERDICTS)) }
);
var isTilesAnswer = obj(
  {
    cut: isInt,
    tracks: arrayOf(obj({ track: isStr, node: isInt, set: isStr, columns: arrayOf(isTileColumn), watermark_h: orNull(isInt), firm_h: orNull(isInt) })),
    invalidate: arrayOf(obj({ track: isStr, node: isInt, from_h: isInt, to_h: isInt }))
  },
  { window_from: isInt, window_us: isInt }
);
var isMark = obj(
  { track: isStr, kind: isStr, node: orNull(isInt), h: isInt, known_h: isInt, provisional: isBool, text: isStr, n: isInt },
  { to_h: isInt, style: isStr, cls: isStr, cmd_seq: isInt }
);
var isMarksAnswer = obj(
  {
    cut: isInt,
    marks: arrayOf(isMark),
    invalidate: arrayOf(obj({ track: isStr, node: isInt, from_h: isInt, to_h: isInt }))
  },
  { window_from: isInt, window_us: isInt }
);
var isStepAnswer = obj({ cut: isInt, h: orNull(isInt), track: orNull(isStr), set: isStr });
var isProbeAnswer = obj({ cut: isInt, node: isInt, set: isStr, h: isInt, rows: arrayOf(isStr) });

// src/proto/types/editor_q.ts
var isSpan = (x) => Array.isArray(x) && x.length === 2 && isInt(x[0]) && isInt(x[1]) && x[0] <= x[1];
var isPreviewOk0 = obj({
  version: isInt,
  program: orNull(isStr),
  env: isStr,
  from_h: isInt,
  col_us: isInt,
  balls: arrayOf(obj({ ball: isInt, colours: arrayOf(orNull(isHex)) }))
});
var isUnavailable = obj({ version: isInt, unavailable: isStr });
var isActiveOk = obj({ doc: isStr, node: isInt, version: isInt, id: isStr, parts: arrayOf(obj({ span: isSpan, kind: oneOf("op", "branch", "layer") }, { cover: isNum })) });
var isCompleteAnswer0 = obj({
  version: isInt,
  from: isInt,
  to: isInt,
  items: arrayOf(obj({ label: isStr, kind: isStr, detail: orNull(isStr), avail: isStr }))
});
var isCompleteAnswer = (x) => isCompleteAnswer0(x) && x.from <= x.to;
var isHoverOk0 = obj({ version: isInt, from: isInt, to: isInt, text: isStr });
var isHoverNone = obj({ version: isInt, text: isNull });
var isBpmAnswer = obj({ bpm: orNull(isNum), text: isStr });
var isMapPosOk = obj({ doc: isStr, version: isInt, name: isStr, span: isSpan, op: orNull(isInt) });
var isMapPosAnswer = (x) => isMapPosOk(x) || obj({ unavailable: isStr })(x);

// src/store/observable.ts
var Observable = class {
  constructor(value) {
    this.value = value;
  }
  fns = /* @__PURE__ */ new Set();
  get() {
    return this.value;
  }
  listen(fn) {
    this.fns.add(fn);
    return () => this.fns.delete(fn);
  }
  set(v) {
    this.value = v;
    for (const f of this.fns) f(v);
  }
};
var nextFrame = (cb) => {
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => setTimeout(cb, 0));
  else setTimeout(cb, 0);
};

// src/store/subscription_store.ts
var SubscriptionStore = class extends Observable {
  constructor(client, spec, initial, reduce, frame = nextFrame) {
    super(initial);
    this.reduce = reduce;
    this.frame = frame;
    this.sub = client.subscribe(spec, (d) => this.onData(d));
  }
  sub;
  unpainted = 0;
  frameAsked = false;
  /** Records the engine dropped for this subscription (I5 §4 `dropped`), summed. */
  dropped = 0;
  upto_h = null;
  get sid() {
    return this.sub.sid;
  }
  onData(d) {
    this.unpainted += 1;
    this.dropped += d.dropped;
    this.upto_h = d.upto_h;
    try {
      this.set(this.reduce(this.value, d));
    } finally {
      this.askFrame();
    }
  }
  askFrame() {
    if (this.frameAsked) return;
    this.frameAsked = true;
    this.frame(() => {
      this.frameAsked = false;
      const n = this.unpainted;
      this.unpainted = 0;
      this.sub.painted(n);
    });
  }
  close() {
    this.sub.unsubscribe();
  }
};

// src/store/music_bpm.ts
var SETTER_KIND = "music_tempo_setter";
function musicSource(g) {
  const setter = g?.modules.find((m) => m.kind === SETTER_KIND)?.name;
  if (g === null || setter === void 0) return null;
  return { setter, mapupd: g.cables.find((c) => c[1] === `${setter}.mapupd`)?.[0] ?? null };
}
var MusicBpmStore = class extends Observable {
  constructor(client, graph, frame) {
    super(null);
    this.client = client;
    this.graph = graph;
    this.frame = frame;
  }
  /** Answers that failed the guard. */
  bad = 0;
  opens = 0;
  offs = [];
  src = null;
  q = null;
  sub = null;
  gen = 0;
  /** The row opened: follow the graph, subscribe and ask. The returned function closes it (once). */
  open() {
    if (this.opens++ === 0) {
      this.offs = [this.graph.listen(() => this.resolve()), this.client.onState((st) => {
        if (st === "open") this.ask();
      })];
      this.resolve();
    }
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      if (--this.opens > 0) return;
      for (const o of this.offs) o();
      this.offs = [];
      this.drop();
      this.set(null);
    };
  }
  drop() {
    this.sub?.close();
    this.sub = null;
    this.q = null;
    this.src = null;
    this.gen += 1;
  }
  /** A graph (the row's open, or a new engine's `graph.state`): follow its setter, then ask. */
  resolve() {
    const s2 = musicSource(this.graph.get());
    if (s2?.setter !== this.src?.setter || s2?.mapupd !== this.src?.mapupd) {
      this.drop();
      this.set(null);
      this.src = s2;
      if (s2 !== null) {
        this.q = new LatestQuery(this.client, s2.setter, "bpm");
        if (s2.mapupd !== null) {
          const sub = new SubscriptionStore(this.client, { src: s2.mapupd, agg: "last" }, 0, (n, d) => d.recs.length > 0 ? n + 1 : n, this.frame);
          let seen = 0;
          sub.listen((n) => {
            if (n !== seen) this.ask();
            seen = n;
          });
          this.sub = sub;
        }
      }
    }
    this.ask();
  }
  ask() {
    const q = this.q;
    if (q === null || this.client.state !== "open") return;
    const g = ++this.gen;
    void q.ask({}).then((r) => {
      if (r.kind === "superseded" || g !== this.gen) return;
      if (r.kind === "result" && isBpmAnswer(r.r)) return this.set(r.r.text);
      if (r.kind === "result") this.bad += 1;
      this.set(null);
    });
  }
};

// src/proto/types/runs.ts
var isFilesList = obj({ entries: arrayOf(obj({ name: isStr, dir: isBool }, { size: isInt })) });
var isFilesRead = obj({ text: isStr });
var isRunRow = obj(
  { take: isStr, scorer: isStr, metric: isStr, value: orNull(isNum), unit: orNull(isStr), node: orNull(isInt) },
  { depth: orNull(isStr), n: orNull(isInt), admissible: orNull(isBool), window: isJson }
);
var RUN_TABLE = "results.jsonl";
var isRowGate = obj({ op: oneOf("<=", ">="), value: isNum, n_min: isInt, why: orNull(isStr), pass: orNull(isBool) });
var isReportRow = (x) => isRunRow(x) && obj({ delta_text: isStr, gate: orNull(isRowGate) })(x);
var isCounts = recordOf(recordOf(isNum));
var isRunReport = obj(
  {
    report_file: (x) => x === 1,
    run: isStr,
    baseline: orNull(isStr),
    rows: arrayOf(isReportRow),
    gone: arrayOf(isJson),
    confusion: orNull(obj({ pooled: isCounts, takes: recordOf(isCounts) })),
    switch_latencies: orNull(
      arrayOf(obj({ take: isStr, b: orNull(isInt), latency_s: orNull(isNum), raw_latency_s: orNull(isNum), admissible: isBool }))
    )
  },
  { unfed: arrayOf(obj({ take: isStr, unfed: arrayOf(obj({ track: isStr, why: isStr })) })) }
);
var RUN_REPORT = "report.json";
var isSweepFile = obj({
  sweep_result: (x) => x === 1,
  run: isStr,
  name: orNull(isStr),
  axes: arrayOf(obj({ name: isStr, values: arrayOf(isJson) })),
  cells: arrayOf(
    obj({ at: recordOf(isJson), scorer: isStr, metric: isStr, unit: isStr, value: orNull(isNum), text: isStr, n: isInt, takes: isInt, gate: orNull(isRowGate) })
  )
});
var RUN_SWEEP = "sweep.json";

// src/store/open.ts
var PATCH_ROOT = "presets";
var WS_PATCH_ROOT = "patches";
var TAKE_ROOT = "takes";
function parseOverrides(text) {
  const t2 = text.trim();
  if (t2 === "") return { overrides: void 0 };
  let v;
  try {
    v = parseJson(t2);
  } catch {
    return { problem: "overrides: not JSON" };
  }
  if (!isObj(v) || Object.keys(v).some((k) => k !== "constants" && k !== "params")) return { problem: 'overrides: an object with "constants" and/or "params"' };
  const out = {};
  for (const k of ["constants", "params"]) {
    const part = v[k];
    if (part === void 0) continue;
    if (!isObj(part) || !isJson(part)) return { problem: `overrides: "${k}" is an object of name: value` };
    out[k] = part;
  }
  return { overrides: Object.keys(out).length === 0 ? void 0 : out };
}
var OpenModel = class {
  constructor(client, report) {
    this.client = client;
    this.report = report;
  }
  /** Both lists, sorted by name; a root that cannot be listed gives an empty list and one report. */
  async list() {
    const failed = [];
    const json = (n) => n.endsWith(".json");
    const [presets, patches, takes] = await Promise.all([this.names(PATCH_ROOT, json, failed), this.names(WS_PATCH_ROOT, json, failed), this.names(TAKE_ROOT, () => true, failed)]);
    if (failed.length > 0) this.report(failed.join("; "));
    return { presets, patches, takes };
  }
  /** `root`: PATCH_ROOT (the repo's presets, the default) or WS_PATCH_ROOT (the workspace's patches). */
  loadPatch(name2, overrides, root2 = PATCH_ROOT) {
    this.client.patchLoad(root2, name2, overrides);
  }
  openTake(name2) {
    this.client.takeOpen(TAKE_ROOT, name2);
  }
  async names(root2, keep, failed) {
    try {
      const r = await this.client.filesList(root2, "");
      if (!isFilesList(r)) throw new Error("not a listing");
      return r.entries.filter((e) => !e.dir && keep(e.name)).map((e) => e.name).sort();
    } catch (e) {
      failed.push(`open: files.list ${root2}: ${e instanceof Error ? e.message : String(e)}`);
      return [];
    }
  }
};

// src/store/sources.ts
var SOURCE_ROOT = "sources";
var SOURCE_EXT = ".jggl";
var SourceStore = class {
  constructor(client) {
    this.client = client;
  }
  async list() {
    const r = await this.client.filesList(SOURCE_ROOT, "");
    if (!isFilesList(r)) throw new Error("files.list sources: not a listing");
    return r.entries.filter((e) => !e.dir && e.name.endsWith(SOURCE_EXT)).map((e) => e.name).sort();
  }
  async read(name2) {
    const r = await this.client.filesRead(SOURCE_ROOT, name2);
    if (!isFilesRead(r)) throw new Error(`files.read sources/${name2}: no text in the answer`);
    return r.text;
  }
};

// src/store/transport_ctl.ts
var TransportControl = class extends Observable {
  constructor(client, transport, graph, conn) {
    super({ start: null, stop: false });
    this.client = client;
    this.transport = transport;
    this.conn = conn;
    let armed = false;
    let prev = "idle";
    graph.listen((g) => {
      armed = g !== null;
      prev = "idle";
      update();
    });
    transport.listen((t2) => {
      if (t2 !== null && (t2.state !== "idle" || prev !== "idle" || t2.finished || t2.inputs === "log")) armed = false;
      prev = t2?.state ?? "idle";
      update();
    });
    conn.listen((c) => {
      if (c.state !== "open") armed = false;
      update();
    });
    const update = () => {
      const next = this.derive();
      if (next.start !== this.value.start || next.stop !== this.value.stop) this.set(next);
    };
    this.armed = () => armed;
    update();
  }
  armed;
  derive() {
    if (this.conn.get().state !== "open") return { start: null, stop: false };
    const t2 = this.transport.get();
    const st = t2?.state ?? "idle";
    const start = st === "pause" ? "resume" : st === "idle" && this.armed() ? "start" : null;
    return { start, stop: st === "run" || st === "pause" };
  }
  /** Sends the start (or resume) when enabled; false when it is not. */
  start() {
    const op = this.value.start;
    if (op === null) return false;
    if (op === "start") this.client.transportCmd("start", { inputs: "live", speed: 1 });
    else this.client.transportCmd("resume");
    return true;
  }
  stop() {
    if (!this.value.stop) return false;
    this.client.transportCmd("stop");
    return true;
  }
};

// src/shell/auto_run.ts
var DEFAULT_PATCH = "live_demo.json";
function autoPatchFile(raw) {
  const t2 = (raw ?? "").trim();
  if (t2 === "" || t2.includes("/") || t2.includes("\\") || t2.includes("..")) return DEFAULT_PATCH;
  return t2.endsWith(".json") ? t2 : `${t2}.json`;
}
function autoRunPlan(search, where) {
  const q = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const auto = q.get("auto");
  const patch = autoPatchFile(q.get("patch"));
  const on = auto === "0" ? false : auto === "1" ? true : where.staticPage && !where.hostFromQuery;
  return { on, patch, label: patch.endsWith(".json") ? patch.slice(0, -5) : patch };
}
function autoStatus(label, stage) {
  const base2 = `auto: loading ${label}`;
  if (stage === "loading") return base2;
  if (stage === "starting") return `${base2} \u2192 starting`;
  return `${base2} \u2192 starting \u2192 committed`;
}
function ballNodes(g) {
  const out = [];
  for (const m of g?.modules ?? []) {
    if (m.kind !== "status_model") continue;
    const balls = m.params?.["balls"];
    if (!Array.isArray(balls)) continue;
    for (const n of balls) if (typeof n === "number" && Number.isInteger(n)) out.push(n);
  }
  return [...new Set(out)].sort((a, b) => a - b);
}
function ballsSynced(records, balls) {
  if (balls.length === 0) return true;
  for (const n of balls) {
    const recs = [...records.values()].filter((r) => r.node === n);
    if (recs.length === 0 || recs.some((r) => r.fields["sync"]?.v !== "synced")) return false;
  }
  return true;
}
function waitFrame(pred, ms) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const tick = () => {
      if (pred()) resolve(true);
      else if (performance.now() - t0 >= ms) resolve(false);
      else requestAnimationFrame(tick);
    };
    tick();
  });
}
async function driveAuto(o) {
  if (!o.plan.on) return "off";
  const wait = o.wait ?? waitFrame;
  const label = o.plan.label;
  o.setStatus(autoStatus(label, "loading"));
  if (!await wait(() => o.connected(), 12e4)) {
    o.setStatus(`${autoStatus(label, "loading")} \u2014 no engine`);
    return "no-connection";
  }
  try {
    o.load();
  } catch (e) {
    o.setStatus(`${autoStatus(label, "loading")} \u2014 ${e instanceof Error ? e.message : String(e)}`);
    return "no-start";
  }
  if (!await wait(() => o.canStart(), 3e4)) {
    o.setStatus(`${autoStatus(label, "loading")} \u2014 Start stayed off`);
    return "no-start";
  }
  o.setStatus(autoStatus(label, "starting"));
  if (!o.start()) {
    o.setStatus(`${autoStatus(label, "loading")} \u2014 Start stayed off`);
    return "no-start";
  }
  if (!await wait(() => o.live() && o.synced(), 3e4)) {
    o.setStatus(`${autoStatus(label, "starting")} \u2014 not synced`);
    return "no-sync";
  }
  o.commit();
  o.setStatus(autoStatus(label, "committed"));
  return "committed";
}

// src/shell/engine_url.ts
var WS_PATH = "/ws";
function engineHostHint(protocol) {
  return protocol === "https:" ? "An https page must use ?host=wss://YOUR-ENGINE/ws (the browser blocks ws://)." : "A local engine still works: reload with ?host=ws://127.0.0.1:PORT/ws";
}
function engineWebSocketUrl(loc) {
  const own = `${loc.protocol === "https:" ? "wss" : "ws"}://${loc.host}${WS_PATH}`;
  const raw = new URLSearchParams(loc.search).get("host");
  if (raw === null || raw.trim() === "") return { url: own, fromQuery: false, rejected: null };
  const parsed = parseWsUrl(raw.trim());
  if (parsed === null) return { url: own, fromQuery: false, rejected: "use a ws: or wss: URL" };
  return { url: parsed, fromQuery: true, rejected: null };
}
function parseWsUrl(raw) {
  if (raw.length > 2e3) return null;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "ws:" && u.protocol !== "wss:") return null;
  if (u.username !== "" || u.password !== "") return null;
  if (u.hostname === "") return null;
  u.hash = "";
  return u.href;
}

// src/shell/token.ts
var TOKEN_KEY = "studio.token";
var TOKEN_RE = /^[0-9a-fA-F]{32}$/;
var pageTokenEnv = {
  hash: () => location.hash,
  setHash: (rest) => history.replaceState(null, "", location.pathname + location.search + rest),
  storage: () => {
    try {
      return sessionStorage;
    } catch {
      return null;
    }
  }
};
function guarded(f, otherwise) {
  try {
    return f();
  } catch {
    return otherwise;
  }
}
function takeToken(env = pageTokenEnv) {
  const parts = env.hash().replace(/^#/, "").split("&").filter((p) => p !== "");
  const tok = parts.find((p) => p.startsWith("token="));
  const store = guarded(() => env.storage(), null);
  if (tok !== void 0) {
    const rest = parts.filter((p) => p !== tok);
    env.setHash(rest.length > 0 ? `#${rest.join("&")}` : "");
    const v = tok.slice("token=".length);
    if (!TOKEN_RE.test(v)) {
      guarded(() => store?.removeItem(TOKEN_KEY), void 0);
      return void 0;
    }
    const t2 = v.toLowerCase();
    guarded(() => store?.setItem(TOKEN_KEY, t2), void 0);
    return t2;
  }
  const s2 = guarded(() => store?.getItem(TOKEN_KEY) ?? null, null);
  return s2 !== null && TOKEN_RE.test(s2) ? s2 : void 0;
}
function forgetOnRefusal(client, env = pageTokenEnv) {
  return client.onProblem((p) => {
    if (p.code === "refused" && p.text.startsWith("hello refused")) forgetToken(env);
  });
}
function forgetToken(env = pageTokenEnv) {
  guarded(() => env.storage()?.removeItem(TOKEN_KEY), void 0);
}

// src/store/pushed.ts
var ConnectionStore = class extends Observable {
  constructor(client) {
    super({ state: client.state, welcome: client.welcome });
    client.onState((state) => this.set({ state, welcome: this.value.welcome }));
    client.on("welcome", (welcome) => this.set({ state: this.value.state, welcome }));
  }
};
var TransportStore = class extends Observable {
  constructor(client) {
    super(null);
    client.on("transport.state", (b) => this.set(b));
  }
};
var GraphStore = class extends Observable {
  constructor(client) {
    super(null);
    client.on("graph.state", (b) => this.set(b));
  }
};
var NoticeStore = class extends Observable {
  constructor(client, cap = 500) {
    super([]);
    this.client = client;
    this.cap = cap;
    client.on("welcome", () => this.seen.clear());
    client.onProblem((problem) => this.add({ from: "client", key: `client:${++this.clientSeq}`, problem }));
  }
  seen = /* @__PURE__ */ new Set();
  clientSeq = 0;
  pageSeq = 0;
  /** Also follow every module's notices by a `*.notice` subscription (I5 §4; the status pane's sets, L60). Returns
   *  its close. */
  subscribeAll(frame) {
    const s2 = new SubscriptionStore(this.client, { src: "*.notice", agg: "none" }, null, (v, d) => {
      for (const r of d.recs) if (isNoticeRec(r)) this.addRec(r);
      return v;
    }, frame);
    return () => s2.close();
  }
  /** The phone engine's notes (ready's, the >1 s offset warning first, L75; a report's later ones), each a warning,
   *  in the order given. */
  engineNotes(notes) {
    for (const text of notes) this.add({ from: "page", key: `page:${++this.pageSeq}`, level: "warn", text });
  }
  /** The phone engine's errors (a report's errors, or why it stopped). */
  engineErrors(errors) {
    for (const text of errors) this.add({ from: "page", key: `page:${++this.pageSeq}`, level: "error", text });
  }
  /** A problem of the UI's own (UI16: a failed file listing), shown among the client's. */
  uiProblem(text) {
    this.add({ from: "client", key: `client:${++this.clientSeq}`, problem: { code: "ui_error", text } });
  }
  /** Also fed by a `*.notice` subscription's records. */
  addRec(rec) {
    this.add({ from: "engine", key: JSON.stringify([rec.src, rec.h, rec.seq, rec.b.code, rec.b.text]), rec });
  }
  add(item) {
    if (this.seen.has(item.key)) return;
    this.seen.add(item.key);
    const xs = [...this.value, item];
    const drop = xs.length - this.cap;
    if (drop > 0) for (const x of xs.splice(0, drop)) this.seen.delete(x.key);
    this.set(xs);
  }
};

// src/proto/types/status.ts
var FIELD_STATES = ["current", "aged", "unconfirmed", "unknown"];
var isField = obj({ v: isJson, origin: isStr, h_learnt: orNull(isNum), age_src_us: orNull(isNum), state: oneOf(...FIELD_STATES) });
var isStatusBody = obj({
  set: isStr,
  node: isInt,
  role: oneOf("lead", "ball", "follower", "absent"),
  image: orNull(isStr),
  ball_index: orNull(isInt),
  serial: orNull(isStr),
  name: orNull(isStr),
  fields: recordOf(isField),
  summary: oneOf("ok", "attention", "fault", "unknown")
});
var REFUSAL_REASONS = ["bad_line", "no_class", "not_granted", "link_down", "before_proof"];
var isRefusalKey = (k) => REFUSAL_REASONS.some((r) => k.endsWith(` ${r}`) && k.length > r.length + 1);
var isRefusalsAnswer = (x) => obj({ counts: recordOf(isInt) })(x) && Object.entries(x.counts).every(([k, n]) => isRefusalKey(k) && n >= 0);

// src/store/ballsets.ts
var statusSrc = (set) => `${set}.status_model.status`;
var tmapSrc = (set) => `${set}.time_mapper.tmap`;
var consoleEnabledPath = (set) => `${set}.console_link.console_enabled`;
var BALLSET_KIND = "ballset";
function ballSets(g) {
  const groups = g?.["groups"];
  if (!Array.isArray(groups)) return [];
  return [...new Set(groups.flatMap((x) => isObj(x) && x["kind"] === BALLSET_KIND && typeof x["name"] === "string" ? [x["name"]] : []))].sort();
}
function mainSet(g) {
  const m = g?.["main"];
  return typeof m === "string" ? m : null;
}
function setNotices(items, set) {
  return items.flatMap((n) => n.from === "engine" && n.rec.src.startsWith(`${set}.`) ? [n.rec] : []);
}
var recordKey = (set, node) => `${set}/${node}`;
function takeLeadNow(v) {
  const s2 = v.main ?? (v.sets.length === 1 ? v.sets[0] : void 0);
  return s2 === void 0 ? null : v.leadNow.get(s2) ?? null;
}
var BallSetStatusStore = class extends Observable {
  constructor(client, graph, frame) {
    super({ sets: [], records: /* @__PURE__ */ new Map(), leadNow: /* @__PURE__ */ new Map(), main: null, refused: 0 });
    this.client = client;
    this.graph = graph;
    this.frame = frame;
    graph.listen(() => this.rebind());
    this.rebind();
  }
  subs = /* @__PURE__ */ new Map();
  refusedN = 0;
  rebind() {
    const g = this.graph.get();
    const next = ballSets(g);
    for (const [s2, x] of this.subs)
      if (!next.includes(s2)) {
        x.status.close();
        x.tmap.close();
        this.subs.delete(s2);
      }
    for (const s2 of next) if (!this.subs.has(s2)) this.subs.set(s2, this.subscribe(s2));
    this.recompute(next, mainSet(g));
  }
  subscribe(set) {
    const empty = /* @__PURE__ */ new Map();
    const status = new SubscriptionStore(this.client, { src: statusSrc(set), agg: "last" }, empty, (m, d) => {
      let n = null;
      for (const r of d.recs) {
        if (!this.accepts(r, set)) {
          this.refusedN += 1;
          continue;
        }
        (n ??= new Map(m)).set(r.b.node, r.b);
      }
      return n ?? m;
    }, this.frame);
    const tmap = new SubscriptionStore(this.client, { src: tmapSrc(set), agg: "lead_now" }, null, (v, d) => d.recs.at(-1) ?? v, this.frame);
    const again = () => {
      if (this.subs.get(set)?.status === status) this.recompute(this.value.sets, this.value.main);
    };
    status.listen(again);
    tmap.listen(again);
    return { status, tmap };
  }
  accepts(r, set) {
    return r.k === "status" && isStatusBody(r.b) && r.b.set === set;
  }
  recompute(sets, main) {
    const records = /* @__PURE__ */ new Map();
    const leadNow = /* @__PURE__ */ new Map();
    for (const s2 of sets) {
      const x = this.subs.get(s2);
      if (x === void 0) continue;
      for (const [node, b] of x.status.get()) records.set(recordKey(s2, node), b);
      const ln = x.tmap.get();
      if (ln !== null) leadNow.set(s2, ln);
    }
    this.set({ sets, records, leadNow, main, refused: this.refusedN });
  }
};
var TakeLeadStore = class extends Observable {
  constructor(src) {
    super(takeLeadNow(src.get()));
    src.listen((v) => {
      const n = takeLeadNow(v);
      if (n !== this.value) this.set(n);
    });
  }
};

// src/panes/editor/drag.ts
function capturePointer(e, h2) {
  const prior = document.activeElement;
  const overlay = document.createElement("div");
  overlay.style.cssText = "position:fixed;inset:0;z-index:2147483647;touch-action:none;user-select:none;-webkit-user-select:none";
  overlay.dataset["dragCapture"] = "1";
  overlay.addEventListener("mousedown", (m) => m.preventDefault());
  document.body.append(overlay);
  try {
    overlay.setPointerCapture(e.pointerId);
  } catch {
  }
  let live = true;
  const end = () => {
    if (!live) return;
    live = false;
    window.removeEventListener("pointermove", h2.move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", cancel);
    overlay.removeEventListener("lostpointercapture", cancel);
    overlay.remove();
    if (prior instanceof HTMLElement && prior.isConnected && document.activeElement !== prior) prior.focus({ preventScroll: true });
  };
  const up = (u) => {
    end();
    h2.up(u);
  };
  const cancel = () => {
    if (!live) return;
    end();
    h2.cancel();
  };
  window.addEventListener("pointermove", h2.move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", cancel);
  overlay.addEventListener("lostpointercapture", cancel);
}
function captureRange(input, after) {
  input.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    const id = e.pointerId;
    try {
      input.setPointerCapture(id);
    } catch {
    }
    let live = true;
    const end = () => {
      if (!live) return;
      live = false;
      input.removeEventListener("pointerup", end);
      input.removeEventListener("pointercancel", end);
      input.removeEventListener("lostpointercapture", end);
      try {
        input.releasePointerCapture(id);
      } catch {
      }
      after();
    };
    input.addEventListener("pointerup", end);
    input.addEventListener("pointercancel", end);
    input.addEventListener("lostpointercapture", end);
  });
}

// src/elements/take_hint.ts
var TAKE_HINT = "Load a patch (e.g. standin_play.json) and press Start first";
function friendlyRefusal(text) {
  if (/^subscription \d+ refused: bad_state: sub: no patch loaded or take open$/.test(text)) return null;
  if (text.includes("bad_state") && (text.includes("no take running") || text.includes("no patch loaded") || text.includes("take open"))) return TAKE_HINT;
  return text;
}

// src/panes/conductor/cue.ts
function cueBody(text) {
  const t2 = text.trim().replace(/\s+/g, " ");
  return t2 === "" ? null : { text: t2 };
}
function buttonText(words, at2) {
  return at2 === null ? words : `${words} at ${at2}`;
}
function conductorDepth(modules) {
  const d = modules?.find((m) => m.kind === "conductor")?.params?.["depth"];
  return typeof d === "string" ? d : null;
}
var LOCK_DEPTHS = ["C", "C\u2032", "C'", "envelope", "sensor"];
function depthLocked(depth, transport) {
  return depth !== null && LOCK_DEPTHS.includes(depth) && transport !== null && (transport.state !== "idle" || transport.h > 0);
}

// src/panes/conductor/pane.ts
var DEFAULT_PATTERNS = ["3", "box", "51", "531"];
function el(tag, cls, text = "") {
  const e = document.createElement(tag);
  if (cls !== "") e.className = cls;
  if (text !== "") e.textContent = text;
  return e;
}
var textOf = (r) => typeof r.b["text"] === "string" ? r.b["text"] : "?";
function rcueText(r) {
  const t2 = r.b["text"];
  const h2 = r.b["cue_h"];
  return `${typeof t2 === "string" ? t2 : "?"}${typeof h2 === "number" ? ` (from ${(h2 / 1e6).toFixed(1)} s)` : ""}`;
}
function conductorPane(opts) {
  return {
    id: "conductor",
    title: "Conductor",
    region: "left",
    order: 40,
    mount: (host) => {
      const root2 = el("div", "cond-body");
      root2.tabIndex = 0;
      host.append(root2);
      const now = el("div", "cond-now", "now: \u2014");
      const next = el("div", "cond-next", "");
      const row1 = el("div", "cond-row");
      const row2 = el("div", "cond-row");
      const row3 = el("div", "cond-row");
      const segs = el("div", "cond-segs");
      root2.append(now, next, row1, row2, row3, segs);
      let at2 = null;
      const send = (text) => {
        const b = cueBody(text);
        if (b !== null) opts.send(b);
      };
      const lockable = [];
      const all = [];
      const pats = opts.patterns ?? DEFAULT_PATTERNS;
      const patButtons = pats.map((p, i) => {
        const b = el("button", "cond-pattern", p);
        b.title = `pattern ${p} (key ${i + 1})`;
        b.addEventListener("click", () => send(buttonText(`pattern ${p}`, at2)));
        lockable.push(b);
        all.push(b);
        return b;
      });
      const site = el("input", "cond-siteswap");
      site.placeholder = "siteswap";
      site.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.isComposing && site.value.trim() !== "") send(buttonText(`pattern ${site.value.trim()}`, at2));
      });
      const bpm = el("input", "cond-bpm");
      bpm.placeholder = "BPM";
      bpm.inputMode = "decimal";
      bpm.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.isComposing && bpm.value.trim() !== "") send(buttonText(`bpm ${bpm.value.trim()}`, at2));
      });
      lockable.push(site, bpm);
      all.push(site, bpm);
      const atSel = el("select", "cond-at");
      atSel.append(new Option("at: the cue's default (next period / click)", "default"), new Option("at: now", "now"));
      atSel.addEventListener("change", () => {
        at2 = atSel.value === "now" ? "now" : null;
      });
      all.push(atSel);
      row1.append(...patButtons, site, el("span", "cond-label", "BPM"), bpm, atSel);
      const pause = el("button", "cond-pause", "pause");
      pause.addEventListener("click", () => send("pause"));
      const end = el("button", "cond-end", "end");
      end.addEventListener("click", () => send("end"));
      const noise = el("input", "cond-noise");
      noise.type = "range";
      noise.min = "0";
      noise.max = "2";
      noise.step = "0.1";
      noise.value = "1";
      const noiseV = el("span", "cond-label", "1x");
      captureRange(noise, () => void 0);
      noise.addEventListener("input", () => {
        noiseV.textContent = `${noise.value}x`;
      });
      noise.addEventListener("change", () => send(`noise ${noise.value}`));
      lockable.push(noise);
      all.push(pause, end, noise);
      row2.append(pause, end, el("span", "cond-label", "noise"), noise, noiseV);
      const line = el("input", "cond-line");
      line.placeholder = "cue (e.g. style default spin 0.8)";
      all.push(line);
      line.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.isComposing) {
          send(line.value);
          line.value = "";
        }
      });
      row3.append(line);
      root2.addEventListener("keydown", (e) => {
        const t2 = e.target;
        if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
        if (t2 instanceof HTMLInputElement || t2 instanceof HTMLSelectElement || t2 instanceof HTMLTextAreaElement || t2 instanceof HTMLElement && t2.isContentEditable) return;
        const n = Number(e.key);
        if (Number.isInteger(n) && n >= 1 && n <= patButtons.length) patButtons[n - 1]?.click();
        else if (e.key === "b") {
          bpm.focus();
          e.preventDefault();
        }
      });
      const paint = () => {
        const rs = opts.rcues?.get() ?? [];
        const tr = opts.transport?.get() ?? null;
        const h2 = tr?.h ?? null;
        const cueH = (r) => typeof r.b["cue_h"] === "number" ? r.b["cue_h"] : r.h;
        const passed = h2 === null ? rs : rs.filter((r) => cueH(r) <= h2);
        const coming = h2 === null ? [] : rs.filter((r) => cueH(r) > h2);
        const cur = passed.at(-1);
        now.textContent = `now: ${cur === void 0 ? "\u2014" : rcueText(cur)}`;
        next.textContent = coming.length === 0 ? "" : `next: ${coming.map(rcueText).join(", ")}`;
        const bySeg = /* @__PURE__ */ new Map();
        for (const r of rs) {
          const k = String(r.b["seg"] ?? "?");
          bySeg.set(k, [...bySeg.get(k) ?? [], textOf(r)]);
        }
        segs.textContent = bySeg.size === 0 ? "" : `segments: ${[...bySeg].slice(-6).map(([k, ts]) => `${k}: ${ts.join(" + ")}`).join(" | ")}`;
        const replay = tr?.inputs === "log";
        const live = tr !== null && !replay && (tr.state === "run" || tr.state === "pause");
        const lock = opts.locked?.() ?? false;
        for (const c of all) {
          if (c.dataset["tip"] === void 0) c.dataset["tip"] = c.title;
          c.disabled = !live || lock && lockable.includes(c);
          c.title = live || replay ? c.dataset["tip"] ?? "" : TAKE_HINT;
        }
      };
      const offs = [opts.rcues?.listen(paint), opts.transport?.listen(paint)];
      paint();
      return () => {
        for (const o of offs) o?.();
      };
    }
  };
}

// src/store/refusals.ts
var CONSOLE_MUX_KIND = "console_mux";
function consoleMuxes(g) {
  const m = /* @__PURE__ */ new Map();
  const dup = /* @__PURE__ */ new Set();
  for (const x of g?.modules ?? []) {
    if (x.kind !== CONSOLE_MUX_KIND || x.group === void 0) continue;
    if (m.has(x.group)) dup.add(x.group);
    m.set(x.group, x.name);
  }
  for (const d of dup) m.delete(d);
  return m;
}
var RefusalStore = class extends Observable {
  // mux → its notices seen
  constructor(client, notices, graph) {
    super(/* @__PURE__ */ new Map());
    this.client = client;
    this.notices = notices;
    this.graph = graph;
  }
  bad = 0;
  opens = 0;
  offs = [];
  muxes = /* @__PURE__ */ new Map();
  // set → mux module
  qs = /* @__PURE__ */ new Map();
  // mux → its query
  gens = /* @__PURE__ */ new Map();
  // mux → the newest ask
  seen = /* @__PURE__ */ new Map();
  /** The counts of one ball set, or null. */
  of(set) {
    return this.value.get(set) ?? null;
  }
  /** A pane opened: ask, and ask again after each notice of a mux. The returned function closes it (once). */
  open() {
    if (this.opens++ === 0) {
      this.offs = [
        this.notices.listen(() => {
          for (const mux of this.muxes.values()) {
            const n = this.muxNotices(mux);
            if (n !== this.seen.get(mux)) this.ask(mux);
            this.seen.set(mux, n);
          }
        }),
        this.client.onState((st) => {
          if (st === "open") this.askAll();
        }),
        this.graph.listen(() => this.rebind(true))
      ];
      this.rebind(false);
    }
    this.askAll();
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      if (--this.opens > 0) return;
      for (const o of this.offs) o();
      this.offs = [];
      this.muxes = /* @__PURE__ */ new Map();
      for (const mux of this.gens.keys()) this.forget(mux);
      this.set(/* @__PURE__ */ new Map());
    };
  }
  /** Follow a graph: a set whose mux went or changed loses its counts and its old mux is forgotten (a late answer
   *  of it is not shown); a mux that stays keeps its query and counts; with `ask`, every mux is asked again (a
   *  reloaded patch may have recreated a mux under the same name, its counts back to zero). */
  rebind(ask) {
    const next = consoleMuxes(this.graph.get());
    const counts = new Map(this.value);
    for (const [set, mux] of this.muxes) if (next.get(set) !== mux) counts.delete(set);
    const keep = new Set(next.values());
    for (const mux of /* @__PURE__ */ new Set([...this.gens.keys(), ...this.muxes.values()])) if (!keep.has(mux)) this.forget(mux);
    for (const mux of keep) if (!this.seen.has(mux)) this.seen.set(mux, this.muxNotices(mux));
    this.muxes = next;
    if (counts.size !== this.value.size) this.set(counts);
    if (ask) this.askAll();
  }
  forget(mux) {
    this.gens.set(mux, (this.gens.get(mux) ?? 0) + 1);
    this.qs.delete(mux);
    this.seen.delete(mux);
  }
  muxNotices(mux) {
    return this.notices.get().filter((n) => n.from === "engine" && n.rec.src.slice(0, n.rec.src.lastIndexOf(".")) === mux).length;
  }
  askAll() {
    for (const mux of this.muxes.values()) this.ask(mux);
  }
  ask(mux) {
    if (this.client.state !== "open") return;
    let q = this.qs.get(mux);
    if (q === void 0) this.qs.set(mux, q = new LatestQuery(this.client, mux, "refusals"));
    const g = (this.gens.get(mux) ?? 0) + 1;
    this.gens.set(mux, g);
    void q.ask({}).then((r) => {
      if (r.kind === "superseded" || g !== this.gens.get(mux)) return;
      const set = [...this.muxes].find(([, m]) => m === mux)?.[0];
      if (set === void 0) return;
      const next = new Map(this.value);
      if (r.kind === "result" && isRefusalsAnswer(r.r)) {
        next.set(set, Object.entries(r.r.counts).filter(([, n]) => n > 0).sort(([a], [b]) => a < b ? -1 : 1).map(([k, n]) => `${k} \xD7${n}`));
      } else {
        if (r.kind === "result") this.bad += 1;
        next.delete(set);
      }
      this.set(next);
    });
  }
};

// src/elements/format.ts
function usAsSeconds(us) {
  if (!Number.isSafeInteger(us)) return "?";
  const neg = us < 0;
  const s2 = String(Math.abs(us)).padStart(7, "0");
  const whole = s2.slice(0, -6);
  const ms = s2.slice(-6, -3);
  return `${neg ? "-" : ""}${whole}.${ms}`;
}
function boundMs(us) {
  if (!Number.isFinite(us) || us < 0 || us > Number.MAX_SAFE_INTEGER) return "\xB1?";
  const tenths = Math.ceil(us / 100);
  return `\xB1${Math.floor(tenths / 10)}.${tenths % 10} ms`;
}
var TAKE_LOG_WARN_BYTES = 200 * 1024 * 1024;
function takeLogWarning(bytes) {
  if (bytes === void 0 || bytes <= TAKE_LOG_WARN_BYTES) return "";
  return `take log ${Math.round(bytes / (1024 * 1024))} MB: large; stop the take before it grows further`;
}
function leadNowText(a) {
  if (a === null) return "lead \u2014";
  if ("unmapped" in a) return "lead unmapped";
  return `lb ${a.lb} ep ${a.ep} t ${usAsSeconds(a.t)} s \xB7 map ${a.origin} ${boundMs(a.bound_us)}`;
}

// src/panes/status/model.ts
var COLUMNS = [
  { title: "radio link", fields: ["console", "radio_link"] },
  { title: "sync", fields: ["sync"] },
  { title: "build", fields: ["build"] },
  { title: "health", fields: ["health"] },
  { title: "battery", fields: ["battery"] },
  { title: "power", fields: ["usb"] },
  { title: "presence / LED", fields: ["led", "presence"] },
  { title: "late", fields: ["late"] },
  { title: "last heard", fields: ["last_heard", "lead_boot"] }
];
function valueText(v) {
  if (v === null) return "\u2014";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) return v.map((x) => valueText(x)).join(" ");
  return Object.entries(v).map(([k, x]) => `${k}=${valueText(x)}`).join(" ");
}
function ageUs(f, hTransport) {
  if (f.h_learnt === null || hTransport === null) return null;
  return (f.age_src_us ?? 0) + Math.max(0, hTransport - f.h_learnt);
}
function ageText(us) {
  if (us === null) return "?";
  const s2 = us / 1e6;
  if (s2 < 60) return `${Math.floor(s2)} s`;
  if (s2 < 3600) return `${Math.floor(s2 / 60)} min`;
  return `${Math.floor(s2 / 3600)} h`;
}
function cell(b, fields, hTransport) {
  for (const name2 of fields) {
    const f = b.fields[name2];
    if (f === void 0) continue;
    const text = f.state === "unknown" ? "?" : valueText(f.v);
    return { text, sub: `${f.origin} \xB7 ${ageText(ageUs(f, hTransport))}`, state: f.state, field: name2 };
  }
  return { text: "", sub: "", state: "n/a", field: null };
}
var fieldText = (b, name2) => {
  const f = b?.fields[name2];
  return f === void 0 || f.state === "unknown" ? null : valueText(f.v);
};
function catMissingFault(b, hTransport) {
  const f = b.fields["cat_missing"];
  if (f === void 0 || f.state === "unknown") return null;
  const v = f.v;
  if (!isObj(v)) return null;
  const id = v["id"];
  const lead = v["lead"];
  if (typeof id !== "string" || typeof lead !== "string") return null;
  const slot = lead === "00000000" ? "lead slot empty" : `lead slot ${lead}`;
  const st = f.state === "current" ? "" : ` \xB7 ${f.state}`;
  return `catalog lacks ${id} \xB7 ${slot} \xB7 ${f.origin} \xB7 ${ageText(ageUs(f, hTransport))}${st}`;
}
function statusView(bodies, hTransport) {
  const bySet = /* @__PURE__ */ new Map();
  for (const b of bodies) bySet.set(b.set, [...bySet.get(b.set) ?? [], b]);
  const out = [];
  for (const [set, bs] of [...bySet].sort(([a], [b]) => a.localeCompare(b))) {
    const rank = (b) => b.role === "lead" ? -1 : b.ball_index ?? 1e6 + b.node;
    const sorted = [...bs].sort((a, b) => rank(a) - rank(b) || a.node - b.node);
    const lead = sorted.find((b) => b.fields["console"] !== void 0) ?? sorted.find((b) => b.image === "lead") ?? sorted.find((b) => b.role === "lead");
    const consoleState = fieldText(lead, "console");
    const chips = [`set ${set}`];
    if (consoleState !== null) chips.push(`console ${consoleState}`);
    const lb = fieldText(lead, "lead_boot");
    if (lb !== null) chips.push(`lead boot ${lb}`);
    const banners = [];
    const old = sorted.filter((b) => fieldText(b, "vg_withheld") === "withheld" || (fieldText(b, "build") ?? "").split(" ").includes("old"));
    if (old.length > 0) banners.push(`VG: ${old.map((b) => `n${b.node}`).join(", ")} out of date: FX commands refused`);
    const roleText = fieldText(lead, "role");
    if (lead !== void 0 && (lead.role === "follower" || roleText === "FOLLOWER"))
      banners.push(`n${lead.node} is not leading: Release console, \`bctl send ${lead.node} lead\`, then Reconnect`);
    if (consoleState !== null && consoleState !== "up") banners.push(`console ${consoleState}${consoleState === "released" ? ": a person may type into the lead; Reconnect takes it back" : ""}`);
    if (lead === void 0) banners.push("no lead in this set");
    const rows = sorted.map(
      (b) => ({
        node: b.node,
        label: `n${b.node} ${b.role === "lead" ? "lead" : b.ball_index !== null ? `b${b.ball_index}` : b.role}`,
        summary: b.summary,
        cells: COLUMNS.map((c) => cell(b, c.fields, hTransport)),
        faults: [catMissingFault(b, hTransport)].flatMap((x) => x === null ? [] : [x])
      })
    );
    out.push({ set, chips, banners, rows, lead: lead?.node ?? null, released: consoleState === "released" });
  }
  return out;
}
function fieldRows(b) {
  return Object.entries(b.fields).map(([k, f]) => `${k}: ${valueText(f.v)} \xB7 ${f.origin} \xB7 learnt ${f.h_learnt === null ? "never" : `${(f.h_learnt / 1e6).toFixed(3)} s`} \xB7 source age ${f.age_src_us === null ? "?" : `${f.age_src_us} \xB5s`} \xB7 ${f.state}`);
}
function emptySetView(set) {
  return { set, chips: [`set ${set}`], banners: ["no status records yet"], rows: [], lead: null, released: false };
}

// src/panes/status/pane.ts
function setViews(st, hTransport) {
  const bodies = [...st.records.values()];
  const byName = new Map(statusView(bodies, hTransport).map((v) => [v.set, v]));
  return { views: st.sets.map((s2) => byName.get(s2) ?? emptySetView(s2)), bodies };
}
var CONFIRM_MS = 3e3;
var PENDING_MS = 1e4;
function el2(tag, cls, text = "") {
  const e = document.createElement(tag);
  if (cls !== "") e.className = cls;
  if (text !== "") e.textContent = text;
  return e;
}
function statusPane(opts) {
  return {
    id: "status",
    title: "Status",
    region: "right",
    order: 10,
    mount: (root2) => {
      const body = el2("div", "status-body");
      root2.append(body);
      let latest = [];
      let lastKey = "";
      let confirming = null;
      const pending = /* @__PURE__ */ new Map();
      const notices = (set) => {
        const mine = setNotices(opts.notices?.get() ?? [], set);
        return {
          foreign: mine.filter((r) => r.b.code.includes("foreign")).map((r) => r.b.text),
          lines: mine.slice(-3).map((r) => `${(r.h / 1e6).toFixed(1)} s ${r.b.text}`)
        };
      };
      const refusals = (set) => opts.refusals?.of(set) ?? null;
      const render = () => {
        const st = opts.status.get();
        const t2 = opts.transport.get();
        const { views, bodies } = setViews(st, t2?.h ?? null);
        const bad = st.refused;
        const now = performance.now();
        for (const s2 of pending.keys()) if (!st.sets.includes(s2)) pending.delete(s2);
        if (confirming !== null && !st.sets.includes(confirming.set)) confirming = null;
        for (const v of views) {
          const p = pending.get(v.set);
          if (p !== void 0 && (p.value === !v.released || now > p.until)) pending.delete(v.set);
        }
        const ns = new Map(views.map((v) => [v.set, notices(v.set)]));
        const leads = views.map((v) => leadNowText(st.leadNow.get(v.set) ?? null));
        const replay = t2?.inputs === "log";
        if (confirming !== null && performance.now() > confirming.until) confirming = null;
        const key = JSON.stringify([views, bad, [...ns], leads, replay, [...opts.refusals?.get() ?? []], confirming?.set ?? null, [...pending].map(([s2, p]) => [s2, p.value])]);
        if (key === lastKey) return;
        lastKey = key;
        latest = bodies;
        body.replaceChildren(...views.map((v, i) => setBlock(v, ns.get(v.set) ?? { foreign: [], lines: [] }, leads[i] ?? "", replay)));
        if (views.length === 0) body.append(el2("div", "status-empty", "no ball sets in the graph"));
        if (bad > 0) body.append(el2("div", "status-bad", `${bad} record(s) refused: not in the status shape, or another set's`));
      };
      const button = (v, replay) => {
        const ps = opts.paramSet;
        if (ps === void 0 || v.lead === null || replay) return null;
        const asked = pending.get(v.set)?.value;
        if (asked !== void 0) {
          const b2 = el2("button", "status-release", asked ? "reconnecting\u2026" : "releasing\u2026");
          b2.disabled = true;
          return b2;
        }
        if (v.released) {
          const b2 = el2("button", "status-reconnect", "Reconnect");
          b2.title = "takes the console back (a `start` epoch follows; the writers restore the lead's state)";
          b2.addEventListener("click", () => {
            pending.set(v.set, { value: true, until: performance.now() + (opts.pendingMs ?? PENDING_MS) });
            ps(consoleEnabledPath(v.set), true);
            render();
          });
          return b2;
        }
        const confirm = confirming?.set === v.set;
        const b = el2("button", `status-release${confirm ? " confirm" : ""}`, confirm ? "Confirm: release the console?" : "Release console");
        b.title = "frees the lead so a person can type into it; the take keeps running";
        b.addEventListener("click", () => {
          if (confirming?.set !== v.set) {
            confirming = { set: v.set, until: performance.now() + CONFIRM_MS };
          } else {
            confirming = null;
            pending.set(v.set, { value: false, until: performance.now() + (opts.pendingMs ?? PENDING_MS) });
            ps(consoleEnabledPath(v.set), false);
          }
          render();
        });
        return b;
      };
      const setBlock = (v, ns, lead, replay) => {
        const box = el2("section", "status-set");
        box.dataset["set"] = v.set;
        const head = el2("div", "status-head");
        for (const c of v.chips) head.append(el2("span", "status-chip", c));
        head.append(el2("span", "status-leadnow", lead));
        const b = button(v, replay);
        if (b !== null) head.append(b);
        box.append(head);
        const rf = refusals(v.set);
        if (v.lead !== null && rf !== null && rf.length > 0) box.append(el2("div", "status-refusals", `console refusals: ${rf.join(" \xB7 ")}`));
        for (const f of ns.foreign) box.append(el2("div", "status-banner foreign", `foreign sender: ${f}`));
        for (const t2 of v.banners) box.append(el2("div", "status-banner", t2));
        const table = el2("table", "status-table");
        const hr = el2("tr", "");
        hr.append(el2("th", "", "node"), ...COLUMNS.map((c) => el2("th", "", c.title)));
        table.append(hr);
        for (const r of v.rows) {
          const tr = el2("tr", `status-row ${r.summary}`);
          tr.dataset["node"] = String(r.node);
          tr.append(el2("td", "status-node", `\u25CF ${r.label}`));
          for (const c of r.cells) {
            const td = el2("td", `status-cell ${c.state === "n/a" ? "na" : c.state}`);
            td.append(el2("div", "status-v", c.text), el2("div", "status-sub", c.sub));
            tr.append(td);
          }
          const ins = opts.inspect;
          if (ins !== void 0)
            tr.addEventListener("click", () => {
              const sb = latest.find((x) => x.set === v.set && x.node === r.node);
              ins(v.set, r.node, sb === void 0 ? [] : fieldRows(sb));
            });
          table.append(tr);
          for (const t2 of r.faults) {
            const ft = el2("tr", "status-faultrow");
            ft.dataset["node"] = String(r.node);
            const td = el2("td", "status-fault", `${r.label}: ${t2}`);
            td.colSpan = COLUMNS.length + 1;
            ft.append(td);
            table.append(ft);
          }
        }
        box.append(table);
        if (ns.lines.length > 0) box.append(el2("div", "status-notices", ns.lines.join(" \xB7 ")));
        return box;
      };
      const offs = [opts.status.listen(render), opts.transport.listen(render), ...opts.notices === void 0 ? [] : [opts.notices.listen(render)]];
      const closeRefusals = opts.refusals?.open();
      if (opts.refusals !== void 0) offs.push(opts.refusals.listen(render));
      const tick = setInterval(render, 1e3);
      render();
      return () => {
        clearInterval(tick);
        closeRefusals?.();
        for (const o of offs) o();
      };
    }
  };
}

// src/elements/pane.ts
var REGIONS = ["left", "centre", "right", "bottom"];
var PaneRegistry = class {
  defs = /* @__PURE__ */ new Map();
  fns = /* @__PURE__ */ new Set();
  register(def) {
    if (this.defs.has(def.id)) throw new Error(`pane ${def.id} registered twice`);
    if (!/^[a-z][a-z0-9_-]*$/.test(def.id)) throw new Error(`pane id ${JSON.stringify(def.id)}: lowercase letters, digits, _ and - only`);
    this.defs.set(def.id, def);
    for (const f of this.fns) f();
  }
  /** In layout order: `order` ascending, then registration order. */
  all() {
    return [...this.defs.values()].map((d, i) => ({ d, i })).sort((a, b) => (a.d.order ?? 0) - (b.d.order ?? 0) || a.i - b.i).map((x) => x.d);
  }
  /** The panes the engine's part versions allow (I5 §7). */
  shown(parts) {
    return this.all().filter((d) => {
      if (d.part === void 0) return true;
      const m = parts === null ? null : major(parts[d.part.group]);
      return m !== null && d.part.versions.includes(m);
    });
  }
  listen(fn) {
    this.fns.add(fn);
    return () => this.fns.delete(fn);
  }
};

// src/shell/take_line.ts
function connectionLabel(c) {
  if (c.state === "open") return "";
  if (c.welcome === null) return "no engine connected";
  return `(${c.state})`;
}
function takeLine(s2) {
  const take = h("span", { class: "take", "data-part": "take" });
  const run = h("span", { class: "run", "data-part": "run" });
  const lead = h("span", { class: "lead", "data-part": "lead" });
  const conn = h("span", { class: "conn", "data-part": "conn" });
  const logWarn = h("span", { class: "conn", "data-part": "log-warn" });
  const el5 = h("header", { class: "take-line" }, h("b", {}, "Studio"), " \xB7 ", take, " \xB7 ", run, " \xB7 ", lead, " ", conn, " ", logWarn);
  const paintConn = () => {
    const c = s2.conn.get();
    fill(take, c.welcome?.take ? `take ${c.welcome.take.id}` : "no take");
    fill(conn, connectionLabel(c));
  };
  const paintRun = () => {
    const t2 = s2.transport.get();
    fill(run, t2 === null ? "\u2014" : `${t2.inputs} \xB7 ${t2.pacing} \xB7 ${t2.state} \xD7${t2.speed}${t2.finished ? " \xB7 finished" : ""}`);
    fill(logWarn, takeLogWarning(t2?.take_log_bytes));
  };
  const paintLead = () => fill(lead, leadNowText(s2.leadNow.get()));
  paintConn();
  paintRun();
  paintLead();
  const offs = [s2.conn.listen(paintConn), s2.transport.listen(paintRun), s2.leadNow.listen(paintLead)];
  return { el: el5, dispose: () => offs.forEach((f) => f()) };
}

// src/shell/notices.ts
function noticeList(store) {
  const list = h("ol", { class: "notices", reversed: true });
  const el5 = h("section", { class: "notice-pane" }, h("h2", {}, "Notices"), list);
  const shown = /* @__PURE__ */ new Map();
  const row = (n) => {
    if (n.from === "engine") return h("li", { class: `notice ${n.rec.b.level}`, "data-key": n.key }, h("b", {}, n.rec.b.code), ` ${n.rec.src}: ${n.rec.b.text}`);
    if (n.from === "page") return h("li", { class: `notice ${n.level} page`, "data-key": n.key }, h("b", {}, "engine start"), ` ${n.text}`);
    const text = friendlyRefusal(n.problem.text);
    if (text === null) return null;
    return h("li", { class: "notice ui", "data-key": n.key }, h("b", {}, `UI ${n.problem.code}`), ` ${text}`);
  };
  const paint = (items) => {
    const keep = new Set(items.map((n) => n.key));
    for (const [k, li] of shown) {
      if (keep.has(k)) continue;
      li.remove();
      shown.delete(k);
    }
    for (const n of items) {
      if (shown.has(n.key)) continue;
      const li = row(n);
      if (li === null) continue;
      shown.set(n.key, li);
      list.prepend(li);
    }
  };
  paint(store.get());
  return { el: el5, dispose: store.listen(paint) };
}

// src/shell/themes.ts
var THEMES = ["dark", "light", "stage"];
var KEY = "studio.theme";
function isTheme(x) {
  return x !== null && THEMES.includes(x);
}
function initialTheme() {
  let saved = null;
  try {
    saved = localStorage.getItem(KEY);
  } catch {
    saved = null;
  }
  if (isTheme(saved)) return saved;
  return "dark";
}
function applyTheme(t2, remember = false) {
  document.documentElement.dataset["theme"] = t2;
  if (!remember) return;
  try {
    localStorage.setItem(KEY, t2);
  } catch {
  }
}

// src/shell/open.ts
function openControl(model) {
  const button = h("button", { class: "open", type: "button", "aria-haspopup": "dialog", "aria-expanded": "false" }, "Open");
  const dialog = h("div", { class: "open-dialog", role: "dialog", "aria-label": "open" });
  dialog.hidden = true;
  const el5 = h("span", { class: "open-wrap" }, button, dialog);
  let gen = 0;
  const outside = (ev) => {
    if (ev.target instanceof Node && !el5.contains(ev.target)) close();
  };
  const onKey = (ev) => {
    if (ev.key !== "Escape") return;
    close();
    button.focus();
  };
  function close() {
    document.removeEventListener("pointerdown", outside);
    document.removeEventListener("keydown", onKey);
    gen += 1;
    dialog.hidden = true;
    button.setAttribute("aria-expanded", "false");
  }
  const overrides = h("textarea", {
    name: "overrides",
    rows: "3",
    spellcheck: "false",
    "aria-label": "overrides for the patch picked",
    placeholder: '{"constants": {"pattern_slot": 1}, "params": {"set1.console_link.log": "/tmp/a.log"}}'
  });
  const problem = h("p", { class: "open-problem", role: "status" });
  problem.hidden = true;
  overrides.addEventListener("input", () => problem.hidden = true);
  const loadWithOverrides = (n, root2) => {
    const r = parseOverrides(overrides.value);
    if ("problem" in r) {
      problem.textContent = r.problem;
      problem.hidden = false;
      overrides.focus();
      return;
    }
    close();
    model.loadPatch(n, r.overrides, root2);
  };
  const group = (title, kind, names, pick) => h(
    "section",
    { class: "open-group", "data-kind": kind },
    h("h3", {}, title),
    names.length === 0 ? h("p", { class: "open-none" }, "none") : h("ul", {}, ...names.map((n) => {
      const b = h("button", { class: "open-item", type: "button", "data-name": n }, n);
      b.addEventListener("pointerdown", (ev) => {
        if (ev.button !== 0) return;
        ev.preventDefault();
        ev.stopPropagation();
        b.dataset["picked"] = "1";
        pick(n);
      });
      b.onclick = () => {
        if (b.dataset["picked"] === "1") {
          delete b.dataset["picked"];
          return;
        }
        pick(n);
      };
      return h("li", {}, b);
    }))
  );
  button.onclick = () => {
    if (!dialog.hidden) {
      close();
      return;
    }
    const mine = ++gen;
    dialog.hidden = false;
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", onKey);
    button.setAttribute("aria-expanded", "true");
    problem.hidden = true;
    fill(dialog, h("p", { class: "open-none" }, "listing\u2026"));
    void model.list().then((l) => {
      if (mine !== gen) return;
      fill(dialog, h("section", { class: "open-group open-overrides" }, h("h3", {}, "Overrides (optional, for the patch picked)"), overrides, problem), group("Patches", "preset", l.presets, (n) => loadWithOverrides(n)), ...l.patches.length > 0 ? [group("Workspace patches", "preset", l.patches, (n) => loadWithOverrides(n, WS_PATCH_ROOT))] : [], group("Takes", "take", l.takes, (n) => (close(), model.openTake(n))));
      dialog.tabIndex = -1;
      dialog.focus();
    });
  };
  return { el: el5, dispose: close };
}

// src/shell/run.ts
function runControl(model) {
  const start = h("button", { class: "run-start", type: "button" }, "Start");
  const stop = h("button", { class: "run-stop", type: "button" }, "Stop");
  const el5 = h("span", { class: "run-wrap" }, start, stop);
  const paint = () => {
    const c = model.get();
    start.disabled = c.start === null;
    start.textContent = c.start === "resume" ? "Resume" : "Start";
    stop.disabled = !c.stop;
  };
  start.onclick = () => void model.start();
  stop.onclick = () => void model.stop();
  paint();
  return { el: el5, dispose: model.listen(paint) };
}

// src/shell/layout_model.ts
var LAYOUT_KEY = "studio.layout.v1";
var DEFAULT_MODES = { left: "stack", centre: "stack", right: "stack", bottom: "tabs" };
var SPLIT_MIN = 0.15;
var SPLIT_MAX = 0.85;
var COL_MIN = 160;
var PANE_MIN = 72;
function clampSplit(f) {
  return Number.isFinite(f) ? Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, f)) : null;
}
var PRESET_NAMES = ["default", "focus", "debug", "wide", "mine"];
var PANE_ID = /^[a-z][a-z0-9_-]*$/;
var isPaneId = (x) => typeof x === "string" && PANE_ID.test(x);
var isPreset = (x) => typeof x === "string" && PRESET_NAMES.includes(x);
var isMode = (x) => x === "stack" || x === "tabs";
function blankDocks() {
  return {
    left: { sets: [], collapsed: false },
    centre: { sets: [], collapsed: false },
    right: { sets: [], collapsed: false },
    bottom: { sets: [], collapsed: false }
  };
}
function cloneSet(s2) {
  const n = { id: s2.id, panes: [...s2.panes], active: s2.active, mode: s2.mode };
  if (s2.size !== void 0) n.size = s2.size;
  return n;
}
function cloneDocks(d) {
  const copy = (r) => ({ collapsed: d[r].collapsed, sets: d[r].sets.map(cloneSet) });
  return { left: copy("left"), centre: copy("centre"), right: copy("right"), bottom: copy("bottom") };
}
function clampCol(n) {
  return Math.min(2e3, Math.max(COL_MIN, Math.round(n)));
}
function parseCols(x) {
  if (!isObj(x)) return null;
  const out = {};
  for (const side of ["left", "right"]) {
    const n = x[side];
    if (n === void 0) continue;
    if (!isNum(n)) return null;
    out[side] = clampCol(n);
  }
  return out;
}
function parseSet(x, seen) {
  if (!isObj(x) || !isPaneId(x["id"]) || !isMode(x["mode"])) return null;
  const panes = x["panes"];
  if (!arrayOf(isPaneId)(panes) || panes.length === 0 || new Set(panes).size !== panes.length) return null;
  for (const id of panes) {
    if (seen.has(id)) return null;
    seen.add(id);
  }
  const active = x["active"];
  if (!isPaneId(active) || !panes.includes(active)) return null;
  const set = { id: x["id"], panes: [...panes], active, mode: x["mode"] };
  if ("size" in x && x["size"] !== void 0) {
    if (!isNum(x["size"])) return null;
    const n = Math.round(x["size"]);
    if (n >= PANE_MIN) set.size = n;
  }
  return set;
}
function parseDock(x, seen) {
  if (!isObj(x)) return null;
  const list = x["sets"];
  if (!Array.isArray(list)) return null;
  const sets = [];
  const ids = /* @__PURE__ */ new Set();
  const ok = list.every((raw) => {
    const set = parseSet(raw, seen);
    if (set === null || ids.has(set.id)) return false;
    ids.add(set.id);
    sets.push(set);
    return true;
  });
  if (!ok) return null;
  if ("collapsed" in x && x["collapsed"] !== void 0 && !isBool(x["collapsed"])) return null;
  return { sets, collapsed: x["collapsed"] === true };
}
function parseBody(x) {
  if (!isObj(x) || !isObj(x["docks"])) return null;
  const docks = blankDocks();
  const seen = /* @__PURE__ */ new Set();
  for (const r of REGIONS) {
    if (!(r in x["docks"])) return null;
    const dock = parseDock(x["docks"][r], seen);
    if (dock === null) return null;
    docks[r] = dock;
  }
  let cols = {};
  if ("cols" in x && x["cols"] !== void 0) {
    const c = parseCols(x["cols"]);
    if (c === null) return null;
    cols = c;
  }
  if (!("split" in x) || x["split"] === void 0) return { docks, cols };
  if (!isNum(x["split"])) return null;
  const split = clampSplit(x["split"]);
  if (split === null) return null;
  return { docks, cols, split };
}
function parseLayout(x) {
  if (!isObj(x) || x["v"] !== 1 || !isPreset(x["preset"])) return null;
  const body = parseBody(x);
  if (body === null) return null;
  let mine = null;
  if ("mine" in x && x["mine"] !== void 0 && x["mine"] !== null) {
    const m = parseBody(x["mine"]);
    if (m === null) return null;
    mine = m;
  }
  if (body.split === void 0) return { v: 1, docks: body.docks, cols: body.cols, preset: x["preset"], mine };
  return { v: 1, docks: body.docks, cols: body.cols, split: body.split, preset: x["preset"], mine };
}
function readStoredLayout() {
  let raw;
  try {
    raw = localStorage.getItem(LAYOUT_KEY);
  } catch {
    return { status: "absent" };
  }
  if (raw === null || raw === "") return { status: "absent" };
  let v;
  try {
    v = parseJson(raw);
  } catch {
    return { status: "corrupt" };
  }
  const file = parseLayout(v);
  return file === null ? { status: "corrupt" } : { status: "ok", file };
}
function setToJson(s2) {
  const o = { id: s2.id, panes: s2.panes, active: s2.active, mode: s2.mode };
  if (s2.size !== void 0) o["size"] = Math.round(s2.size);
  return o;
}
function bodyToJson(body) {
  const docks = {};
  for (const r of REGIONS) docks[r] = { sets: body.docks[r].sets.map(setToJson), collapsed: body.docks[r].collapsed };
  const o = { docks, cols: body.cols };
  if (body.split !== void 0) o["split"] = body.split;
  return o;
}
function serializeLayout(file) {
  const o = bodyToJson(file);
  o["v"] = 1;
  o["preset"] = file.preset;
  o["mine"] = file.mine === null ? null : bodyToJson(file.mine);
  return JSON.stringify(o);
}
var presetSeq = 0;
function pid() {
  presetSeq += 1;
  return `p${presetSeq}`;
}
function oneSet(panes, mode, active) {
  const first = panes[0];
  if (first === void 0) return null;
  const a = active !== void 0 && panes.includes(active) ? active : first;
  return { id: pid(), panes: [...panes], active: a, mode };
}
function pushSet(dock, panes, mode, active) {
  const s2 = oneSet(panes, mode, active);
  if (s2 !== null) dock.sets.push(s2);
}
function presetBody(name2, panes) {
  presetSeq = 0;
  const have = new Set(panes.map((p) => p.id));
  const used = /* @__PURE__ */ new Set();
  const take = (...ids) => {
    const out = [];
    for (const id of ids) {
      if (!have.has(id) || used.has(id)) continue;
      used.add(id);
      out.push(id);
    }
    return out;
  };
  const rest = (region) => {
    const out = [];
    for (const p of panes) {
      if (used.has(p.id) || (p.region ?? "centre") !== region) continue;
      used.add(p.id);
      out.push(p.id);
    }
    return out;
  };
  const docks = blankDocks();
  if (name2 === "default") {
    for (const r of REGIONS) pushSet(docks[r], panes.filter((p) => (p.region ?? "centre") === r).map((p) => p.id), DEFAULT_MODES[r]);
    return { docks, cols: {} };
  }
  if (name2 === "focus") {
    pushSet(docks.centre, take("editor"), "tabs");
    pushSet(docks.centre, take("juggle"), "tabs");
    pushSet(docks.centre, rest("centre"), "tabs");
    pushSet(docks.left, [...take("patch", "conductor"), ...rest("left")], "stack");
    pushSet(docks.right, [...take("status", "inspector"), ...rest("right")], "stack");
    pushSet(docks.bottom, [...take("timeline", "prompt", "harness"), ...rest("bottom")], "tabs", "timeline");
    if (docks.left.sets.length > 0) docks.left.collapsed = true;
    if (docks.right.sets.length > 0) docks.right.collapsed = true;
    if (docks.bottom.sets.length > 0) docks.bottom.collapsed = true;
    return { docks, cols: {} };
  }
  if (name2 === "debug") {
    pushSet(docks.centre, take("timeline", "juggle"), "tabs", "timeline");
    pushSet(docks.centre, rest("centre"), "tabs");
    pushSet(docks.right, take("status"), "tabs");
    pushSet(docks.right, take("inspector"), "tabs");
    pushSet(docks.right, rest("right"), "stack");
    pushSet(docks.left, [...take("editor", "patch", "conductor"), ...rest("left")], "stack");
    pushSet(docks.bottom, [...take("prompt", "harness"), ...rest("bottom")], "tabs");
    if (docks.left.sets.length > 0) docks.left.collapsed = true;
    if (docks.bottom.sets.length > 0) docks.bottom.collapsed = true;
    return { docks, cols: { right: 420 }, split: 0.62 };
  }
  pushSet(docks.centre, take("juggle"), "tabs");
  const bottom = [];
  for (const p of panes) if (!used.has(p.id)) bottom.push(p.id);
  const timelineFirst = [...bottom.filter((id) => id === "timeline"), ...bottom.filter((id) => id !== "timeline")];
  pushSet(docks.bottom, timelineFirst, "tabs", "timeline");
  return { docks, cols: {}, split: 0.58 };
}

// src/shell/desktop.ts
var KEY2 = "studio.dock";
function loadDock() {
  try {
    const raw = localStorage.getItem(KEY2);
    if (raw === null) return {};
    const out = {};
    for (const part of raw.split(";")) {
      const [id, r] = part.split("=");
      const region = REGIONS.find((x) => x === r);
      if (id !== void 0 && id !== "" && region !== void 0) out[id] = region;
    }
    return out;
  } catch {
    return {};
  }
}
function saveDock(d) {
  try {
    localStorage.setItem(
      KEY2,
      Object.entries(d).map(([id, r]) => `${id}=${r}`).join(";")
    );
  } catch {
  }
}
var MODES_KEY = "studio.regions";
var TAB_KEY = "studio.tab";
function loadPairs(key, ok) {
  try {
    const raw = localStorage.getItem(key);
    const out = {};
    for (const part of (raw ?? "").split(";")) {
      const [r, v] = part.split("=");
      const region = REGIONS.find((x) => x === r);
      if (region !== void 0 && v !== void 0 && ok(v)) out[region] = v;
    }
    return out;
  } catch {
    return {};
  }
}
function savePairs(key, d) {
  try {
    localStorage.setItem(
      key,
      REGIONS.flatMap((r) => d[r] === void 0 ? [] : [`${r}=${d[r]}`]).join(";")
    );
  } catch {
  }
}
var isMode2 = (v) => v === "stack" || v === "tabs";
var SPLIT_KEY = "studio.split";
function loadSplit() {
  try {
    const raw = localStorage.getItem(SPLIT_KEY);
    if (raw === null) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.min(0.85, Math.max(0.15, n)) : null;
  } catch {
    return null;
  }
}
function saveSplit(f) {
  try {
    localStorage.setItem(SPLIT_KEY, String(f));
  } catch {
  }
}
var COL_DEFAULT = { left: 300, right: 340 };
var COLS_KEY = "studio.cols";
var PANEH_KEY = "studio.paneh";
function loadNums(key) {
  try {
    const out = {};
    for (const part of (localStorage.getItem(key) ?? "").split(";")) {
      const i = part.indexOf("=");
      if (i <= 0) continue;
      const n = Number(part.slice(i + 1));
      if (Number.isFinite(n) && n >= 0) out[part.slice(0, i)] = n;
    }
    return out;
  } catch {
    return {};
  }
}
function saveNums(key, d) {
  try {
    const s2 = Object.entries(d).map(([k, v]) => `${k}=${Math.round(v)}`).join(";");
    if (s2 === "") localStorage.removeItem(key);
    else localStorage.setItem(key, s2);
  } catch {
  }
}
var FOLDABLE = ["left", "right", "bottom"];
var PRESET_CHOICES = [
  { value: "default", label: "Default", title: "Today's layout" },
  { value: "focus", label: "Focus", title: "Program and juggle view, side docks collapsed" },
  { value: "debug", label: "Debug", title: "Timeline, Inspector and Status prominent" },
  { value: "wide", label: "Wide view", title: "Juggle view in the centre, everything else tabbed along the bottom" },
  { value: "mine", label: "My layout", title: "The layout you arranged" }
];
function colsOf(cols) {
  const out = {};
  const left = cols["left"];
  const right = cols["right"];
  if (left !== void 0) out.left = left;
  if (right !== void 0) out.right = right;
  return out;
}
var DesktopLayout = class {
  el;
  regions;
  dock = {};
  last = [];
  modes = {};
  tabs = {};
  cols = {};
  paneH = {};
  paneSplits = /* @__PURE__ */ new Map();
  docks = blankDocks();
  /** True once the viewer has a `studio.layout.v1` (a drag, a fold, a preset). Until then the legacy keys win. */
  explicit = false;
  mine = null;
  preset = "default";
  splitValue = null;
  seq = 0;
  drag = null;
  homeStrip = null;
  armed = false;
  swallowClick = false;
  ghost = null;
  dropLayer = null;
  marker = null;
  hot = null;
  setEls = /* @__PURE__ */ new Map();
  stripEls = /* @__PURE__ */ new Map();
  setSplits = /* @__PURE__ */ new Map();
  folds = {};
  presetSel;
  sep;
  controls;
  constructor() {
    const stored = readStoredLayout();
    if (stored.status === "ok") this.installLoaded(stored.file);
    else if (stored.status === "absent") {
      this.dock = loadDock();
      this.modes = loadPairs(MODES_KEY, isMode2);
      this.tabs = loadPairs(TAB_KEY, (v) => /^[a-z][a-z0-9_-]*$/.test(v));
      this.cols = loadNums(COLS_KEY);
      this.paneH = loadNums(PANEH_KEY);
      this.splitValue = loadSplit();
    }
    this.regions = {
      left: h("div", { class: "region left", "data-region": "left" }),
      centre: h("div", { class: "region centre", "data-region": "centre" }),
      right: h("div", { class: "region right", "data-region": "right" }),
      bottom: h("div", { class: "region bottom", "data-region": "bottom" })
    };
    for (const r of FOLDABLE) {
      const b = h("button", { type: "button", class: "dock-fold", "data-fold": r });
      b.addEventListener("click", () => this.toggleCollapse(r));
      this.folds[r] = b;
      this.regions[r].addEventListener("dblclick", (e) => {
        if (!(e.target instanceof Element) || e.target.closest(".region-tabs") === null) return;
        this.toggleCollapse(r);
      });
    }
    const details = h("details", { class: "layout-menu" }, h("summary", {}, "layout"));
    for (const r of REGIONS) {
      const sel = h("select", { class: "region-mode", "data-region-mode": r, "aria-label": `${r} region: stacked or tabs` });
      for (const m of ["stack", "tabs"]) sel.append(h("option", { value: m }, m));
      sel.value = this.modeOf(r);
      sel.onchange = () => {
        const m = ["stack", "tabs"].find((x) => x === sel.value);
        if (m !== void 0) this.setMode(r, m);
      };
      details.append(h("label", { class: "layout-row" }, `${r} `, sel));
    }
    this.presetSel = h("select", { class: "layout-preset", "aria-label": "layout" });
    for (const c of PRESET_CHOICES) this.presetSel.append(h("option", { value: c.value, title: c.title }, c.label));
    this.presetSel.value = this.preset;
    this.presetSel.addEventListener("change", () => {
      const v = PRESET_NAMES.find((x) => x === this.presetSel.value);
      if (v !== void 0) this.applyPreset(v);
    });
    const reset = h("button", { type: "button", class: "layout-reset" }, "Reset to default");
    reset.addEventListener("click", () => this.resetLayout());
    this.controls = h("div", { class: "layout-controls" }, h("label", { class: "layout-picker" }, "Layout ", this.presetSel), reset, details);
    this.sep = h("div", { class: "pane-split pane-split-y split-sep", role: "separator", "aria-orientation": "horizontal", "aria-valuemin": "15", "aria-valuemax": "85", "aria-label": "resize the top and bottom regions", tabindex: "0", title: "drag to resize; double-click to reset" });
    const vLeft = this.colSplit("left");
    const vRight = this.colSplit("right");
    this.el = h("main", { class: "desktop" }, this.sep, this.regions.left, vLeft, this.regions.centre, vRight, this.regions.right, this.regions.bottom);
    this.applyCols();
    this.applySplit(stored.status === "absent" ? this.splitValue : stored.status === "ok" ? this.splitValue : null);
    if (this.splitValue !== null) {
      const f = this.splitValue;
      requestAnimationFrame(() => {
        if (this.splitValue === f) this.applySplit(f);
      });
    }
    this.wireSplit(this.sep);
    this.syncFolds();
  }
  installLoaded(file) {
    this.docks = cloneDocks(file.docks);
    this.explicit = true;
    this.preset = file.preset;
    this.mine = file.mine === null ? null : { docks: cloneDocks(file.mine.docks), cols: { ...file.mine.cols }, ...file.mine.split !== void 0 ? { split: file.mine.split } : {} };
    this.cols = {};
    if (file.cols.left !== void 0) this.cols["left"] = file.cols.left;
    if (file.cols.right !== void 0) this.cols["right"] = file.cols.right;
    this.splitValue = file.split ?? null;
    this.dock = {};
    this.modes = {};
    this.tabs = {};
    for (const r of REGIONS) {
      const first = this.docks[r].sets[0];
      if (first === void 0) continue;
      this.modes[r] = first.mode;
      this.tabs[r] = first.active;
      for (const s2 of this.docks[r].sets) {
        for (const id of s2.panes) this.dock[id] = r;
        const n = /^s(\d+)$/.exec(s2.id);
        const num2 = n?.[1];
        if (num2 !== void 0) this.seq = Math.max(this.seq, Number(num2));
      }
    }
  }
  applySplit(f) {
    this.splitValue = f;
    if (f === null) {
      for (const k of ["--split", "--split-top", "--desk-top"]) this.el.style.removeProperty(k);
      this.sep.removeAttribute("aria-valuenow");
      return;
    }
    this.el.style.setProperty("--split", String(f));
    this.el.style.setProperty("--split-top", `calc(${f} * 100vh)`);
    this.el.style.setProperty("--desk-top", `${Math.max(0, Math.round(this.el.getBoundingClientRect().top + window.scrollY))}px`);
    this.sep.setAttribute("aria-valuenow", String(Math.round(f * 100)));
  }
  wireSplit(sep) {
    const set = (f) => {
      const c = Number.isFinite(f) ? Math.min(0.85, Math.max(0.15, f)) : null;
      if (c === null) return;
      this.applySplit(c);
      saveSplit(c);
    };
    sep.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 && e.pointerType === "mouse") return;
      e.preventDefault();
      try {
        sep.setPointerCapture(e.pointerId);
      } catch {
      }
      const top2 = this.el.getBoundingClientRect().top + 8;
      const move = (m) => set((m.clientY - top2) / window.innerHeight);
      const end = () => {
        sep.removeEventListener("pointermove", move);
        sep.removeEventListener("pointerup", end);
        sep.removeEventListener("pointercancel", end);
        sep.removeEventListener("lostpointercapture", end);
        if (this.explicit) this.rememberCustom();
      };
      sep.addEventListener("pointermove", move);
      sep.addEventListener("pointerup", end);
      sep.addEventListener("pointercancel", end);
      sep.addEventListener("lostpointercapture", end);
    });
    sep.addEventListener("keydown", (e) => {
      const d = e.key === "ArrowUp" ? -0.05 : e.key === "ArrowDown" ? 0.05 : 0;
      if (d === 0) return;
      e.preventDefault();
      set((sep.getBoundingClientRect().top - this.el.getBoundingClientRect().top - 8) / window.innerHeight + d);
      if (this.explicit) this.rememberCustom();
    });
    sep.addEventListener("dblclick", () => {
      try {
        localStorage.removeItem(SPLIT_KEY);
      } catch {
      }
      this.applySplit(null);
      if (this.explicit) this.rememberCustom();
    });
  }
  applyCols() {
    const set = (name2, px) => {
      if (px === void 0) this.el.style.removeProperty(name2);
      else this.el.style.setProperty(name2, `${Math.round(px)}px`);
    };
    set("--col-left", this.cols["left"]);
    set("--col-right", this.cols["right"]);
  }
  colSplit(side) {
    const s2 = h("div", {
      class: `pane-split pane-split-x vsplit-${side}`,
      role: "separator",
      "aria-orientation": "vertical",
      tabindex: "0",
      title: "drag to resize; double-click to reset"
    });
    s2.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 && e.pointerType === "mouse") return;
      e.preventDefault();
      const x0 = e.clientX;
      const start = this.cols[side] ?? COL_DEFAULT[side];
      try {
        s2.setPointerCapture(e.pointerId);
      } catch {
      }
      const move = (m) => {
        const dx = m.clientX - x0;
        const row = this.el.getBoundingClientRect().width;
        const other = this.cols[side === "left" ? "right" : "left"] ?? COL_DEFAULT[side === "left" ? "right" : "left"];
        const max = Math.max(COL_MIN, row - other - COL_MIN - 32);
        const next = Math.round(Math.min(max, Math.max(COL_MIN, side === "left" ? start + dx : start - dx)));
        this.cols[side] = next;
        this.applyCols();
      };
      const end = () => {
        s2.removeEventListener("pointermove", move);
        s2.removeEventListener("pointerup", end);
        s2.removeEventListener("pointercancel", end);
        saveNums(COLS_KEY, this.cols);
        if (this.explicit) this.rememberCustom();
      };
      s2.addEventListener("pointermove", move);
      s2.addEventListener("pointerup", end);
      s2.addEventListener("pointercancel", end);
    });
    s2.addEventListener("dblclick", () => {
      delete this.cols[side];
      saveNums(COLS_KEY, this.cols);
      this.applyCols();
      if (this.explicit) this.rememberCustom();
    });
    return s2;
  }
  paneSplit(a, b) {
    const key = `${a}|${b}`;
    const have = this.paneSplits.get(key);
    if (have !== void 0) return have;
    const s2 = h("div", {
      class: "pane-split pane-split-y",
      role: "separator",
      "aria-orientation": "horizontal",
      tabindex: "0",
      title: "drag to resize; double-click to reset",
      "data-split": key
    });
    s2.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 && e.pointerType === "mouse") return;
      const boxA = this.el.querySelector(`[data-pane="${a}"]`);
      const boxB = this.el.querySelector(`[data-pane="${b}"]`);
      if (boxA === null || boxB === null) return;
      e.preventDefault();
      const y0 = e.clientY;
      const hA = boxA.getBoundingClientRect().height;
      const hB = boxB.getBoundingClientRect().height;
      try {
        s2.setPointerCapture(e.pointerId);
      } catch {
      }
      const move = (m) => {
        const nextA = Math.round(Math.min(hA + hB - PANE_MIN, Math.max(PANE_MIN, hA + (m.clientY - y0))));
        const nextB = Math.round(hA + hB - nextA);
        this.paneH[a] = nextA;
        this.paneH[b] = nextB;
        boxA.style.flex = `0 0 ${nextA}px`;
        boxB.style.flex = `0 0 ${nextB}px`;
      };
      const end = () => {
        s2.removeEventListener("pointermove", move);
        s2.removeEventListener("pointerup", end);
        s2.removeEventListener("pointercancel", end);
        saveNums(PANEH_KEY, this.paneH);
        if (this.explicit) this.rememberCustom();
      };
      s2.addEventListener("pointermove", move);
      s2.addEventListener("pointerup", end);
      s2.addEventListener("pointercancel", end);
    });
    s2.addEventListener("dblclick", () => {
      delete this.paneH[a];
      delete this.paneH[b];
      saveNums(PANEH_KEY, this.paneH);
      this.arrange(this.last);
      if (this.explicit) this.rememberCustom();
    });
    this.paneSplits.set(key, s2);
    return s2;
  }
  regionOf(d) {
    if (this.explicit) {
      for (const r of REGIONS) if (this.docks[r].sets.some((s2) => s2.panes.includes(d.id))) return r;
    }
    return this.dock[d.id] ?? d.region ?? "centre";
  }
  modeOf(r) {
    if (this.explicit) {
      const m2 = this.docks[r].sets[0]?.mode;
      if (m2 === "stack" || m2 === "tabs") return m2;
    }
    const m = this.modes[r];
    return m !== void 0 && isMode2(m) ? m : DEFAULT_MODES[r];
  }
  /** Show a region's panes stacked or as tabs (the layout menu does this) and remember it. */
  setMode(r, m) {
    this.modes[r] = m;
    savePairs(MODES_KEY, this.modes);
    for (const s2 of this.docks[r].sets) s2.mode = m;
    const sel = this.controls.querySelector(`select[data-region-mode="${r}"]`);
    if (sel instanceof HTMLSelectElement) sel.value = m;
    if (this.explicit) this.writeLayout();
    this.arrange(this.last);
  }
  /** Show this pane's tab in its region (a tab strip button does this) and remember it. */
  pick(r, id) {
    this.tabs[r] = id;
    savePairs(TAB_KEY, this.tabs);
    for (const s2 of this.docks[r].sets) if (s2.panes.includes(id)) s2.active = id;
    if (this.explicit) {
      if (this.preset === "mine") this.mine = this.captureBody();
      this.writeLayout();
    }
    this.arrange(this.last);
  }
  arrange(panes) {
    this.last = panes;
    if (this.explicit) this.reconcile(panes);
    else this.rebuildDefaults(panes);
    for (const p of panes) this.ensureMenu(p);
    for (const r of REGIONS) this.renderRegion(r);
    const n = (r) => this.docks[r].sets.reduce((a, s2) => a + s2.panes.length, 0);
    this.el.dataset["nobottom"] = n("bottom") === 0 ? "1" : "0";
    this.el.dataset["noleft"] = n("left") === 0 ? "1" : "0";
    this.el.dataset["noright"] = n("right") === 0 ? "1" : "0";
    this.el.dataset["regions"] = REGIONS.filter((r) => n(r) > 0).join(" ");
    this.el.dataset["collapseLeft"] = this.docks.left.collapsed ? "1" : "0";
    this.el.dataset["collapseRight"] = this.docks.right.collapsed ? "1" : "0";
    this.el.dataset["collapseBottom"] = this.docks.bottom.collapsed ? "1" : "0";
    this.syncFolds();
    this.syncSelects();
    this.pruneEls();
  }
  /** Move a pane to a region (the dock menu does this) and remember it. */
  move(id, r) {
    if (this.explicit) {
      this.removePane(id);
      this.dock[id] = r;
      let set = this.docks[r].sets[0];
      if (set === void 0) {
        set = { id: this.freshId(), panes: [], active: id, mode: this.modeOf(r) };
        this.docks[r].sets.push(set);
      }
      set.panes.push(id);
      if (r !== "centre") this.docks[r].collapsed = false;
      this.writeLayout();
    } else this.dock[id] = r;
    saveDock(this.dock);
    this.arrange(this.last);
  }
  rebuildDefaults(panes) {
    const next = blankDocks();
    for (const p of panes) {
      const r = this.regionOf(p.def);
      let set = next[r].sets[0];
      if (set === void 0) {
        set = { id: `d-${r}`, panes: [], active: p.def.id, mode: this.modeOf(r) };
        next[r].sets.push(set);
      }
      set.panes.push(p.def.id);
    }
    for (const r of REGIONS) {
      const set = next[r].sets[0];
      const first = set?.panes[0];
      if (set === void 0 || first === void 0) continue;
      const want = this.tabs[r];
      set.active = want !== void 0 && set.panes.includes(want) ? want : first;
    }
    this.docks = next;
  }
  reconcile(panes) {
    const ids = new Set(panes.map((p) => p.def.id));
    const seen = /* @__PURE__ */ new Set();
    for (const r of REGIONS) {
      const sets = [];
      for (const s2 of this.docks[r].sets) {
        const keep = s2.panes.filter((id) => ids.has(id) && !seen.has(id));
        for (const id of keep) seen.add(id);
        const first = keep[0];
        if (first === void 0) continue;
        const n = { id: s2.id, panes: keep, active: keep.includes(s2.active) ? s2.active : first, mode: s2.mode };
        if (s2.size !== void 0) n.size = s2.size;
        sets.push(n);
      }
      this.docks[r] = { collapsed: this.docks[r].collapsed, sets };
    }
    for (const p of panes) {
      if (seen.has(p.def.id) || this.drag?.id === p.def.id) continue;
      const r = this.dock[p.def.id] ?? p.def.region ?? "centre";
      let set = this.docks[r].sets[0];
      if (set === void 0) {
        set = { id: this.freshId(), panes: [], active: p.def.id, mode: DEFAULT_MODES[r] };
        this.docks[r].sets.push(set);
      }
      set.panes.push(p.def.id);
    }
  }
  /** Copy the legacy placement into docks so a drag has something to edit. Does not write storage. */
  materialize() {
    if (this.explicit) return;
    this.rebuildDefaults(this.last);
    this.explicit = true;
  }
  renderRegion(r) {
    const region = this.regions[r];
    const dock = this.docks[r];
    region.dataset["collapsed"] = dock.collapsed ? "1" : "0";
    const byId = new Map(this.last.map((p) => [p.def.id, p]));
    const want = [];
    const fold = r === "centre" ? void 0 : this.folds[r];
    if (fold !== void 0) want.push(fold);
    const multi = dock.sets.length > 1;
    for (let i = 0; i < dock.sets.length; i++) {
      const set = dock.sets[i];
      const next = dock.sets[i + 1];
      if (set === void 0) continue;
      const el5 = this.dockSetEl(set.id);
      if (multi && set.size !== void 0) el5.style.flex = `0 0 ${Math.round(set.size)}px`;
      else el5.style.flex = multi ? "1 1 0" : "1 1 auto";
      this.renderSet(r, set, el5, byId);
      want.push(el5);
      if (next !== void 0) want.push(this.setSplit(set.id, next.id));
    }
    this.placeChildren(region, want);
    const count = dock.sets.reduce((a, s2) => a + s2.panes.length, 0);
    const only = dock.sets.length === 1 ? dock.sets[0] : void 0;
    const tabbed = only !== void 0 && only.mode === "tabs" && only.panes.length > 1;
    region.dataset["empty"] = count === 0 ? "1" : "0";
    region.dataset["mode"] = tabbed ? "tabs" : "stack";
  }
  renderSet(r, set, el5, byId) {
    const members = [];
    for (const id of set.panes) {
      const p = byId.get(id);
      if (p !== void 0) members.push(p);
    }
    const tabbed = set.mode === "tabs" && members.length > 1;
    const shown = tabbed ? members.find((p) => p.def.id === set.active) ?? members[0] : void 0;
    const want = [];
    if (tabbed) {
      const strip = this.stripFor(set.id, r);
      this.fillStrip(strip, r, members);
      for (const b of strip.children) b.setAttribute("aria-selected", String(b.getAttribute("data-tab") === shown?.def.id));
      want.push(strip);
    }
    for (let n = 0; n < members.length; n++) {
      const p = members[n];
      const next = members[n + 1];
      if (p === void 0) continue;
      want.push(p.box);
      p.box.hidden = shown !== void 0 && p !== shown;
      if (!tabbed && next !== void 0) want.push(this.paneSplit(p.def.id, next.def.id));
      if (tabbed || members.length < 2) p.box.style.flex = "1 1 auto";
      else {
        const px = this.paneH[p.def.id];
        p.box.style.flex = px === void 0 ? "1 1 0" : `0 0 ${Math.round(px)}px`;
      }
    }
    this.placeChildren(el5, want);
  }
  placeChildren(parent, want) {
    for (let i = 0; i < want.length; i++) {
      const node = want[i];
      if (node !== void 0 && parent.children[i] !== node) parent.insertBefore(node, parent.children[i] ?? null);
    }
    while (parent.children.length > want.length) parent.lastElementChild?.remove();
  }
  dockSetEl(id) {
    let el5 = this.setEls.get(id);
    if (el5 === void 0) {
      el5 = h("div", { class: "dock-set", "data-set": id });
      this.setEls.set(id, el5);
    }
    return el5;
  }
  /** Rebuild a tab strip. A pure reorder keeps the buttons and slides them; anything else replaces them. */
  fillStrip(strip, r, members) {
    const ids = members.map((p) => p.def.id).join(" ");
    if (strip.dataset["ids"] === ids) return;
    const prev = (strip.dataset["ids"] ?? "").split(" ").filter((s2) => s2 !== "");
    const next = members.map((p) => p.def.id);
    const same = prev.length === next.length && next.every((id) => prev.includes(id));
    if (!same) {
      strip.dataset["ids"] = ids;
      strip.replaceChildren(...members.map((p) => this.tabButton(r, p)));
      return;
    }
    const before = /* @__PURE__ */ new Map();
    for (const child of strip.children) {
      if (!(child instanceof HTMLElement)) continue;
      const id = child.getAttribute("data-tab");
      if (id !== null) before.set(id, child.getBoundingClientRect().left);
    }
    const buttons = [];
    for (const p of members) {
      const have = [...strip.children].find((c) => c instanceof HTMLElement && c.getAttribute("data-tab") === p.def.id);
      buttons.push(have instanceof HTMLElement ? have : this.tabButton(r, p));
    }
    for (let i = 0; i < buttons.length; i++) {
      const b = buttons[i];
      if (b !== void 0 && strip.children[i] !== b) strip.insertBefore(b, strip.children[i] ?? null);
    }
    strip.dataset["ids"] = ids;
    for (const b of buttons) {
      const id = b.getAttribute("data-tab") ?? "";
      const was = before.get(id);
      if (was === void 0) continue;
      const dx = Math.round(was - b.getBoundingClientRect().left);
      if (dx === 0) continue;
      b.style.transition = "none";
      b.style.transform = `translateX(${dx}px)`;
      requestAnimationFrame(() => {
        b.style.transition = "transform 140ms ease";
        b.style.transform = "";
      });
    }
  }
  stripFor(id, r) {
    let strip = this.stripEls.get(id);
    if (strip === void 0) {
      strip = h("div", { class: "region-tabs", role: "tablist", "aria-label": `${r} panes` });
      this.stripEls.set(id, strip);
    }
    return strip;
  }
  tabButton(r, p) {
    const b = h("button", { type: "button", role: "tab", class: "region-tab", "data-tab": p.def.id }, p.def.title);
    b.addEventListener("pointerdown", (e) => this.arm(e, p.def.id));
    b.addEventListener("click", (e) => {
      if (this.swallowClick) {
        this.swallowClick = false;
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      this.pick(r, p.def.id);
    });
    return b;
  }
  setSplit(aId, bId) {
    const key = `${aId}|${bId}`;
    const have = this.setSplits.get(key);
    if (have !== void 0) return have;
    const s2 = h("div", {
      class: "pane-split pane-split-y",
      role: "separator",
      "aria-orientation": "horizontal",
      tabindex: "0",
      title: "drag to resize; double-click to reset",
      "data-set-split": key
    });
    const find2 = (id) => {
      for (const r of REGIONS) {
        const hit = this.docks[r].sets.find((x) => x.id === id);
        if (hit !== void 0) return hit;
      }
      return void 0;
    };
    s2.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 && e.pointerType === "mouse") return;
      const elA = this.setEls.get(aId);
      const elB = this.setEls.get(bId);
      const setA = find2(aId);
      const setB = find2(bId);
      if (elA === void 0 || elB === void 0 || setA === void 0 || setB === void 0) return;
      e.preventDefault();
      const y0 = e.clientY;
      const hA = elA.getBoundingClientRect().height;
      const hB = elB.getBoundingClientRect().height;
      try {
        s2.setPointerCapture(e.pointerId);
      } catch {
      }
      const move = (m) => {
        const nextA = Math.round(Math.min(hA + hB - PANE_MIN, Math.max(PANE_MIN, hA + (m.clientY - y0))));
        const nextB = Math.round(hA + hB - nextA);
        setA.size = nextA;
        setB.size = nextB;
        elA.style.flex = `0 0 ${nextA}px`;
        elB.style.flex = `0 0 ${nextB}px`;
      };
      const end = () => {
        s2.removeEventListener("pointermove", move);
        s2.removeEventListener("pointerup", end);
        s2.removeEventListener("pointercancel", end);
        if (this.explicit) this.rememberCustom();
      };
      s2.addEventListener("pointermove", move);
      s2.addEventListener("pointerup", end);
      s2.addEventListener("pointercancel", end);
    });
    s2.addEventListener("dblclick", () => {
      const setA = find2(aId);
      const setB = find2(bId);
      if (setA !== void 0) delete setA.size;
      if (setB !== void 0) delete setB.size;
      this.arrange(this.last);
      if (this.explicit) this.rememberCustom();
    });
    this.setSplits.set(key, s2);
    return s2;
  }
  ensureMenu(p) {
    if (p.header.dataset["dragArm"] !== "1") {
      p.header.dataset["dragArm"] = "1";
      p.header.addEventListener("pointerdown", (e) => this.arm(e, p.def.id));
    }
    if (p.header.querySelector("select.dock") !== null) return;
    const sel = h("select", { class: "dock", "aria-label": `dock ${p.def.title}` });
    for (const r of REGIONS) sel.append(h("option", { value: r }, r));
    sel.value = this.regionOf(p.def);
    sel.onchange = () => {
      const r = REGIONS.find((x) => x === sel.value);
      if (r !== void 0) this.move(p.def.id, r);
    };
    p.header.append(sel);
  }
  syncSelects() {
    if (this.drag !== null) return;
    for (const p of this.last) {
      const sel = p.header.querySelector("select.dock");
      if (!(sel instanceof HTMLSelectElement)) continue;
      const region = this.regionOf(p.def);
      if (sel.value !== region) sel.value = region;
    }
  }
  syncFolds() {
    const glyph = (r, c) => {
      if (r === "bottom") return c ? "\u02C4" : "\u02C5";
      if (r === "left") return c ? "\u203A" : "\u2039";
      return c ? "\u2039" : "\u203A";
    };
    for (const r of FOLDABLE) {
      const b = this.folds[r];
      if (b === void 0) continue;
      const c = this.docks[r].collapsed;
      b.textContent = glyph(r, c);
      b.setAttribute("aria-expanded", String(!c));
      const label = `${c ? "expand" : "collapse"} ${r} dock`;
      b.setAttribute("aria-label", label);
      b.title = label;
    }
  }
  syncControls() {
    if (this.presetSel.value !== this.preset) this.presetSel.value = this.preset;
    for (const r of REGIONS) {
      const sel = this.controls.querySelector(`select[data-region-mode="${r}"]`);
      if (sel instanceof HTMLSelectElement && sel.value !== this.modeOf(r)) sel.value = this.modeOf(r);
    }
    this.syncFolds();
  }
  toggleCollapse(r) {
    this.materialize();
    this.docks[r].collapsed = !this.docks[r].collapsed;
    this.arrange(this.last);
    this.rememberCustom();
  }
  arm(e, id) {
    if (this.armed || this.drag !== null) return;
    if (e.button !== 0 && e.pointerType === "mouse") return;
    const host = e.currentTarget;
    if (!(host instanceof HTMLElement)) return;
    if (host.classList.contains("pane-head") && e.target instanceof Element && e.target.closest("select, input, button, textarea, a") !== null) return;
    this.armed = true;
    const pid2 = e.pointerId;
    const x0 = e.clientX;
    const y0 = e.clientY;
    const home = host.classList.contains("region-tab") ? host.closest(".region-tabs") : null;
    let started = false;
    const stop = () => {
      this.armed = false;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      window.removeEventListener("keydown", key);
    };
    const move = (m) => {
      if (m.pointerId !== pid2) return;
      if (!started) {
        if (Math.hypot(m.clientX - x0, m.clientY - y0) < 6) return;
        started = true;
        this.swallowClick = true;
        this.homeStrip = home instanceof HTMLElement ? home : null;
        if (this.homeStrip !== null && this.insideStrip(this.homeStrip, m.clientX, m.clientY)) this.beginReorder(id);
        else this.beginDrag(id);
        try {
          document.body.setPointerCapture(pid2);
        } catch {
        }
      }
      m.preventDefault();
      const strip = this.homeStrip;
      if (this.drag?.reordering && strip !== null && this.insideStrip(strip, m.clientX, m.clientY)) {
        this.slideTab(m.clientX);
        return;
      }
      if (this.drag?.reordering) this.undock();
      this.dragMove(m.clientX, m.clientY);
    };
    const up = (m) => {
      if (m.pointerId !== pid2) return;
      stop();
      if (started) this.endDrag(m.type === "pointercancel" ? "cancel" : "drop");
    };
    const key = (k) => {
      if (k.key !== "Escape" || !started) return;
      k.preventDefault();
      stop();
      this.endDrag("cancel");
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    window.addEventListener("keydown", key);
  }
  /** A tab dragged along its own strip stays docked and the neighbours slide. Leaving the strip undocks it. */
  beginReorder(id) {
    const wasExplicit = this.explicit;
    this.materialize();
    this.drag = { id, snap: cloneDocks(this.docks), wasExplicit, reordering: true };
  }
  beginDrag(id) {
    const wasExplicit = this.explicit;
    this.materialize();
    const snap2 = cloneDocks(this.docks);
    this.removePane(id);
    this.drag = { id, snap: snap2, wasExplicit, reordering: false };
    this.showGhost(id);
  }
  /** The in-strip reorder has left the strip: take the pane out and follow the pointer. */
  undock() {
    const drag = this.drag;
    if (drag === null || !drag.reordering) return;
    drag.reordering = false;
    this.removePane(drag.id);
    this.arrange(this.last);
    this.showGhost(drag.id);
  }
  showGhost(id) {
    this.el.dataset["drag"] = "1";
    const title = this.last.find((p) => p.def.id === id)?.def.title ?? id;
    this.ghost = h("div", { class: "dock-ghost", "aria-hidden": "true" }, title);
    document.body.append(this.ghost);
    this.dropLayer = h("div", { class: "drop-layer", "aria-hidden": "true" });
    document.body.append(this.dropLayer);
    document.body.classList.add("dock-dragging");
  }
  endDrag(why) {
    const drag = this.drag;
    if (drag === null) return;
    const hot = why === "drop" ? this.hot : null;
    const reordering = drag.reordering;
    this.drag = null;
    this.hot = null;
    this.homeStrip = null;
    this.clearChrome();
    if (reordering && why === "drop") {
      this.arrange(this.last);
      this.rememberCustom();
    } else if (!reordering && hot !== null) {
      this.dropPane(drag.id, hot);
      this.arrange(this.last);
      this.rememberCustom();
    } else {
      this.docks = drag.snap;
      this.explicit = drag.wasExplicit;
      this.arrange(this.last);
    }
    setTimeout(() => {
      this.swallowClick = false;
    }, 0);
  }
  clearChrome() {
    delete this.el.dataset["drag"];
    this.ghost?.remove();
    this.ghost = null;
    this.dropLayer?.remove();
    this.dropLayer = null;
    this.marker?.remove();
    this.marker = null;
    document.body.classList.remove("dock-dragging");
  }
  /** Slide `id` to the gap under x. The index counts the other tabs, so the dragged tab's own box does not flicker. */
  slideTab(x) {
    const drag = this.drag;
    const strip = this.homeStrip;
    if (drag === null || strip === null) return;
    const located = this.locate(drag.id);
    if (located === void 0) return;
    const at2 = this.insertionIndex(strip, x, drag.id);
    if (this.moveTo(located.set, drag.id, at2)) this.arrange(this.last);
    this.placeMarker(strip, at2, drag.id);
  }
  locate(id) {
    for (const r of REGIONS) {
      const set = this.docks[r].sets.find((s2) => s2.panes.includes(id));
      if (set !== void 0) return { set };
    }
    return void 0;
  }
  /** Where `x` falls among the strip's tabs. `ignore` is left out (the tab being slid). */
  insertionIndex(strip, x, ignore) {
    const buttons = [...strip.querySelectorAll(".region-tab")];
    let index = 0;
    for (const b of buttons) {
      if (ignore !== null && b.getAttribute("data-tab") === ignore) continue;
      const r = b.getBoundingClientRect();
      if (x < r.left + r.width / 2) return index;
      index += 1;
    }
    return index;
  }
  moveTo(set, id, at2) {
    const from = set.panes.indexOf(id);
    if (from < 0 || at2 === from) return false;
    const next = set.panes.filter((p) => p !== id);
    next.splice(Math.max(0, Math.min(at2, next.length)), 0, id);
    set.panes = next;
    return true;
  }
  placeMarker(strip, index, ignore) {
    const buttons = [...strip.querySelectorAll(".region-tab")].filter((b) => ignore === null || b.getAttribute("data-tab") !== ignore);
    const target = buttons[index];
    const prev = buttons[index - 1] ?? buttons[buttons.length - 1];
    const box = target?.getBoundingClientRect() ?? prev?.getBoundingClientRect() ?? strip.getBoundingClientRect();
    const left = target !== void 0 ? box.left : prev !== void 0 ? box.right : box.left;
    if (this.marker === null) {
      this.marker = h("div", { class: "tab-insert", "aria-hidden": "true" });
      document.body.append(this.marker);
    }
    this.marker.dataset["index"] = String(index);
    this.marker.style.left = `${Math.round(left)}px`;
    this.marker.style.top = `${Math.round(box.top)}px`;
    this.marker.style.height = `${Math.round(box.height)}px`;
  }
  insideStrip(strip, x, y) {
    const r = strip.getBoundingClientRect();
    return x >= r.left - 8 && x < r.right + 8 && y >= r.top - 6 && y < r.bottom + 12;
  }
  removePane(id) {
    for (const r of REGIONS) {
      const sets = [];
      for (const s2 of this.docks[r].sets) {
        if (!s2.panes.includes(id)) {
          sets.push(s2);
          continue;
        }
        const panes = s2.panes.filter((x) => x !== id);
        const first = panes[0];
        if (first === void 0) continue;
        const n = { id: s2.id, panes, active: panes.includes(s2.active) ? s2.active : first, mode: s2.mode };
        if (s2.size !== void 0) n.size = s2.size;
        sets.push(n);
      }
      this.docks[r] = { collapsed: this.docks[r].collapsed, sets };
    }
  }
  dropPane(id, hot) {
    const dock = this.docks[hot.region];
    if (hot.kind === "below" && hot.setId !== "") {
      const i = dock.sets.findIndex((s2) => s2.id === hot.setId);
      const neu = { id: this.freshId(), panes: [id], active: id, mode: "tabs" };
      if (i < 0) dock.sets.push(neu);
      else dock.sets.splice(i + 1, 0, neu);
    } else {
      const set = dock.sets.find((s2) => s2.id === hot.setId);
      if (set === void 0) dock.sets.push({ id: this.freshId(), panes: [id], active: id, mode: "tabs" });
      else {
        const at2 = Math.max(0, Math.min(hot.index, set.panes.length));
        set.panes.splice(at2, 0, id);
        set.active = id;
        set.mode = "tabs";
      }
      if (dock.sets.length === 1) this.modes[hot.region] = "tabs";
    }
    this.dock[id] = hot.region;
    if (hot.region !== "centre") dock.collapsed = false;
  }
  freshId() {
    this.seq += 1;
    return `s${this.seq}`;
  }
  dragMove(x, y) {
    if (this.drag === null) return;
    if (this.ghost !== null) {
      this.ghost.style.left = `${Math.round(x + 14)}px`;
      this.ghost.style.top = `${Math.round(y + 14)}px`;
    }
    const zones = this.zones();
    const hit = this.zoneAt(zones, x, y);
    if (hit === null) {
      this.hot = null;
      this.marker?.remove();
      this.marker = null;
    } else if (hit.kind === "tabs") {
      const strip = this.setEls.get(hit.setId)?.querySelector(":scope > .region-tabs");
      const index = strip instanceof HTMLElement ? this.insertionIndex(strip, x, null) : 0;
      this.hot = { region: hit.region, setId: hit.setId, kind: hit.kind, index };
      if (strip instanceof HTMLElement) this.placeMarker(strip, index, null);
      else {
        this.marker?.remove();
        this.marker = null;
      }
    } else {
      this.hot = { region: hit.region, setId: hit.setId, kind: hit.kind, index: 0 };
      this.marker?.remove();
      this.marker = null;
    }
    this.paintZones(zones, hit);
  }
  zones() {
    const out = [];
    for (const r of REGIONS) {
      const region = this.regions[r];
      const rect = region.getBoundingClientRect();
      if (rect.width < 8 || rect.height < 8) continue;
      const dock = this.docks[r];
      if (dock.collapsed || dock.sets.length === 0) {
        out.push({ region: r, setId: dock.sets[0]?.id ?? "", kind: "tabs", left: rect.left, top: rect.top, width: rect.width, height: rect.height });
        continue;
      }
      const els = [...region.querySelectorAll(":scope > .dock-set")];
      for (let i = 0; i < dock.sets.length; i++) {
        const set = dock.sets[i];
        const el5 = els[i];
        if (set === void 0 || !(el5 instanceof HTMLElement)) continue;
        const sr = el5.getBoundingClientRect();
        const tab = el5.querySelector(":scope > .region-tabs");
        const tabBottom = tab instanceof HTMLElement ? tab.getBoundingClientRect().bottom : sr.top;
        const splitY = Math.max(sr.top + sr.height / 2, tabBottom);
        const tabsH = splitY - sr.top;
        const belowH = sr.bottom - splitY;
        if (tabsH >= 8) out.push({ region: r, setId: set.id, kind: "tabs", left: sr.left, top: sr.top, width: sr.width, height: tabsH });
        if (belowH >= 8) out.push({ region: r, setId: set.id, kind: "below", left: sr.left, top: splitY, width: sr.width, height: belowH });
      }
    }
    return out;
  }
  zoneAt(zones, x, y) {
    let hit = null;
    for (const z of zones) if (x >= z.left && x < z.left + z.width && y >= z.top && y < z.top + z.height) hit = z;
    return hit;
  }
  paintZones(zones, hot) {
    if (this.dropLayer === null) return;
    this.dropLayer.replaceChildren(
      ...zones.map((z) => {
        const d = h("div", { class: z === hot ? "drop-zone drop-hot" : "drop-zone", "data-region": z.region, "data-kind": z.kind });
        d.style.left = `${z.left}px`;
        d.style.top = `${z.top}px`;
        d.style.width = `${z.width}px`;
        d.style.height = `${z.height}px`;
        return d;
      })
    );
  }
  paneList() {
    const out = [];
    for (const p of this.last) {
      const region = p.def.region;
      out.push(region === void 0 ? { id: p.def.id } : { id: p.def.id, region });
    }
    return out;
  }
  applyPreset(name2) {
    if (name2 === "mine") this.install(this.mine ?? presetBody("default", this.paneList()), "mine");
    else this.install(presetBody(name2, this.paneList()), name2);
  }
  install(body, preset) {
    this.docks = cloneDocks(body.docks);
    this.explicit = true;
    this.preset = preset;
    this.cols = {};
    if (body.cols.left !== void 0) this.cols["left"] = body.cols.left;
    if (body.cols.right !== void 0) this.cols["right"] = body.cols.right;
    this.paneH = {};
    saveNums(PANEH_KEY, this.paneH);
    this.applyCols();
    this.applySplit(body.split ?? null);
    if (this.splitValue !== null) saveSplit(this.splitValue);
    else {
      try {
        localStorage.removeItem(SPLIT_KEY);
      } catch {
      }
    }
    this.mirrorLegacy();
    this.writeLayout();
    this.arrange(this.last);
    this.syncControls();
  }
  resetLayout() {
    this.explicit = false;
    this.docks = blankDocks();
    this.dock = {};
    this.modes = {};
    this.tabs = {};
    this.cols = {};
    this.paneH = {};
    this.mine = null;
    this.preset = "default";
    for (const k of [LAYOUT_KEY, KEY2, MODES_KEY, TAB_KEY, COLS_KEY, SPLIT_KEY, PANEH_KEY]) {
      try {
        localStorage.removeItem(k);
      } catch {
      }
    }
    this.applyCols();
    this.applySplit(null);
    this.arrange(this.last);
    this.syncControls();
  }
  captureBody() {
    const docks = cloneDocks(this.docks);
    const cols = colsOf(this.cols);
    if (this.splitValue === null) return { docks, cols };
    return { docks, cols, split: this.splitValue };
  }
  rememberCustom() {
    this.explicit = true;
    this.preset = "mine";
    this.mine = this.captureBody();
    this.mirrorLegacy();
    this.writeLayout();
    this.syncControls();
  }
  mirrorLegacy() {
    const dock = {};
    const modes = {};
    const tabs = {};
    for (const r of REGIONS) {
      const first = this.docks[r].sets[0];
      if (first !== void 0) {
        modes[r] = first.mode;
        tabs[r] = first.active;
      }
      for (const s2 of this.docks[r].sets) for (const id of s2.panes) dock[id] = r;
    }
    this.dock = dock;
    this.modes = modes;
    this.tabs = tabs;
    saveDock(dock);
    savePairs(MODES_KEY, modes);
    savePairs(TAB_KEY, tabs);
    saveNums(COLS_KEY, this.cols);
  }
  writeLayout() {
    const cols = colsOf(this.cols);
    const file = this.splitValue === null ? { v: 1, docks: this.docks, cols, preset: this.preset, mine: this.mine } : { v: 1, docks: this.docks, cols, split: this.splitValue, preset: this.preset, mine: this.mine };
    try {
      localStorage.setItem(LAYOUT_KEY, serializeLayout(file));
    } catch {
    }
  }
  pruneEls() {
    const ids = /* @__PURE__ */ new Set();
    for (const r of REGIONS) for (const s2 of this.docks[r].sets) ids.add(s2.id);
    for (const [id, el5] of this.setEls) {
      if (ids.has(id)) continue;
      el5.remove();
      this.setEls.delete(id);
    }
    for (const [id, el5] of this.stripEls) {
      if (ids.has(id)) continue;
      el5.remove();
      this.stripEls.delete(id);
    }
    for (const [key, el5] of this.setSplits) {
      const [a, b] = key.split("|");
      if (a !== void 0 && b !== void 0 && ids.has(a) && ids.has(b)) continue;
      el5.remove();
      this.setSplits.delete(key);
    }
  }
};

// src/shell/shell.ts
var Shell = class {
  constructor(root2, registry, stores, layoutOf = new DesktopLayout()) {
    this.registry = registry;
    this.stores = stores;
    this.layoutOf = layoutOf;
    const tl = takeLine(stores);
    const nl = noticeList(stores.notices);
    const theme2 = h("select", { class: "theme", "aria-label": "theme" });
    for (const t2 of THEMES) theme2.append(h("option", { value: t2 }, t2));
    const t0 = initialTheme();
    theme2.value = t0;
    applyTheme(t0);
    theme2.onchange = () => {
      const v = THEMES.find((x) => x === theme2.value);
      if (v !== void 0) applyTheme(v, true);
    };
    const op = stores.open === void 0 ? null : openControl(stores.open);
    const rc = stores.run === void 0 ? null : runControl(stores.run);
    if (rc !== null) tl.el.append(rc.el);
    if (op !== null) tl.el.append(op.el);
    tl.el.append(theme2);
    if (this.layoutOf.controls !== void 0) tl.el.append(this.layoutOf.controls);
    this.offline = h(
      "p",
      { class: "engine-off", role: "status" },
      h("b", {}, "no engine connected"),
      h("span", { class: "muted" }, ` ${engineHostHint(location.protocol)}`)
    );
    if (this.layoutOf.adoptNotices !== void 0) {
      this.layoutOf.adoptNotices(nl.el);
      fill(root2, tl.el, this.offline, this.layoutOf.el);
    } else fill(root2, tl.el, this.offline, this.layoutOf.el, nl.el);
    if (op !== null) this.offs.push(op.dispose);
    if (rc !== null) this.offs.push(rc.dispose);
    this.offs.push(tl.dispose, nl.dispose, registry.listen(() => this.layout()), stores.conn.listen(() => this.layout()));
    this.layout();
  }
  mounted = /* @__PURE__ */ new Map();
  offs = [];
  offline;
  /** Mounts the panes the registry shows for the engine's parts; unmounts the rest. */
  layout() {
    const welcome = this.stores.conn.get().welcome ?? null;
    this.offline.hidden = welcome !== null;
    const parts = welcome?.parts ?? null;
    const want = this.registry.shown(parts).filter((d) => this.layoutOf.places?.(d) ?? true);
    const ids = new Set(want.map((d) => d.id));
    for (const [id, m] of this.mounted) {
      if (ids.has(id)) continue;
      m.unmount();
      m.box.remove();
      this.mounted.delete(id);
    }
    for (const d of want) if (!this.mounted.has(d.id)) this.mount(d);
    this.layoutOf.arrange(want.flatMap((d) => this.mounted.get(d.id) ?? []));
  }
  mount(d) {
    const body = h("div", { class: "pane-body" });
    const header = h("header", { class: "pane-head" }, h("h2", {}, d.title));
    const box = h("section", { class: "pane", "data-pane": d.id }, header, body);
    let unmount;
    try {
      unmount = d.mount(body);
    } catch (e) {
      fill(body, h("p", { class: "pane-error" }, `this pane failed to start: ${e instanceof Error ? e.message : String(e)}`));
      unmount = () => void 0;
    }
    this.mounted.set(d.id, { def: d, box, header, unmount });
  }
  dispose() {
    for (const f of this.offs) f();
    for (const m of this.mounted.values()) m.unmount();
    this.mounted.clear();
  }
};

// src/store/inspector.ts
var InspectorStore = class extends Observable {
  constructor() {
    super(null);
  }
  show(title, rows) {
    this.set({ title, rows: [...rows] });
  }
  clear() {
    this.set(null);
  }
};

// src/panes/inspector/inspector.ts
function inspectorPane(store) {
  return {
    id: "inspector",
    title: "Inspector",
    region: "right",
    order: 100,
    mount: (el5) => {
      const paint = (v) => {
        if (v === null) {
          fill(el5, h("p", { class: "muted" }, "hover a view to inspect"));
          return;
        }
        fill(el5, h("h3", { class: "insp-title" }, v.title), h("pre", { class: "insp-rows" }, v.rows.join("\n")));
      };
      paint(store.get());
      return store.listen(paint);
    }
  };
}

// src/panes/patch/layout.ts
var BOX_W = 150;
var BOX_H = 40;
var GAP_X = 70;
var GAP_Y = 22;
var moduleOf = (end) => end.slice(0, end.lastIndexOf("."));
function layoutGraph(modulesIn, cablesIn) {
  let modules = modulesIn;
  let cables = cablesIn;
  const duplicates = [];
  const seenMods = /* @__PURE__ */ new Set();
  const uniq = [];
  for (const m of modules) {
    if (seenMods.has(m.name)) duplicates.push(`module ${m.name}`);
    else seenMods.add(m.name), uniq.push(m);
  }
  const seenCables = /* @__PURE__ */ new Set();
  const cabs = [];
  for (const c of cables) {
    const k = `${c[0]}>${c[1]}`;
    if (seenCables.has(k)) duplicates.push(`cable ${c[0]} \u2192 ${c[1]}`);
    else seenCables.add(k), cabs.push(c);
  }
  modules = uniq;
  cables = cabs;
  const names = modules.map((m) => m.name);
  const known = new Set(names);
  const out = new Map(names.map((n) => [n, []]));
  const unknownEnds = [];
  for (const [f, t2] of cables) {
    const a = moduleOf(f);
    const b = moduleOf(t2);
    if (!known.has(a)) unknownEnds.push(f);
    if (!known.has(b)) unknownEnds.push(t2);
    if (known.has(a) && known.has(b) && a !== b) out.get(a)?.push(b);
  }
  const order = [];
  const state = /* @__PURE__ */ new Map();
  const backPairs = /* @__PURE__ */ new Set();
  for (const root2 of names) {
    if ((state.get(root2) ?? 0) !== 0) continue;
    const stack = [{ n: root2, i: 0 }];
    state.set(root2, 1);
    while (stack.length > 0) {
      const top3 = stack[stack.length - 1];
      if (top3 === void 0) break;
      const next = (out.get(top3.n) ?? [])[top3.i];
      if (next === void 0) {
        state.set(top3.n, 2);
        order.push(top3.n);
        stack.pop();
        continue;
      }
      top3.i += 1;
      const s2 = state.get(next) ?? 0;
      if (s2 === 1) backPairs.add(`${top3.n}>${next}`);
      else if (s2 === 0) {
        state.set(next, 1);
        stack.push({ n: next, i: 0 });
      }
    }
  }
  order.reverse();
  const layer = new Map(names.map((n) => [n, 0]));
  for (const n of order) {
    for (const m of out.get(n) ?? []) {
      if (backPairs.has(`${n}>${m}`)) continue;
      layer.set(m, Math.max(layer.get(m) ?? 0, (layer.get(n) ?? 0) + 1));
    }
  }
  const byLayer = /* @__PURE__ */ new Map();
  for (const m of modules) {
    const l = layer.get(m.name) ?? 0;
    const list = byLayer.get(l);
    if (list === void 0) byLayer.set(l, [m]);
    else list.push(m);
  }
  const total = /* @__PURE__ */ new Map();
  for (const [f, t2] of cables) total.set(`${moduleOf(f)}>${moduleOf(t2)}`, (total.get(`${moduleOf(f)}>${moduleOf(t2)}`) ?? 0) + 1);
  const anyBack = cables.some(([f, t2]) => (layer.get(moduleOf(t2)) ?? 0) <= (layer.get(moduleOf(f)) ?? 0));
  const top2 = anyBack ? 70 : 10;
  const nodes = [];
  let maxRows = 0;
  for (const [l, ms] of [...byLayer.entries()].sort((a, b) => a[0] - b[0])) {
    ms.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    maxRows = Math.max(maxRows, ms.length);
    ms.forEach(
      (m, row) => nodes.push({ name: m.name, kind: m.kind, group: m.group ?? null, layer: l, row, x: 10 + l * (BOX_W + GAP_X), y: top2 + row * (BOX_H + GAP_Y) })
    );
  }
  const lanes = /* @__PURE__ */ new Map();
  const edges = cables.map(([f, t2]) => {
    const a = moduleOf(f);
    const b = moduleOf(t2);
    const k = `${a}>${b}`;
    const lane = lanes.get(k) ?? 0;
    lanes.set(k, lane + 1);
    return { from: f, to: t2, fromModule: a, toModule: b, lane, lanes: total.get(k) ?? 1, back: (layer.get(b) ?? 0) <= (layer.get(a) ?? 0) };
  });
  const layers = byLayer.size;
  return {
    nodes,
    edges,
    width: 20 + Math.max(1, layers) * (BOX_W + GAP_X) - GAP_X,
    height: top2 + 10 + Math.max(1, maxRows) * (BOX_H + GAP_Y) - GAP_Y,
    unknownEnds,
    duplicates,
    top: top2
  };
}

// src/panes/patch/patch.ts
var SVG = "http://www.w3.org/2000/svg";
function s(tag, attrs, text) {
  const el5 = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) el5.setAttribute(k, String(v));
  if (text !== void 0) el5.textContent = text;
  return el5;
}
function renderPatch(l) {
  const svg = s("svg", { class: "patch-svg", role: "img", "aria-label": `patch: ${l.nodes.length} modules, ${l.edges.length} cables`, width: l.width, height: l.height, viewBox: `0 0 ${l.width} ${l.height}` });
  svg.append(s("title", {}, `patch: ${l.nodes.length} modules, ${l.edges.length} cables`));
  const at2 = new Map(l.nodes.map((n) => [n.name, n]));
  const cables = s("g", { class: "cables" });
  for (const e of l.edges) {
    const a = at2.get(e.fromModule);
    const b = at2.get(e.toModule);
    if (a === void 0 || b === void 0) continue;
    const step = Math.min(6, (BOX_H - 10) / Math.max(1, e.lanes));
    const off = (e.lane - (e.lanes - 1) / 2) * step;
    const x1 = a.x + BOX_W;
    const y1 = a.y + BOX_H / 2 + off;
    const x2 = b.x;
    const y2 = b.y + BOX_H / 2 + off;
    const self = e.fromModule === e.toModule;
    const d = self ? `M ${x1} ${y1} C ${x1 + 30} ${a.y - 30}, ${a.x - 30} ${a.y - 30}, ${a.x} ${y1}` : e.back ? `M ${x1} ${y1} C ${x1 + 40} ${y1 - 60}, ${x2 - 40} ${y2 - 60}, ${x2} ${y2}` : `M ${x1} ${y1} C ${(x1 + x2) / 2} ${y1}, ${(x1 + x2) / 2} ${y2}, ${x2} ${y2}`;
    const p = s("path", { class: `cable${e.back ? " back" : ""}`, d, "data-cable": `${e.from}>${e.to}` });
    p.append(s("title", {}, `${e.from} \u2192 ${e.to}`));
    cables.append(p);
  }
  const boxes = s("g", { class: "modules" });
  for (const n of l.nodes) {
    const g = s("g", { class: "module", "data-module": n.name, transform: `translate(${n.x} ${n.y})` });
    g.append(s("rect", { width: BOX_W, height: BOX_H, rx: 5, class: n.group === null ? "" : "grouped" }));
    g.append(s("text", { x: 8, y: 16, class: "mname" }, n.name));
    g.append(s("text", { x: 8, y: 31, class: "mkind" }, n.group === null ? n.kind : `${n.kind} \xB7 ${n.group}`));
    boxes.append(g);
  }
  svg.append(cables, boxes);
  return svg;
}
function patchPane(graph) {
  return {
    id: "patch",
    title: "Patch",
    region: "left",
    order: 10,
    mount: (el5) => {
      const paint = (g) => {
        if (g === null) {
          fill(el5, h("p", { class: "muted" }, "no patch loaded"));
          return;
        }
        const l = layoutGraph(g.modules, g.cables);
        fill(
          el5,
          h("div", { class: "patch-scroll" }, renderPatch(l)),
          l.unknownEnds.length > 0 ? h("p", { class: "pane-error" }, `cables to modules not in the graph: ${l.unknownEnds.join(", ")}`) : null,
          l.duplicates.length > 0 ? h("p", { class: "pane-error" }, `listed twice, drawn once: ${l.duplicates.join(", ")}`) : null
        );
      };
      paint(graph.get());
      return graph.listen(paint);
    }
  };
}

// src/elements/canvas/canvas.ts
function setBacking(canvas, cw, ch, w, h2, dpr) {
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h2) canvas.height = h2;
  const ctx = canvas.getContext("2d");
  if (ctx === null) throw new Error("no 2d context");
  ctx.setTransform(w / cw, 0, 0, h2 / ch, 0, 0);
  return { ctx, cssWidth: cw, cssHeight: ch, dpr };
}
var RESIZE_WATCH_FRAMES = 60;
function autoFit(canvas, draw, opts = {}) {
  canvas.style.display = "block";
  canvas.style.width = "100%";
  canvas.style.height = opts.height === void 0 ? "100%" : `${Math.max(1, opts.height)}px`;
  let last = null;
  const dprAtFitRef = { v: window.devicePixelRatio || 1 };
  const refit = (cw, ch, w, h2) => {
    if (cw <= 0 || ch <= 0) return;
    last = { cw, ch, w, h: h2 };
    dprAtFitRef.v = window.devicePixelRatio || 1;
    draw(setBacking(canvas, cw, ch, Math.max(1, w), Math.max(1, h2), window.devicePixelRatio || 1));
  };
  const ro = new ResizeObserver((entries) => {
    for (const e of entries) {
      const css = e.contentBoxSize[0];
      if (css === void 0) continue;
      const dev = e.devicePixelContentBoxSize?.[0];
      const dpr = window.devicePixelRatio || 1;
      const w = Math.round(css.inlineSize * dpr);
      const h2 = Math.round(css.blockSize * dpr);
      const fresh = dev !== void 0 && Math.abs(dev.inlineSize - w) <= 1 && Math.abs(dev.blockSize - h2) <= 1;
      refit(css.inlineSize, css.blockSize, fresh ? dev.inlineSize : w, fresh ? dev.blockSize : h2);
    }
  });
  try {
    ro.observe(canvas, { box: "device-pixel-content-box" });
  } catch {
    ro.observe(canvas);
  }
  let mq = null;
  const onDpr = () => {
    const l = last;
    if (l !== null) {
      const dpr = window.devicePixelRatio || 1;
      refit(l.cw, l.ch, Math.round(l.cw * dpr), Math.round(l.ch * dpr));
    }
    watchDpr();
  };
  const watchDpr = () => {
    mq?.removeEventListener("change", onDpr);
    mq = matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    mq.addEventListener("change", onDpr);
  };
  watchDpr();
  let watchFrames = 0;
  let raf = null;
  let seen = window.devicePixelRatio || 1;
  const look = () => {
    raf = null;
    const d = window.devicePixelRatio || 1;
    if (d !== seen) {
      seen = d;
      if (d !== dprAtFitRef.v) onDpr();
    }
    if (--watchFrames > 0) raf = requestAnimationFrame(look);
  };
  const onResize = () => {
    watchFrames = RESIZE_WATCH_FRAMES;
    raf ??= requestAnimationFrame(look);
  };
  window.addEventListener("resize", onResize);
  return () => {
    ro.disconnect();
    mq?.removeEventListener("change", onDpr);
    window.removeEventListener("resize", onResize);
    if (raf !== null) cancelAnimationFrame(raf);
  };
}
function canvasTokens(el5 = document.documentElement) {
  const cs = getComputedStyle(el5);
  const get = (n) => cs.getPropertyValue(`--cv-${n}`).trim() || "#808080";
  return {
    bg: get("bg"),
    grid: get("grid"),
    axis: get("axis"),
    text: get("text"),
    muted: get("muted"),
    cursor: get("cursor"),
    select: get("select"),
    unsettled: get("unsettled"),
    warn: get("warn"),
    bad: get("bad"),
    other: get("other")
  };
}
function rgbaWord(hex) {
  const v = Number.parseInt(hex.slice(1, 7), 16);
  if (hex.length !== 7 || hex[0] !== "#" || !Number.isFinite(v)) throw new Error(`not a display colour: ${hex}`);
  return (255 << 24 | (v & 255) << 16 | v & 65280 | v >> 16 & 255) >>> 0;
}

// src/panes/juggle/paintModel.ts
var PAINT_US = 16667;
var BADGES = {
  late: { shape: "\u25F7", word: "late" },
  stale: { shape: "\u2248", word: "stale" },
  uncovered: { shape: "\u2205", word: "uncovered" },
  missing: { shape: "?", word: "missing" },
  "other owner": { shape: "\u25CB", word: "other owner" },
  commit_stop: { shape: "\u23F9", word: "commit stop" },
  differ: { shape: "\u2715", word: "differ" }
};
function nearest(samples, playhead) {
  let best = null;
  for (const s2 of samples) {
    if (best === null) best = s2;
    else {
      const d = Math.abs(s2.h_g - playhead);
      const db = Math.abs(best.h_g - playhead);
      if (d < db || d === db && s2.h_g < best.h_g) best = s2;
    }
  }
  return best;
}
function fillOf(l, known) {
  if (!known) return { kind: "hatched", why: "not yet known" };
  if (l === null) return { kind: "hatched", why: "not available" };
  if (l.colour === null) return { kind: "hatched", why: "no record" };
  return { kind: "colour", hex: l.colour, partial: l.partial };
}
function drawBall(b, mode) {
  const which = mode;
  const left = which === "observed" ? fillOf(b.observed, b.known) : fillOf(b.predicted, true);
  const right = which === "split" ? fillOf(b.observed, b.known) : null;
  const barsOf = (l, f) => f?.kind === "colour" ? l?.bars ?? null : null;
  return {
    node: b.node,
    ball: b.ball,
    at: b.p === null ? null : [b.p[0], b.p[2]],
    fill: left,
    right,
    bars: barsOf(which === "observed" ? b.observed : b.predicted, left),
    barsRight: barsOf(b.observed, right),
    lightProv: which,
    poseProv: b.pose,
    set: b.set,
    dashed: b.pose === "phantom",
    badge: b.verdict === null ? null : BADGES[b.verdict] ?? null,
    ring: b.ring,
    q: b.q ?? null
  };
}
function resolveLight(s2, mode) {
  if (mode !== "auto") return mode;
  return s2?.balls.some((b) => b.observed !== null) === true ? "observed" : "predicted";
}
function paintModel(samples, playhead, opt = "auto") {
  const o = typeof opt === "string" ? { mode: opt } : opt;
  const mode = o.mode ?? "auto";
  const s2 = nearest(samples, playhead);
  if (s2 === null) return { h_g: null, drawables: [], banner: null, header: "waiting", mode: mode === "auto" ? "predicted" : mode, beat: null, waiting: true };
  const resolved = resolveLight(s2, mode);
  const drawables = s2.balls.map((b) => drawBall(b, resolved));
  const phantom = drawables.some((d) => d.poseProv === "phantom");
  const provs = new Set(drawables.map((d) => d.lightProv));
  const res = s2.balls.find((b) => b.observed_res !== void 0)?.observed_res;
  const light = (provs.size === 0 ? "\u2014" : [...provs].map((p) => p.toUpperCase()).join("+")) + (resolved !== "predicted" && res !== void 0 ? ` (${res})` : "");
  const shown = s2.pattern?.shown ?? null;
  const pat = s2.pattern === null ? "" : ` \xB7 ${shown ?? "?"}${s2.pattern.raw !== null && s2.pattern.raw !== shown ? ` (raw ${s2.pattern.raw})` : ""}`;
  const beatTxt = s2.juggle_beat === null ? " \xB7 no @juggle tempo map" : ` \xB7 beat ${s2.juggle_beat}`;
  const poses = [...new Set(drawables.map((d) => d.poseProv))].join("+");
  const sets = [...new Set(drawables.map((d) => d.set))].join("+");
  const waiting = Math.abs(s2.h_g - playhead) > PAINT_US;
  const tail = ` \xB7 pose ${poses || "\u2014"} \xB7 set ${sets || "\u2014"} \xB7 ${(o.knowledge ?? "as known").toUpperCase()}${waiting ? " \xB7 waiting" : o.live !== void 0 ? ` \xB7 ${o.live}` : ""}`;
  let beat = null;
  if (s2.beat !== null && s2.beat.next_h > s2.beat.prev_h) {
    const phase = Math.min(1, Math.max(0, (playhead - s2.beat.prev_h) / (s2.beat.next_h - s2.beat.prev_h)));
    beat = { phase, cyclePos: s2.beat.cycle_pos ?? null, cycle: s2.beat.cycle ?? null };
  }
  const maps = new Set(s2.balls.filter((b) => b.pose === "phantom").map((b) => b.tempo_map));
  const mapTxt = maps.has(1) ? maps.has(0) ? "@juggle / @music" : "@music" : "@juggle";
  const banner = phantom ? `PHANTOM: ideal ${shown ?? "pattern"} on the ${mapTxt} tempo map, not measured \xB7 which ball is where is not known \xB7 arcs are the ideal pattern's \xB7 no drops \xB7 light: ${resolved}` : null;
  return { h_g: s2.h_g, drawables, banner, header: `${light}${pat}${beatTxt}${tail}`, mode: resolved, beat, waiting };
}

// src/panes/juggle/juggle2d.ts
var BALL_D_M = 0.065;
var X_HALF = 0.48;
var Z_MIN = -0.3;
function newScene() {
  return { zTop: 1 };
}
function fitScene(scene, frame) {
  for (const d of frame.drawables) if (d.at !== null) scene.zTop = Math.max(scene.zTop, d.at[1] * 1.1);
}
function placement(f, scene) {
  const sx = f.cssWidth / (2 * X_HALF);
  const sz = f.cssHeight / (scene.zTop - Z_MIN);
  const s2 = Math.min(sx, sz);
  const ox = f.cssWidth / 2;
  const oz = f.cssHeight - (f.cssHeight - (scene.zTop - Z_MIN) * s2) / 2;
  return { px: (x) => ox + x * s2, pz: (z) => oz - (z - Z_MIN) * s2, r: Math.max(3, BALL_D_M / 2 * s2) };
}
var hatchCache = null;
function hatch(ctx, t2, light) {
  const key = `${t2.muted}|${t2.axis}|${light ? 1 : 0}`;
  if (hatchCache === null || hatchCache.key !== key) {
    const c = document.createElement("canvas");
    c.width = 8;
    c.height = 8;
    const g = c.getContext("2d");
    if (g !== null) {
      g.fillStyle = "#000000";
      g.fillRect(0, 0, 8, 8);
      g.strokeStyle = light ? t2.text : t2.axis;
      g.lineWidth = 2;
      g.beginPath();
      g.moveTo(0, 8);
      g.lineTo(8, 0);
      g.stroke();
    }
    hatchCache = { key, pat: ctx.createPattern(c, "repeat") };
  }
  ctx.imageSmoothingEnabled = false;
  return hatchCache.pat ?? t2.muted;
}
function fillStyle(ctx, t2, f) {
  if (f.kind === "colour") return f.hex;
  return hatch(ctx, t2, f.why === "not yet known");
}
function disc(ctx, t2, d, x, z, r) {
  if (d.right === null) {
    ctx.beginPath();
    ctx.arc(x, z, r, 0, 2 * Math.PI);
    ctx.fillStyle = fillStyle(ctx, t2, d.fill);
    ctx.fill();
  } else {
    ctx.beginPath();
    ctx.arc(x, z, r, Math.PI / 2, 3 * Math.PI / 2);
    ctx.closePath();
    ctx.fillStyle = fillStyle(ctx, t2, d.fill);
    ctx.fill();
    ctx.beginPath();
    ctx.arc(x, z, r, -Math.PI / 2, Math.PI / 2);
    ctx.closePath();
    ctx.fillStyle = fillStyle(ctx, t2, d.right);
    ctx.fill();
    ctx.fillStyle = "#000000";
    ctx.fillRect(x - 0.75, z - r, 1.5, 2 * r);
  }
  ctx.beginPath();
  ctx.arc(x, z, r + 0.5, 0, 2 * Math.PI);
  ctx.setLineDash(d.dashed ? [4, 3] : []);
  ctx.strokeStyle = d.fill.kind === "colour" && d.fill.hex.toLowerCase() !== "#000000" ? "#ffffff40" : t2.muted;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.setLineDash([]);
}
function barHeights(b, px) {
  const [r = "0", g = "0", bl = "0"] = b.split(" ");
  return [Number(r) * px, Number(g) * px, Number(bl) * px];
}
var BAR_W = 5;
var BAR_GAP = 1;
function bars(ctx, t2, b, x0, z, r) {
  const H = 2 * r;
  const hs = barHeights(b, H);
  const prevAlign = ctx.textAlign;
  const prevFont = ctx.font;
  ctx.textAlign = "center";
  ctx.font = "8px ui-monospace, monospace";
  ["R", "G", "B"].forEach((letter, i) => {
    const x = x0 + i * (BAR_W + BAR_GAP);
    const h2 = hs[i] ?? 0;
    ctx.fillStyle = t2.text;
    ctx.fillRect(x, z + r - h2, BAR_W, h2);
    ctx.strokeStyle = t2.axis;
    ctx.lineWidth = 1;
    ctx.strokeRect(x + 0.5, z - r + 0.5, BAR_W - 1, H - 1);
    ctx.fillStyle = t2.muted;
    ctx.fillText(letter, x + BAR_W / 2, z + r + 8);
  });
  ctx.textAlign = prevAlign;
  ctx.font = prevFont;
}
var barsX = (x, r, side) => side === "right" ? x + r + 9 : x - r - 9 - (3 * BAR_W + 2 * BAR_GAP);
function drawJuggle(f, t2, scene, frame, trails = [], opts = {}) {
  const ctx = f.ctx;
  ctx.fillStyle = t2.bg;
  ctx.fillRect(0, 0, f.cssWidth, f.cssHeight);
  const p = placement(f, scene);
  ctx.strokeStyle = t2.axis;
  ctx.beginPath();
  ctx.moveTo(0, p.pz(0));
  ctx.lineTo(f.cssWidth, p.pz(0));
  ctx.stroke();
  trails.forEach((tr) => {
    const age = frame.h_g === null || tr.h_g === null ? 0.5 : (frame.h_g - tr.h_g) / 5e5;
    ctx.globalAlpha = Math.max(0, 0.35 * (1 - age));
    for (const d of tr.drawables) {
      if (d.at === null || d.fill.kind !== "colour") continue;
      ctx.beginPath();
      ctx.arc(p.px(d.at[0]), p.pz(d.at[1]), p.r * 0.35, 0, 2 * Math.PI);
      ctx.fillStyle = d.fill.hex;
      ctx.fill();
    }
  });
  ctx.globalAlpha = 1;
  ctx.font = "11px system-ui, sans-serif";
  ctx.textAlign = "center";
  for (const d of frame.drawables) {
    if (d.at === null) continue;
    const x = p.px(d.at[0]);
    const z = p.pz(d.at[1]);
    disc(ctx, t2, d, x, z, p.r);
    if (opts.bars === true) {
      if (d.right === null) {
        if (d.bars !== null) bars(ctx, t2, d.bars, barsX(x, p.r, "right"), z, p.r);
      } else {
        if (d.bars !== null) bars(ctx, t2, d.bars, barsX(x, p.r, "left"), z, p.r);
        if (d.barsRight !== null) bars(ctx, t2, d.barsRight, barsX(x, p.r, "right"), z, p.r);
      }
    }
    if (d.q !== null) {
      ctx.beginPath();
      ctx.moveTo(x, z);
      ctx.lineTo(x + Math.cos(d.q) * p.r * 0.8, z - Math.sin(d.q) * p.r * 0.8);
      ctx.strokeStyle = t2.muted;
      ctx.stroke();
    }
    if (d.ring !== null) {
      ctx.beginPath();
      ctx.arc(x, z, p.r + 6, 0, 2 * Math.PI);
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = t2.cursor;
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = t2.muted;
      ctx.fillText(d.ring, x + p.r + 14, z - p.r - 4);
    }
    ctx.fillStyle = t2.text;
    ctx.fillText(`n${d.node}`, x, z - p.r - 5);
    if (d.badge !== null) {
      ctx.fillStyle = t2.text;
      ctx.fillText(`${d.badge.shape} ${d.badge.word}`, x, z + p.r + 13);
    }
  }
  if (frame.beat !== null) {
    const w = 80;
    ctx.strokeStyle = t2.axis;
    ctx.strokeRect(8, 8, w, 6);
    ctx.fillStyle = t2.text;
    ctx.fillRect(8, 8, w * frame.beat.phase, 6);
    if (frame.beat.cycle !== null && frame.beat.cyclePos !== null) {
      for (let i = 0; i < frame.beat.cycle; i++) {
        ctx.beginPath();
        ctx.arc(w + 20 + i * 10, 11, 3, 0, 2 * Math.PI);
        if (i === frame.beat.cyclePos) {
          ctx.fillStyle = t2.text;
          ctx.fill();
        } else {
          ctx.strokeStyle = t2.muted;
          ctx.stroke();
        }
      }
    }
  }
  return p;
}

// src/panes/juggle/cursor.ts
async function stepCursor(bind, st, node, dir, scrub, alive = () => true, set) {
  if (!bind.paused()) return "refused";
  const from = bind.getCursor() ?? bind.viewPlayhead(performance.now());
  if (from === null) return "refused";
  const ep = bind.epoch();
  const r = await st.step(node, from, dir, set);
  if (r.kind === "outside") return { outside: r.text };
  if (r.kind !== "at") return "none";
  if (!alive() || !bind.paused() || bind.epoch() !== ep) return "refused";
  const tp = bind.transportAt(performance.now());
  if (tp !== null && r.h > tp) {
    if (bind.mode() !== "replay") return "refused";
    scrub?.(r.h);
    return "scrub";
  }
  return bind.setCursor(r.h) ? "cursor" : "refused";
}

// src/panes/juggle/pane.ts
var NOTE_MS = 3e3;
function jugglePane(store, opts = {}) {
  return {
    id: "juggle",
    title: "Juggle view",
    region: "centre",
    order: 20,
    mount: (el5) => {
      const head = document.createElement("div");
      head.className = "juggle-head";
      const banner = document.createElement("div");
      banner.className = "juggle-banner";
      const wrap = document.createElement("div");
      wrap.className = "juggle-canvas";
      const canvas = document.createElement("canvas");
      wrap.append(canvas);
      const tools = document.createElement("div");
      tools.className = "juggle-tools";
      const barsBtn = document.createElement("button");
      barsBtn.className = "juggle-bars";
      barsBtn.textContent = "R-G-B bars";
      barsBtn.title = "three bars (R, G, B) beside each ball, from the view feed (P6 \xA713)";
      let barsOn = opts.bars === true;
      barsBtn.setAttribute("aria-pressed", String(barsOn));
      barsBtn.addEventListener("click", () => {
        barsOn = !barsOn;
        barsBtn.setAttribute("aria-pressed", String(barsOn));
      });
      const note = document.createElement("span");
      note.className = "juggle-note";
      let noteUntil = 0;
      tools.append(barsBtn, note);
      el5.append(head, tools, banner, wrap);
      let scene = newScene();
      let lastHead = "";
      const bind = opts.binding;
      const offStore = store.listen((v) => {
        if (v.samples.length === 0) scene = newScene();
        bind?.see(v.samples, performance.now());
      });
      let fitted = null;
      let raf = 0;
      let live = true;
      const frameAt = (now) => {
        const all = store.get().samples;
        const mode = opts.mode?.() ?? "auto";
        const knowledge = bind?.knowledge() ?? opts.knowledge?.() ?? "as known";
        let samples = all;
        let ph;
        let live2;
        if (bind !== void 0) {
          samples = bind.paintable(all, resolveLight(all.at(-1), mode));
          ph = bind.playhead(now, all.at(-1)?.h_g ?? null) ?? all.at(-1)?.h_g ?? 0;
          live2 = bind.header();
        } else {
          ph = opts.playhead?.() ?? all.at(-1)?.h_g ?? 0;
          live2 = opts.live?.();
        }
        const frame = paintModel(samples, ph, { mode, knowledge, ...live2 === void 0 ? {} : { live: live2 } });
        const trails = samples.filter((s2) => frame.h_g !== null && s2.h_g < frame.h_g).map((s2) => paintModel([s2], s2.h_g, frame.mode));
        return { frame, trails };
      };
      let lastFrame = null;
      wrap.tabIndex = 0;
      wrap.title = "while paused: \u2190 / \u2192 step to the previous / next light entry; k: as known / hindsight";
      wrap.addEventListener("keydown", (e) => {
        if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
        if (e.key === "k" && !e.repeat && opts.toggleKnowledge !== void 0) {
          e.preventDefault();
          const why = opts.toggleKnowledge();
          note.textContent = why ?? "";
          noteUntil = why === void 0 ? 0 : performance.now() + NOTE_MS;
          return;
        }
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        const st = opts.step;
        if (bind === void 0 || st === void 0 || !bind.paused()) return;
        e.preventDefault();
        const drawables = lastFrame?.drawables ?? [];
        if (drawables.length === 0) return;
        const node = Math.min(...drawables.map((d) => d.node));
        const set = drawables.find((d) => d.node === node)?.set;
        void stepCursor(bind, st, node, e.key === "ArrowRight" ? "next" : "prev", opts.scrub, () => live, set).then((got) => {
          if (typeof got !== "object") return;
          note.textContent = got.outside;
          noteUntil = performance.now() + NOTE_MS;
        });
      });
      const paint = (now = performance.now()) => {
        if (fitted === null) return;
        const { frame, trails } = frameAt(now);
        lastFrame = frame;
        fitScene(scene, frame);
        drawJuggle(fitted, canvasTokens(), scene, frame, trails, { bars: barsOn });
        if (frame.header !== lastHead) head.textContent = lastHead = frame.header;
        if (noteUntil !== 0 && now >= noteUntil) {
          noteUntil = 0;
          note.textContent = "";
        }
        const out = store.get().outside;
        if (noteUntil === 0 && note.textContent !== (out ?? "")) note.textContent = out ?? "";
        const b = frame.banner ?? "";
        if (banner.textContent !== b) banner.textContent = b;
        el5.classList.toggle("phantom", frame.banner !== null);
      };
      const stopFit = autoFit(canvas, (f) => {
        fitted = f;
        paint();
      }, { height: 360 });
      const loop = (now) => {
        if (!live) return;
        if (bind !== void 0) {
          const q = bind.ask(now);
          if (q !== null) store.ask(q);
        } else {
          const bound = opts.playhead?.() ?? null;
          store.ask(bound === null ? {} : { times: [bound] });
        }
        paint(now);
        raf = requestAnimationFrame(loop);
      };
      raf = requestAnimationFrame(loop);
      return () => {
        live = false;
        cancelAnimationFrame(raf);
        stopFit();
        offStore();
      };
    }
  };
}

// src/proto/types/lang.ts
var TOKEN_CLASSES = [
  "name",
  "number",
  "quantity",
  "colour",
  "slot",
  "clock",
  "string",
  "mini_atom",
  "mini_op",
  "op",
  "comment"
];
var isTokenClass = oneOf(...TOKEN_CLASSES);
var isSpan2 = (x) => Array.isArray(x) && x.length === 2 && isInt(x[0]) && isInt(x[1]) && x[0] >= 0 && x[1] >= x[0];
var isToken = (x) => Array.isArray(x) && x.length === 3 && isInt(x[0]) && isInt(x[1]) && x[0] >= 0 && x[1] >= x[0] && isStr(x[2]);
var isDiag = obj(
  { code: isStr, sev: oneOf("error", "warning", "info"), span: isSpan2, msg: isStr },
  { related: arrayOf(isSpan2), hint: isStr }
);
var isLangBody = obj({
  doc: isStr,
  version: (x) => isInt(x) && x >= 0,
  diags: arrayOf(isDiag),
  tokens: arrayOf(isToken),
  anchors: arrayOf(isObj),
  programs: arrayOf(isObj)
});
var isNumOrStr = (x) => typeof x === "string" || typeof x === "number" && Number.isFinite(x);
var isNum2 = (x) => typeof x === "number" && Number.isFinite(x);
var isAnchor = obj(
  {
    id: isStr,
    span: isSpan2,
    kind: oneOf("colour", "level", "number", "fraction", "duration", "tempo", "pattern_name"),
    value: isNumOrStr,
    binding: obj({ kind: oneOf("literal", "slot", "tempo") }, { k: isInt, name: isStr })
  },
  { range: obj({ lo: isNum2, hi: isNum2, inc: isNum2 }), unit: isStr, ctx: isStr, form: isStr, cls: isStr }
);
var isProgramCore = obj(
  { name: isStr, admission: isStr, id: (x) => x === null || isStr(x) },
  { diag: (x) => x === null || isStr(x), map: (x) => x === null || x === 0 || x === 1 }
);
function programInfoOf(x) {
  const span = isObj(x) ? x["span"] : void 0;
  if (!isProgramCore(x)) return null;
  const base2 = { name: x.name, admission: x.admission, id: x.id, ...x.diag === void 0 ? {} : { diag: x.diag }, ...x.map === void 0 ? {} : { map: x.map } };
  return isSpan2(span) ? { ...base2, span } : base2;
}
var optIntOrNull = (x) => x === null || isInt(x);
var isCState = obj(
  {
    doc: isStr,
    version: isInt,
    name: isStr,
    state: oneOf("planned", "sent", "stored", "playing", "adopted", "refused", "superseded")
  },
  {
    id: (x) => x === null || isStr(x),
    t_s: optIntOrNull,
    h_w: optIntOrNull,
    pos: optIntOrNull,
    code: (x) => x === null || isStr(x) || isInt(x),
    node: optIntOrNull,
    why: (x) => x === null || isStr(x),
    commit_seq: isInt
  }
);

// node_modules/@codemirror/state/dist/index.js
var Text = class _Text {
  /**
  Get the line description around the given position.
  */
  lineAt(pos) {
    if (pos < 0 || pos > this.length)
      throw new RangeError(`Invalid position ${pos} in document of length ${this.length}`);
    return this.lineInner(pos, false, 1, 0);
  }
  /**
  Get the description for the given (1-based) line number.
  */
  line(n) {
    if (n < 1 || n > this.lines)
      throw new RangeError(`Invalid line number ${n} in ${this.lines}-line document`);
    return this.lineInner(n, true, 1, 0);
  }
  /**
  Replace a range of the text with the given content.
  */
  replace(from, to, text) {
    [from, to] = clip(this, from, to);
    let parts = [];
    this.decompose(
      0,
      from,
      parts,
      2
      /* Open.To */
    );
    if (text.length)
      text.decompose(
        0,
        text.length,
        parts,
        1 | 2
        /* Open.To */
      );
    this.decompose(
      to,
      this.length,
      parts,
      1
      /* Open.From */
    );
    return TextNode.from(parts, this.length - (to - from) + text.length);
  }
  /**
  Append another document to this one.
  */
  append(other) {
    return this.replace(this.length, this.length, other);
  }
  /**
  Retrieve the text between the given points.
  */
  slice(from, to = this.length) {
    [from, to] = clip(this, from, to);
    let parts = [];
    this.decompose(from, to, parts, 0);
    return TextNode.from(parts, to - from);
  }
  /**
  Test whether this text is equal to another instance.
  */
  eq(other) {
    if (other == this)
      return true;
    if (other.length != this.length || other.lines != this.lines)
      return false;
    let start = this.scanIdentical(other, 1), end = this.length - this.scanIdentical(other, -1);
    let a = new RawTextCursor(this), b = new RawTextCursor(other);
    for (let skip = start, pos = start; ; ) {
      a.next(skip);
      b.next(skip);
      skip = 0;
      if (a.lineBreak != b.lineBreak || a.done != b.done || a.value != b.value)
        return false;
      pos += a.value.length;
      if (a.done || pos >= end)
        return true;
    }
  }
  /**
  Iterate over the text. When `dir` is `-1`, iteration happens
  from end to start. This will return lines and the breaks between
  them as separate strings.
  */
  iter(dir = 1) {
    return new RawTextCursor(this, dir);
  }
  /**
  Iterate over a range of the text. When `from` > `to`, the
  iterator will run in reverse.
  */
  iterRange(from, to = this.length) {
    return new PartialTextCursor(this, from, to);
  }
  /**
  Return a cursor that iterates over the given range of lines,
  _without_ returning the line breaks between, and yielding empty
  strings for empty lines.
  
  When `from` and `to` are given, they should be 1-based line numbers.
  */
  iterLines(from, to) {
    let inner;
    if (from == null) {
      inner = this.iter();
    } else {
      if (to == null)
        to = this.lines + 1;
      let start = this.line(from).from;
      inner = this.iterRange(start, Math.max(start, to == this.lines + 1 ? this.length : to <= 1 ? 0 : this.line(to - 1).to));
    }
    return new LineCursor(inner);
  }
  /**
  Return the document as a string, using newline characters to
  separate lines.
  */
  toString() {
    return this.sliceString(0);
  }
  /**
  Convert the document to an array of lines (which can be
  deserialized again via [`Text.of`](https://codemirror.net/6/docs/ref/#state.Text^of)).
  */
  toJSON() {
    let lines = [];
    this.flatten(lines);
    return lines;
  }
  /**
  @internal
  */
  constructor() {
  }
  /**
  Create a `Text` instance for the given array of lines.
  */
  static of(text) {
    if (text.length == 0)
      throw new RangeError("A document must have at least one line");
    if (text.length == 1 && !text[0])
      return _Text.empty;
    return text.length <= 32 ? new TextLeaf(text) : TextNode.from(TextLeaf.split(text, []));
  }
};
var TextLeaf = class _TextLeaf extends Text {
  constructor(text, length = textLength(text)) {
    super();
    this.text = text;
    this.length = length;
  }
  get lines() {
    return this.text.length;
  }
  get children() {
    return null;
  }
  lineInner(target, isLine, line, offset) {
    for (let i = 0; ; i++) {
      let string2 = this.text[i], end = offset + string2.length;
      if ((isLine ? line : end) >= target)
        return new Line(offset, end, line, string2);
      offset = end + 1;
      line++;
    }
  }
  decompose(from, to, target, open) {
    let text = from <= 0 && to >= this.length ? this : new _TextLeaf(sliceText(this.text, from, to), Math.min(to, this.length) - Math.max(0, from));
    if (open & 1) {
      let prev = target.pop();
      let joined = appendText(text.text, prev.text.slice(), 0, text.length);
      if (joined.length <= 32) {
        target.push(new _TextLeaf(joined, prev.length + text.length));
      } else {
        let mid = joined.length >> 1;
        target.push(new _TextLeaf(joined.slice(0, mid)), new _TextLeaf(joined.slice(mid)));
      }
    } else {
      target.push(text);
    }
  }
  replace(from, to, text) {
    if (!(text instanceof _TextLeaf))
      return super.replace(from, to, text);
    [from, to] = clip(this, from, to);
    let lines = appendText(this.text, appendText(text.text, sliceText(this.text, 0, from)), to);
    let newLen = this.length + text.length - (to - from);
    if (lines.length <= 32)
      return new _TextLeaf(lines, newLen);
    return TextNode.from(_TextLeaf.split(lines, []), newLen);
  }
  sliceString(from, to = this.length, lineSep = "\n") {
    [from, to] = clip(this, from, to);
    let result = "";
    for (let pos = 0, i = 0; pos <= to && i < this.text.length; i++) {
      let line = this.text[i], end = pos + line.length;
      if (pos > from && i)
        result += lineSep;
      if (from < end && to > pos)
        result += line.slice(Math.max(0, from - pos), to - pos);
      pos = end + 1;
    }
    return result;
  }
  flatten(target) {
    for (let line of this.text)
      target.push(line);
  }
  scanIdentical() {
    return 0;
  }
  static split(text, target) {
    let part = [], len = -1;
    for (let line of text) {
      part.push(line);
      len += line.length + 1;
      if (part.length == 32) {
        target.push(new _TextLeaf(part, len));
        part = [];
        len = -1;
      }
    }
    if (len > -1)
      target.push(new _TextLeaf(part, len));
    return target;
  }
};
var TextNode = class _TextNode extends Text {
  constructor(children, length) {
    super();
    this.children = children;
    this.length = length;
    this.lines = 0;
    for (let child of children)
      this.lines += child.lines;
  }
  lineInner(target, isLine, line, offset) {
    for (let i = 0; ; i++) {
      let child = this.children[i], end = offset + child.length, endLine = line + child.lines - 1;
      if ((isLine ? endLine : end) >= target)
        return child.lineInner(target, isLine, line, offset);
      offset = end + 1;
      line = endLine + 1;
    }
  }
  decompose(from, to, target, open) {
    for (let i = 0, pos = 0; pos <= to && i < this.children.length; i++) {
      let child = this.children[i], end = pos + child.length;
      if (from <= end && to >= pos) {
        let childOpen = open & ((pos <= from ? 1 : 0) | (end >= to ? 2 : 0));
        if (pos >= from && end <= to && !childOpen)
          target.push(child);
        else
          child.decompose(from - pos, to - pos, target, childOpen);
      }
      pos = end + 1;
    }
  }
  replace(from, to, text) {
    [from, to] = clip(this, from, to);
    if (text.lines < this.lines)
      for (let i = 0, pos = 0; i < this.children.length; i++) {
        let child = this.children[i], end = pos + child.length;
        if (from >= pos && to <= end) {
          let updated = child.replace(from - pos, to - pos, text);
          let totalLines = this.lines - child.lines + updated.lines;
          if (updated.lines < totalLines >> 5 - 1 && updated.lines > totalLines >> 5 + 1) {
            let copy = this.children.slice();
            copy[i] = updated;
            return new _TextNode(copy, this.length - (to - from) + text.length);
          }
          return super.replace(pos, end, updated);
        }
        pos = end + 1;
      }
    return super.replace(from, to, text);
  }
  sliceString(from, to = this.length, lineSep = "\n") {
    [from, to] = clip(this, from, to);
    let result = "";
    for (let i = 0, pos = 0; i < this.children.length && pos <= to; i++) {
      let child = this.children[i], end = pos + child.length;
      if (pos > from && i)
        result += lineSep;
      if (from < end && to > pos)
        result += child.sliceString(from - pos, to - pos, lineSep);
      pos = end + 1;
    }
    return result;
  }
  flatten(target) {
    for (let child of this.children)
      child.flatten(target);
  }
  scanIdentical(other, dir) {
    if (!(other instanceof _TextNode))
      return 0;
    let length = 0;
    let [iA, iB, eA, eB] = dir > 0 ? [0, 0, this.children.length, other.children.length] : [this.children.length - 1, other.children.length - 1, -1, -1];
    for (; ; iA += dir, iB += dir) {
      if (iA == eA || iB == eB)
        return length;
      let chA = this.children[iA], chB = other.children[iB];
      if (chA != chB)
        return length + chA.scanIdentical(chB, dir);
      length += chA.length + 1;
    }
  }
  static from(children, length = children.reduce((l, ch) => l + ch.length + 1, -1)) {
    let lines = 0;
    for (let ch of children)
      lines += ch.lines;
    if (lines < 32) {
      let flat = [];
      for (let ch of children)
        ch.flatten(flat);
      return new TextLeaf(flat, length);
    }
    let chunk = Math.max(
      32,
      lines >> 5
      /* Tree.BranchShift */
    ), maxChunk = chunk << 1, minChunk = chunk >> 1;
    let chunked = [], currentLines = 0, currentLen = -1, currentChunk = [];
    function add(child) {
      let last;
      if (child.lines > maxChunk && child instanceof _TextNode) {
        for (let node of child.children)
          add(node);
      } else if (child.lines > minChunk && (currentLines > minChunk || !currentLines)) {
        flush();
        chunked.push(child);
      } else if (child instanceof TextLeaf && currentLines && (last = currentChunk[currentChunk.length - 1]) instanceof TextLeaf && child.lines + last.lines <= 32) {
        currentLines += child.lines;
        currentLen += child.length + 1;
        currentChunk[currentChunk.length - 1] = new TextLeaf(last.text.concat(child.text), last.length + 1 + child.length);
      } else {
        if (currentLines + child.lines > chunk)
          flush();
        currentLines += child.lines;
        currentLen += child.length + 1;
        currentChunk.push(child);
      }
    }
    function flush() {
      if (currentLines == 0)
        return;
      chunked.push(currentChunk.length == 1 ? currentChunk[0] : _TextNode.from(currentChunk, currentLen));
      currentLen = -1;
      currentLines = currentChunk.length = 0;
    }
    for (let child of children)
      add(child);
    flush();
    return chunked.length == 1 ? chunked[0] : new _TextNode(chunked, length);
  }
};
Text.empty = /* @__PURE__ */ new TextLeaf([""], 0);
function textLength(text) {
  let length = -1;
  for (let line of text)
    length += line.length + 1;
  return length;
}
function appendText(text, target, from = 0, to = 1e9) {
  for (let pos = 0, i = 0, first = true; i < text.length && pos <= to; i++) {
    let line = text[i], end = pos + line.length;
    if (end >= from) {
      if (end > to)
        line = line.slice(0, to - pos);
      if (pos < from)
        line = line.slice(from - pos);
      if (first) {
        target[target.length - 1] += line;
        first = false;
      } else
        target.push(line);
    }
    pos = end + 1;
  }
  return target;
}
function sliceText(text, from, to) {
  return appendText(text, [""], from, to);
}
var RawTextCursor = class {
  constructor(text, dir = 1) {
    this.dir = dir;
    this.done = false;
    this.lineBreak = false;
    this.value = "";
    this.nodes = [text];
    this.offsets = [dir > 0 ? 1 : (text instanceof TextLeaf ? text.text.length : text.children.length) << 1];
  }
  nextInner(skip, dir) {
    this.done = this.lineBreak = false;
    for (; ; ) {
      let last = this.nodes.length - 1;
      let top2 = this.nodes[last], offsetValue = this.offsets[last], offset = offsetValue >> 1;
      let size = top2 instanceof TextLeaf ? top2.text.length : top2.children.length;
      if (offset == (dir > 0 ? size : 0)) {
        if (last == 0) {
          this.done = true;
          this.value = "";
          return this;
        }
        if (dir > 0)
          this.offsets[last - 1]++;
        this.nodes.pop();
        this.offsets.pop();
      } else if ((offsetValue & 1) == (dir > 0 ? 0 : 1)) {
        this.offsets[last] += dir;
        if (skip == 0) {
          this.lineBreak = true;
          this.value = "\n";
          return this;
        }
        skip--;
      } else if (top2 instanceof TextLeaf) {
        let next = top2.text[offset + (dir < 0 ? -1 : 0)];
        this.offsets[last] += dir;
        if (next.length > Math.max(0, skip)) {
          this.value = skip == 0 ? next : dir > 0 ? next.slice(skip) : next.slice(0, next.length - skip);
          return this;
        }
        skip -= next.length;
      } else {
        let next = top2.children[offset + (dir < 0 ? -1 : 0)];
        if (skip > next.length) {
          skip -= next.length;
          this.offsets[last] += dir;
        } else {
          if (dir < 0)
            this.offsets[last]--;
          this.nodes.push(next);
          this.offsets.push(dir > 0 ? 1 : (next instanceof TextLeaf ? next.text.length : next.children.length) << 1);
        }
      }
    }
  }
  next(skip = 0) {
    if (skip < 0) {
      this.nextInner(-skip, -this.dir);
      skip = this.value.length;
    }
    return this.nextInner(skip, this.dir);
  }
};
var PartialTextCursor = class {
  constructor(text, start, end) {
    this.value = "";
    this.done = false;
    this.cursor = new RawTextCursor(text, start > end ? -1 : 1);
    this.pos = start > end ? text.length : 0;
    this.from = Math.min(start, end);
    this.to = Math.max(start, end);
  }
  nextInner(skip, dir) {
    if (dir < 0 ? this.pos <= this.from : this.pos >= this.to) {
      this.value = "";
      this.done = true;
      return this;
    }
    skip += Math.max(0, dir < 0 ? this.pos - this.to : this.from - this.pos);
    let limit = dir < 0 ? this.pos - this.from : this.to - this.pos;
    if (skip > limit)
      skip = limit;
    limit -= skip;
    let { value } = this.cursor.next(skip);
    this.pos += (value.length + skip) * dir;
    this.value = value.length <= limit ? value : dir < 0 ? value.slice(value.length - limit) : value.slice(0, limit);
    this.done = !this.value;
    return this;
  }
  next(skip = 0) {
    if (skip < 0)
      skip = Math.max(skip, this.from - this.pos);
    else if (skip > 0)
      skip = Math.min(skip, this.to - this.pos);
    return this.nextInner(skip, this.cursor.dir);
  }
  get lineBreak() {
    return this.cursor.lineBreak && this.value != "";
  }
};
var LineCursor = class {
  constructor(inner) {
    this.inner = inner;
    this.afterBreak = true;
    this.value = "";
    this.done = false;
  }
  next(skip = 0) {
    let { done, lineBreak, value } = this.inner.next(skip);
    if (done && this.afterBreak) {
      this.value = "";
      this.afterBreak = false;
    } else if (done) {
      this.done = true;
      this.value = "";
    } else if (lineBreak) {
      if (this.afterBreak) {
        this.value = "";
      } else {
        this.afterBreak = true;
        this.next();
      }
    } else {
      this.value = value;
      this.afterBreak = false;
    }
    return this;
  }
  get lineBreak() {
    return false;
  }
};
if (typeof Symbol != "undefined") {
  Text.prototype[Symbol.iterator] = function() {
    return this.iter();
  };
  RawTextCursor.prototype[Symbol.iterator] = PartialTextCursor.prototype[Symbol.iterator] = LineCursor.prototype[Symbol.iterator] = function() {
    return this;
  };
}
var Line = class {
  /**
  @internal
  */
  constructor(from, to, number2, text) {
    this.from = from;
    this.to = to;
    this.number = number2;
    this.text = text;
  }
  /**
  The length of the line (not including any line break after it).
  */
  get length() {
    return this.to - this.from;
  }
};
function clip(text, from, to) {
  from = Math.max(0, Math.min(text.length, from));
  return [from, Math.max(from, Math.min(text.length, to))];
}
var extend = /* @__PURE__ */ "lc,34,7n,7,7b,19,,,,2,,2,,,20,b,1c,l,g,,2t,7,2,6,2,2,,4,z,,u,r,2j,b,1m,9,9,,o,4,,9,,3,,5,17,3,3b,f,,w,1j,,,,4,8,4,,3,7,a,2,t,,1m,,,,2,4,8,,9,,a,2,q,,2,2,1l,,4,2,4,2,2,3,3,,u,2,3,,b,2,1l,,4,5,,2,4,,k,2,m,6,,,1m,,,2,,4,8,,7,3,a,2,u,,1n,,,,c,,9,,14,,3,,1l,3,5,3,,4,7,2,b,2,t,,1m,,2,,2,,3,,5,2,7,2,b,2,s,2,1l,2,,,2,4,8,,9,,a,2,t,,20,,4,,2,3,,,8,,29,,2,7,c,8,2q,,2,9,b,6,22,2,r,,,,,,1j,e,,5,,2,5,b,,10,9,,2u,4,,6,,2,2,2,p,2,4,3,g,4,d,,2,2,6,,f,,jj,3,qa,3,t,3,t,2,u,2,1s,2,,7,8,,2,b,9,,19,3,3b,2,y,,3a,3,4,2,9,,6,3,63,2,2,,1m,,,7,,,,,2,8,6,a,2,,1c,h,1r,4,1c,7,,,5,,14,9,c,2,w,4,2,2,,3,1k,,,2,3,,,3,1m,8,2,2,48,3,,d,,7,4,,6,,3,2,5i,1m,,5,ek,,5f,x,2da,3,3x,,2o,w,fe,6,2x,2,n9w,4,,a,w,2,28,2,7k,,3,,4,,p,2,5,,47,2,q,i,d,,12,8,p,b,1a,3,1c,,2,4,2,2,13,,1v,6,2,2,2,2,c,,8,,1b,,1f,,,3,2,2,5,2,,,16,2,8,,6m,,2,,4,,fn4,,kh,g,g,g,a6,2,gt,,6a,,45,5,1ae,3,,2,5,4,14,3,4,,4l,2,fx,4,ar,2,49,b,4w,,1i,f,1k,3,1d,4,2,2,1x,3,10,5,,8,1q,,c,2,1g,9,a,4,2,,2n,3,2,,,2,6,,4g,,3,8,l,2,1l,2,,,,,m,,e,7,3,5,5f,8,2,3,,,n,,29,,2,6,,,2,,,2,,2,6j,,2,4,6,2,,2,r,2,2d,8,2,,,2,2y,,,,2,6,,,2t,3,2,4,,5,77,9,,2,6t,,a,2,,,4,,40,4,2,2,4,,w,a,14,6,2,4,8,,9,6,2,3,1a,d,,2,ba,7,,6,,,2a,m,2,7,,2,,2,3e,6,3,,,2,,7,,,20,2,3,,,,9n,2,f0b,5,1n,7,t4,,1r,4,29,,f5k,2,43q,,,3,4,5,8,8,2,7,u,4,44,3,1iz,1j,4,1e,8,,e,,m,5,,f,11s,7,,h,2,7,,2,,5,79,7,c5,4,15s,7,31,7,240,5,gx7k,2o,3k,6o".split(",").map((s2) => s2 ? parseInt(s2, 36) : 1);
for (let i = 1; i < extend.length; i++)
  extend[i] += extend[i - 1];
function isExtendingChar(code) {
  for (let i = 1; i < extend.length; i += 2)
    if (extend[i] > code)
      return extend[i - 1] <= code;
  return false;
}
function isRegionalIndicator(code) {
  return code >= 127462 && code <= 127487;
}
var ZWJ = 8205;
function findClusterBreak(str, pos, forward = true, includeExtending = true) {
  return (forward ? nextClusterBreak : prevClusterBreak)(str, pos, includeExtending);
}
function nextClusterBreak(str, pos, includeExtending) {
  if (pos == str.length)
    return pos;
  if (pos && surrogateLow(str.charCodeAt(pos)) && surrogateHigh(str.charCodeAt(pos - 1)))
    pos--;
  let prev = codePointAt(str, pos);
  pos += codePointSize(prev);
  while (pos < str.length) {
    let next = codePointAt(str, pos);
    if (prev == ZWJ || next == ZWJ || includeExtending && isExtendingChar(next)) {
      pos += codePointSize(next);
      prev = next;
    } else if (isRegionalIndicator(next)) {
      let countBefore = 0, i = pos - 2;
      while (i >= 0 && isRegionalIndicator(codePointAt(str, i))) {
        countBefore++;
        i -= 2;
      }
      if (countBefore % 2 == 0)
        break;
      else
        pos += 2;
    } else {
      break;
    }
  }
  return pos;
}
function prevClusterBreak(str, pos, includeExtending) {
  while (pos > 0) {
    let found = nextClusterBreak(str, pos - 2, includeExtending);
    if (found < pos)
      return found;
    pos--;
  }
  return 0;
}
function surrogateLow(ch) {
  return ch >= 56320 && ch < 57344;
}
function surrogateHigh(ch) {
  return ch >= 55296 && ch < 56320;
}
function codePointAt(str, pos) {
  let code0 = str.charCodeAt(pos);
  if (!surrogateHigh(code0) || pos + 1 == str.length)
    return code0;
  let code1 = str.charCodeAt(pos + 1);
  if (!surrogateLow(code1))
    return code0;
  return (code0 - 55296 << 10) + (code1 - 56320) + 65536;
}
function codePointSize(code) {
  return code < 65536 ? 1 : 2;
}
var DefaultSplit = /\r\n?|\n/;
var MapMode = /* @__PURE__ */ function(MapMode2) {
  MapMode2[MapMode2["Simple"] = 0] = "Simple";
  MapMode2[MapMode2["TrackDel"] = 1] = "TrackDel";
  MapMode2[MapMode2["TrackBefore"] = 2] = "TrackBefore";
  MapMode2[MapMode2["TrackAfter"] = 3] = "TrackAfter";
  return MapMode2;
}(MapMode || (MapMode = {}));
var ChangeDesc = class _ChangeDesc {
  // Sections are encoded as pairs of integers. The first is the
  // length in the current document, and the second is -1 for
  // unaffected sections, and the length of the replacement content
  // otherwise. So an insertion would be (0, n>0), a deletion (n>0,
  // 0), and a replacement two positive numbers.
  /**
  @internal
  */
  constructor(sections) {
    this.sections = sections;
  }
  /**
  The length of the document before the change.
  */
  get length() {
    let result = 0;
    for (let i = 0; i < this.sections.length; i += 2)
      result += this.sections[i];
    return result;
  }
  /**
  The length of the document after the change.
  */
  get newLength() {
    let result = 0;
    for (let i = 0; i < this.sections.length; i += 2) {
      let ins = this.sections[i + 1];
      result += ins < 0 ? this.sections[i] : ins;
    }
    return result;
  }
  /**
  False when there are actual changes in this set.
  */
  get empty() {
    return this.sections.length == 0 || this.sections.length == 2 && this.sections[1] < 0;
  }
  /**
  Iterate over the unchanged parts left by these changes. `posA`
  provides the position of the range in the old document, `posB`
  the new position in the changed document.
  */
  iterGaps(f) {
    for (let i = 0, posA = 0, posB = 0; i < this.sections.length; ) {
      let len = this.sections[i++], ins = this.sections[i++];
      if (ins < 0) {
        f(posA, posB, len);
        posB += len;
      } else {
        posB += ins;
      }
      posA += len;
    }
  }
  /**
  Iterate over the ranges changed by these changes. (See
  [`ChangeSet.iterChanges`](https://codemirror.net/6/docs/ref/#state.ChangeSet.iterChanges) for a
  variant that also provides you with the inserted text.)
  `fromA`/`toA` provides the extent of the change in the starting
  document, `fromB`/`toB` the extent of the replacement in the
  changed document.
  
  When `individual` is true, adjacent changes (which are kept
  separate for [position mapping](https://codemirror.net/6/docs/ref/#state.ChangeDesc.mapPos)) are
  reported separately.
  */
  iterChangedRanges(f, individual = false) {
    iterChanges(this, f, individual);
  }
  /**
  Get a description of the inverted form of these changes.
  */
  get invertedDesc() {
    let sections = [];
    for (let i = 0; i < this.sections.length; ) {
      let len = this.sections[i++], ins = this.sections[i++];
      if (ins < 0)
        sections.push(len, ins);
      else
        sections.push(ins, len);
    }
    return new _ChangeDesc(sections);
  }
  /**
  Compute the combined effect of applying another set of changes
  after this one. The length of the document after this set should
  match the length before `other`.
  */
  composeDesc(other) {
    return this.empty ? other : other.empty ? this : composeSets(this, other);
  }
  /**
  Map this description, which should start with the same document
  as `other`, over another set of changes, so that it can be
  applied after it. When `before` is true, map as if the changes
  in `other` happened before the ones in `this`.
  */
  mapDesc(other, before = false) {
    return other.empty ? this : mapSet(this, other, before);
  }
  mapPos(pos, assoc = -1, mode = MapMode.Simple) {
    let posA = 0, posB = 0;
    for (let i = 0; i < this.sections.length; ) {
      let len = this.sections[i++], ins = this.sections[i++], endA = posA + len;
      if (ins < 0) {
        if (endA > pos)
          return posB + (pos - posA);
        posB += len;
      } else {
        if (mode != MapMode.Simple && endA >= pos && (mode == MapMode.TrackDel && posA < pos && endA > pos || mode == MapMode.TrackBefore && posA < pos || mode == MapMode.TrackAfter && endA > pos))
          return null;
        if (endA > pos || endA == pos && assoc < 0 && !len)
          return pos == posA || assoc < 0 ? posB : posB + ins;
        posB += ins;
      }
      posA = endA;
    }
    if (pos > posA)
      throw new RangeError(`Position ${pos} is out of range for changeset of length ${posA}`);
    return posB;
  }
  /**
  Check whether these changes touch a given range. When one of the
  changes entirely covers the range, the string `"cover"` is
  returned.
  */
  touchesRange(from, to = from) {
    for (let i = 0, pos = 0; i < this.sections.length && pos <= to; ) {
      let len = this.sections[i++], ins = this.sections[i++], end = pos + len;
      if (ins >= 0 && pos <= to && end >= from)
        return pos < from && end > to ? "cover" : true;
      pos = end;
    }
    return false;
  }
  /**
  @internal
  */
  toString() {
    let result = "";
    for (let i = 0; i < this.sections.length; ) {
      let len = this.sections[i++], ins = this.sections[i++];
      result += (result ? " " : "") + len + (ins >= 0 ? ":" + ins : "");
    }
    return result;
  }
  /**
  Serialize this change desc to a JSON-representable value.
  */
  toJSON() {
    return this.sections;
  }
  /**
  Create a change desc from its JSON representation (as produced
  by [`toJSON`](https://codemirror.net/6/docs/ref/#state.ChangeDesc.toJSON).
  */
  static fromJSON(json) {
    if (!Array.isArray(json) || json.length % 2 || json.some((a) => typeof a != "number"))
      throw new RangeError("Invalid JSON representation of ChangeDesc");
    return new _ChangeDesc(json);
  }
  /**
  @internal
  */
  static create(sections) {
    return new _ChangeDesc(sections);
  }
};
var ChangeSet = class _ChangeSet extends ChangeDesc {
  constructor(sections, inserted) {
    super(sections);
    this.inserted = inserted;
  }
  /**
  Apply the changes to a document, returning the modified
  document.
  */
  apply(doc2) {
    if (this.length != doc2.length)
      throw new RangeError("Applying change set to a document with the wrong length");
    iterChanges(this, (fromA, toA, fromB, _toB, text) => doc2 = doc2.replace(fromB, fromB + (toA - fromA), text), false);
    return doc2;
  }
  mapDesc(other, before = false) {
    return mapSet(this, other, before, true);
  }
  /**
  Given the document as it existed _before_ the changes, return a
  change set that represents the inverse of this set, which could
  be used to go from the document created by the changes back to
  the document as it existed before the changes.
  */
  invert(doc2) {
    let sections = this.sections.slice(), inserted = [];
    for (let i = 0, pos = 0; i < sections.length; i += 2) {
      let len = sections[i], ins = sections[i + 1];
      if (ins >= 0) {
        sections[i] = ins;
        sections[i + 1] = len;
        let index = i >> 1;
        while (inserted.length < index)
          inserted.push(Text.empty);
        inserted.push(len ? doc2.slice(pos, pos + len) : Text.empty);
      }
      pos += len;
    }
    return new _ChangeSet(sections, inserted);
  }
  /**
  Combine two subsequent change sets into a single set. `other`
  must start in the document produced by `this`. If `this` goes
  `docA` → `docB` and `other` represents `docB` → `docC`, the
  returned value will represent the change `docA` → `docC`.
  */
  compose(other) {
    return this.empty ? other : other.empty ? this : composeSets(this, other, true);
  }
  /**
  Given another change set starting in the same document, maps this
  change set over the other, producing a new change set that can be
  applied to the document produced by applying `other`. When
  `before` is `true`, order changes as if `this` comes before
  `other`, otherwise (the default) treat `other` as coming first.
  
  Given two changes `A` and `B`, `A.compose(B.map(A))` and
  `B.compose(A.map(B, true))` will produce the same document. This
  provides a basic form of [operational
  transformation](https://en.wikipedia.org/wiki/Operational_transformation),
  and can be used for collaborative editing.
  */
  map(other, before = false) {
    return other.empty ? this : mapSet(this, other, before, true);
  }
  /**
  Iterate over the changed ranges in the document, calling `f` for
  each, with the range in the original document (`fromA`-`toA`)
  and the range that replaces it in the new document
  (`fromB`-`toB`).
  
  When `individual` is true, adjacent changes are reported
  separately.
  */
  iterChanges(f, individual = false) {
    iterChanges(this, f, individual);
  }
  /**
  Get a [change description](https://codemirror.net/6/docs/ref/#state.ChangeDesc) for this change
  set.
  */
  get desc() {
    return ChangeDesc.create(this.sections);
  }
  /**
  @internal
  */
  filter(ranges) {
    let resultSections = [], resultInserted = [], filteredSections = [];
    let iter = new SectionIter(this);
    done: for (let i = 0, pos = 0; ; ) {
      let next = i == ranges.length ? 1e9 : ranges[i++];
      while (pos < next || pos == next && iter.len == 0) {
        if (iter.done)
          break done;
        let len = Math.min(iter.len, next - pos);
        addSection(filteredSections, len, -1);
        let ins = iter.ins == -1 ? -1 : iter.off == 0 ? iter.ins : 0;
        addSection(resultSections, len, ins);
        if (ins > 0)
          addInsert(resultInserted, resultSections, iter.text);
        iter.forward(len);
        pos += len;
      }
      let end = ranges[i++];
      while (pos < end) {
        if (iter.done)
          break done;
        let len = Math.min(iter.len, end - pos);
        addSection(resultSections, len, -1);
        addSection(filteredSections, len, iter.ins == -1 ? -1 : iter.off == 0 ? iter.ins : 0);
        iter.forward(len);
        pos += len;
      }
    }
    return {
      changes: new _ChangeSet(resultSections, resultInserted),
      filtered: ChangeDesc.create(filteredSections)
    };
  }
  /**
  Serialize this change set to a JSON-representable value.
  */
  toJSON() {
    let parts = [];
    for (let i = 0; i < this.sections.length; i += 2) {
      let len = this.sections[i], ins = this.sections[i + 1];
      if (ins < 0)
        parts.push(len);
      else if (ins == 0)
        parts.push([len]);
      else
        parts.push([len].concat(this.inserted[i >> 1].toJSON()));
    }
    return parts;
  }
  /**
  Create a change set for the given changes, for a document of the
  given length, using `lineSep` as line separator.
  */
  static of(changes, length, lineSep) {
    let sections = [], inserted = [], pos = 0;
    let total = null;
    function flush(force = false) {
      if (!force && !sections.length)
        return;
      if (pos < length)
        addSection(sections, length - pos, -1);
      let set = new _ChangeSet(sections, inserted);
      total = total ? total.compose(set.map(total)) : set;
      sections = [];
      inserted = [];
      pos = 0;
    }
    function process(spec) {
      if (Array.isArray(spec)) {
        for (let sub of spec)
          process(sub);
      } else if (spec instanceof _ChangeSet) {
        if (spec.length != length)
          throw new RangeError(`Mismatched change set length (got ${spec.length}, expected ${length})`);
        flush();
        total = total ? total.compose(spec.map(total)) : spec;
      } else {
        let { from, to = from, insert: insert2 } = spec;
        if (from > to || from < 0 || to > length)
          throw new RangeError(`Invalid change range ${from} to ${to} (in doc of length ${length})`);
        let insText = !insert2 ? Text.empty : typeof insert2 == "string" ? Text.of(insert2.split(lineSep || DefaultSplit)) : insert2;
        let insLen = insText.length;
        if (from == to && insLen == 0)
          return;
        if (from < pos)
          flush();
        if (from > pos)
          addSection(sections, from - pos, -1);
        addSection(sections, to - from, insLen);
        addInsert(inserted, sections, insText);
        pos = to;
      }
    }
    process(changes);
    flush(!total);
    return total;
  }
  /**
  Create an empty changeset of the given length.
  */
  static empty(length) {
    return new _ChangeSet(length ? [length, -1] : [], []);
  }
  /**
  Create a changeset from its JSON representation (as produced by
  [`toJSON`](https://codemirror.net/6/docs/ref/#state.ChangeSet.toJSON).
  */
  static fromJSON(json) {
    if (!Array.isArray(json))
      throw new RangeError("Invalid JSON representation of ChangeSet");
    let sections = [], inserted = [];
    for (let i = 0; i < json.length; i++) {
      let part = json[i];
      if (typeof part == "number") {
        sections.push(part, -1);
      } else if (!Array.isArray(part) || typeof part[0] != "number" || part.some((e, i2) => i2 && typeof e != "string")) {
        throw new RangeError("Invalid JSON representation of ChangeSet");
      } else if (part.length == 1) {
        sections.push(part[0], 0);
      } else {
        while (inserted.length < i)
          inserted.push(Text.empty);
        inserted[i] = Text.of(part.slice(1));
        sections.push(part[0], inserted[i].length);
      }
    }
    return new _ChangeSet(sections, inserted);
  }
  /**
  @internal
  */
  static createSet(sections, inserted) {
    return new _ChangeSet(sections, inserted);
  }
};
function addSection(sections, len, ins, forceJoin = false) {
  if (len == 0 && ins <= 0)
    return;
  let last = sections.length - 2;
  if (last >= 0 && ins <= 0 && ins == sections[last + 1])
    sections[last] += len;
  else if (len == 0 && sections[last] == 0)
    sections[last + 1] += ins;
  else if (forceJoin) {
    sections[last] += len;
    sections[last + 1] += ins;
  } else
    sections.push(len, ins);
}
function addInsert(values, sections, value) {
  if (value.length == 0)
    return;
  let index = sections.length - 2 >> 1;
  if (index < values.length) {
    values[values.length - 1] = values[values.length - 1].append(value);
  } else {
    while (values.length < index)
      values.push(Text.empty);
    values.push(value);
  }
}
function iterChanges(desc, f, individual) {
  let inserted = desc.inserted;
  for (let posA = 0, posB = 0, i = 0; i < desc.sections.length; ) {
    let len = desc.sections[i++], ins = desc.sections[i++];
    if (ins < 0) {
      posA += len;
      posB += len;
    } else {
      let endA = posA, endB = posB, text = Text.empty;
      for (; ; ) {
        endA += len;
        endB += ins;
        if (ins && inserted)
          text = text.append(inserted[i - 2 >> 1]);
        if (individual || i == desc.sections.length || desc.sections[i + 1] < 0)
          break;
        len = desc.sections[i++];
        ins = desc.sections[i++];
      }
      f(posA, endA, posB, endB, text);
      posA = endA;
      posB = endB;
    }
  }
}
function mapSet(setA, setB, before, mkSet = false) {
  let sections = [], insert2 = mkSet ? [] : null;
  let a = new SectionIter(setA), b = new SectionIter(setB);
  for (let inserted = -1; ; ) {
    if (a.ins == -1 && b.ins == -1) {
      let len = Math.min(a.len, b.len);
      addSection(sections, len, -1);
      a.forward(len);
      b.forward(len);
    } else if (b.ins >= 0 && (a.ins < 0 || inserted == a.i || a.off == 0 && (b.len < a.len || b.len == a.len && !before))) {
      let len = b.len;
      addSection(sections, b.ins, -1);
      while (len) {
        let piece = Math.min(a.len, len);
        if (a.ins >= 0 && inserted < a.i && a.len <= piece) {
          addSection(sections, 0, a.ins);
          if (insert2)
            addInsert(insert2, sections, a.text);
          inserted = a.i;
        }
        a.forward(piece);
        len -= piece;
      }
      b.next();
    } else if (a.ins >= 0) {
      let len = 0, left = a.len;
      while (left) {
        if (b.ins == -1) {
          let piece = Math.min(left, b.len);
          len += piece;
          left -= piece;
          b.forward(piece);
        } else if (b.ins == 0 && b.len < left) {
          left -= b.len;
          b.next();
        } else {
          break;
        }
      }
      addSection(sections, len, inserted < a.i ? a.ins : 0);
      if (insert2 && inserted < a.i)
        addInsert(insert2, sections, a.text);
      inserted = a.i;
      a.forward(a.len - left);
    } else if (a.done && b.done) {
      return insert2 ? ChangeSet.createSet(sections, insert2) : ChangeDesc.create(sections);
    } else {
      throw new Error("Mismatched change set lengths");
    }
  }
}
function composeSets(setA, setB, mkSet = false) {
  let sections = [];
  let insert2 = mkSet ? [] : null;
  let a = new SectionIter(setA), b = new SectionIter(setB);
  for (let open = false; ; ) {
    if (a.done && b.done) {
      return insert2 ? ChangeSet.createSet(sections, insert2) : ChangeDesc.create(sections);
    } else if (a.ins == 0) {
      addSection(sections, a.len, 0, open);
      a.next();
    } else if (b.len == 0 && !b.done) {
      addSection(sections, 0, b.ins, open);
      if (insert2)
        addInsert(insert2, sections, b.text);
      b.next();
    } else if (a.done || b.done) {
      throw new Error("Mismatched change set lengths");
    } else {
      let len = Math.min(a.len2, b.len), sectionLen = sections.length;
      if (a.ins == -1) {
        let insB = b.ins == -1 ? -1 : b.off ? 0 : b.ins;
        addSection(sections, len, insB, open);
        if (insert2 && insB)
          addInsert(insert2, sections, b.text);
      } else if (b.ins == -1) {
        addSection(sections, a.off ? 0 : a.len, len, open);
        if (insert2)
          addInsert(insert2, sections, a.textBit(len));
      } else {
        addSection(sections, a.off ? 0 : a.len, b.off ? 0 : b.ins, open);
        if (insert2 && !b.off)
          addInsert(insert2, sections, b.text);
      }
      open = (a.ins > len || b.ins >= 0 && b.len > len) && (open || sections.length > sectionLen);
      a.forward2(len);
      b.forward(len);
    }
  }
}
var SectionIter = class {
  constructor(set) {
    this.set = set;
    this.i = 0;
    this.next();
  }
  next() {
    let { sections } = this.set;
    if (this.i < sections.length) {
      this.len = sections[this.i++];
      this.ins = sections[this.i++];
    } else {
      this.len = 0;
      this.ins = -2;
    }
    this.off = 0;
  }
  get done() {
    return this.ins == -2;
  }
  get len2() {
    return this.ins < 0 ? this.len : this.ins;
  }
  get text() {
    let { inserted } = this.set, index = this.i - 2 >> 1;
    return index >= inserted.length ? Text.empty : inserted[index];
  }
  textBit(len) {
    let { inserted } = this.set, index = this.i - 2 >> 1;
    return index >= inserted.length && !len ? Text.empty : inserted[index].slice(this.off, len == null ? void 0 : this.off + len);
  }
  forward(len) {
    if (len == this.len)
      this.next();
    else {
      this.len -= len;
      this.off += len;
    }
  }
  forward2(len) {
    if (this.ins == -1)
      this.forward(len);
    else if (len == this.ins)
      this.next();
    else {
      this.ins -= len;
      this.off += len;
    }
  }
};
var SelectionRange = class _SelectionRange {
  constructor(from, to, flags) {
    this.from = from;
    this.to = to;
    this.flags = flags;
  }
  /**
  The anchor of the range—the side that doesn't move when you
  extend it.
  */
  get anchor() {
    return this.flags & 32 ? this.to : this.from;
  }
  /**
  The head of the range, which is moved when the range is
  [extended](https://codemirror.net/6/docs/ref/#state.SelectionRange.extend).
  */
  get head() {
    return this.flags & 32 ? this.from : this.to;
  }
  /**
  True when `anchor` and `head` are at the same position.
  */
  get empty() {
    return this.from == this.to;
  }
  /**
  If this is a cursor that is explicitly associated with the
  character on one of its sides, this returns the side. -1 means
  the character before its position, 1 the character after, and 0
  means no association.
  */
  get assoc() {
    return this.flags & 8 ? -1 : this.flags & 16 ? 1 : 0;
  }
  /**
  The bidirectional text level associated with this cursor, if
  any.
  */
  get bidiLevel() {
    let level = this.flags & 7;
    return level == 7 ? null : level;
  }
  /**
  The goal column (stored vertical offset) associated with a
  cursor. This is used to preserve the vertical position when
  [moving](https://codemirror.net/6/docs/ref/#view.EditorView.moveVertically) across
  lines of different length.
  */
  get goalColumn() {
    let value = this.flags >> 6;
    return value == 16777215 ? void 0 : value;
  }
  /**
  Map this range through a change, producing a valid range in the
  updated document.
  */
  map(change, assoc = -1) {
    let from, to;
    if (this.empty) {
      from = to = change.mapPos(this.from, assoc);
    } else {
      from = change.mapPos(this.from, 1);
      to = change.mapPos(this.to, -1);
    }
    return from == this.from && to == this.to ? this : new _SelectionRange(from, to, this.flags);
  }
  /**
  Extend this range to cover at least `from` to `to`.
  */
  extend(from, to = from) {
    if (from <= this.anchor && to >= this.anchor)
      return EditorSelection.range(from, to);
    let head = Math.abs(from - this.anchor) > Math.abs(to - this.anchor) ? from : to;
    return EditorSelection.range(this.anchor, head);
  }
  /**
  Compare this range to another range.
  */
  eq(other, includeAssoc = false) {
    return this.anchor == other.anchor && this.head == other.head && (!includeAssoc || !this.empty || this.assoc == other.assoc);
  }
  /**
  Return a JSON-serializable object representing the range.
  */
  toJSON() {
    return { anchor: this.anchor, head: this.head };
  }
  /**
  Convert a JSON representation of a range to a `SelectionRange`
  instance.
  */
  static fromJSON(json) {
    if (!json || typeof json.anchor != "number" || typeof json.head != "number")
      throw new RangeError("Invalid JSON representation for SelectionRange");
    return EditorSelection.range(json.anchor, json.head);
  }
  /**
  @internal
  */
  static create(from, to, flags) {
    return new _SelectionRange(from, to, flags);
  }
};
var EditorSelection = class _EditorSelection {
  constructor(ranges, mainIndex) {
    this.ranges = ranges;
    this.mainIndex = mainIndex;
  }
  /**
  Map a selection through a change. Used to adjust the selection
  position for changes.
  */
  map(change, assoc = -1) {
    if (change.empty)
      return this;
    return _EditorSelection.create(this.ranges.map((r) => r.map(change, assoc)), this.mainIndex);
  }
  /**
  Compare this selection to another selection. By default, ranges
  are compared only by position. When `includeAssoc` is true,
  cursor ranges must also have the same
  [`assoc`](https://codemirror.net/6/docs/ref/#state.SelectionRange.assoc) value.
  */
  eq(other, includeAssoc = false) {
    if (this.ranges.length != other.ranges.length || this.mainIndex != other.mainIndex)
      return false;
    for (let i = 0; i < this.ranges.length; i++)
      if (!this.ranges[i].eq(other.ranges[i], includeAssoc))
        return false;
    return true;
  }
  /**
  Get the primary selection range. Usually, you should make sure
  your code applies to _all_ ranges, by using methods like
  [`changeByRange`](https://codemirror.net/6/docs/ref/#state.EditorState.changeByRange).
  */
  get main() {
    return this.ranges[this.mainIndex];
  }
  /**
  Make sure the selection only has one range. Returns a selection
  holding only the main range from this selection.
  */
  asSingle() {
    return this.ranges.length == 1 ? this : new _EditorSelection([this.main], 0);
  }
  /**
  Extend this selection with an extra range.
  */
  addRange(range, main = true) {
    return _EditorSelection.create([range].concat(this.ranges), main ? 0 : this.mainIndex + 1);
  }
  /**
  Replace a given range with another range, and then normalize the
  selection to merge and sort ranges if necessary.
  */
  replaceRange(range, which = this.mainIndex) {
    let ranges = this.ranges.slice();
    ranges[which] = range;
    return _EditorSelection.create(ranges, this.mainIndex);
  }
  /**
  Convert this selection to an object that can be serialized to
  JSON.
  */
  toJSON() {
    return { ranges: this.ranges.map((r) => r.toJSON()), main: this.mainIndex };
  }
  /**
  Create a selection from a JSON representation.
  */
  static fromJSON(json) {
    if (!json || !Array.isArray(json.ranges) || typeof json.main != "number" || json.main >= json.ranges.length)
      throw new RangeError("Invalid JSON representation for EditorSelection");
    return new _EditorSelection(json.ranges.map((r) => SelectionRange.fromJSON(r)), json.main);
  }
  /**
  Create a selection holding a single range.
  */
  static single(anchor, head = anchor) {
    return new _EditorSelection([_EditorSelection.range(anchor, head)], 0);
  }
  /**
  Sort and merge the given set of ranges, creating a valid
  selection.
  */
  static create(ranges, mainIndex = 0) {
    if (ranges.length == 0)
      throw new RangeError("A selection needs at least one range");
    for (let pos = 0, i = 0; i < ranges.length; i++) {
      let range = ranges[i];
      if (range.empty ? range.from <= pos : range.from < pos)
        return _EditorSelection.normalized(ranges.slice(), mainIndex);
      pos = range.to;
    }
    return new _EditorSelection(ranges, mainIndex);
  }
  /**
  Create a cursor selection range at the given position. You can
  safely ignore the optional arguments in most situations.
  */
  static cursor(pos, assoc = 0, bidiLevel, goalColumn) {
    return SelectionRange.create(pos, pos, (assoc == 0 ? 0 : assoc < 0 ? 8 : 16) | (bidiLevel == null ? 7 : Math.min(6, bidiLevel)) | (goalColumn !== null && goalColumn !== void 0 ? goalColumn : 16777215) << 6);
  }
  /**
  Create a selection range.
  */
  static range(anchor, head, goalColumn, bidiLevel) {
    let flags = (goalColumn !== null && goalColumn !== void 0 ? goalColumn : 16777215) << 6 | (bidiLevel == null ? 7 : Math.min(6, bidiLevel));
    return head < anchor ? SelectionRange.create(head, anchor, 32 | 16 | flags) : SelectionRange.create(anchor, head, (head > anchor ? 8 : 0) | flags);
  }
  /**
  @internal
  */
  static normalized(ranges, mainIndex = 0) {
    let main = ranges[mainIndex];
    ranges.sort((a, b) => a.from - b.from);
    mainIndex = ranges.indexOf(main);
    for (let i = 1; i < ranges.length; i++) {
      let range = ranges[i], prev = ranges[i - 1];
      if (range.empty ? range.from <= prev.to : range.from < prev.to) {
        let from = prev.from, to = Math.max(range.to, prev.to);
        if (i <= mainIndex)
          mainIndex--;
        ranges.splice(--i, 2, range.anchor > range.head ? _EditorSelection.range(to, from) : _EditorSelection.range(from, to));
      }
    }
    return new _EditorSelection(ranges, mainIndex);
  }
};
function checkSelection(selection, docLength) {
  for (let range of selection.ranges)
    if (range.to > docLength)
      throw new RangeError("Selection points outside of document");
}
var nextID = 0;
var Facet = class _Facet {
  constructor(combine, compareInput, compare2, isStatic, enables) {
    this.combine = combine;
    this.compareInput = compareInput;
    this.compare = compare2;
    this.isStatic = isStatic;
    this.id = nextID++;
    this.default = combine([]);
    this.extensions = typeof enables == "function" ? enables(this) : enables;
  }
  /**
  Returns a facet reader for this facet, which can be used to
  [read](https://codemirror.net/6/docs/ref/#state.EditorState.facet) it but not to define values for it.
  */
  get reader() {
    return this;
  }
  /**
  Define a new facet.
  */
  static define(config = {}) {
    return new _Facet(config.combine || ((a) => a), config.compareInput || ((a, b) => a === b), config.compare || (!config.combine ? sameArray : (a, b) => a === b), !!config.static, config.enables);
  }
  /**
  Returns an extension that adds the given value to this facet.
  */
  of(value) {
    return new FacetProvider([], this, 0, value);
  }
  /**
  Create an extension that computes a value for the facet from a
  state. You must take care to declare the parts of the state that
  this value depends on, since your function is only called again
  for a new state when one of those parts changed.
  
  In cases where your value depends only on a single field, you'll
  want to use the [`from`](https://codemirror.net/6/docs/ref/#state.Facet.from) method instead.
  */
  compute(deps, get) {
    if (this.isStatic)
      throw new Error("Can't compute a static facet");
    return new FacetProvider(deps, this, 1, get);
  }
  /**
  Create an extension that computes zero or more values for this
  facet from a state.
  */
  computeN(deps, get) {
    if (this.isStatic)
      throw new Error("Can't compute a static facet");
    return new FacetProvider(deps, this, 2, get);
  }
  from(field, get) {
    if (!get)
      get = (x) => x;
    return this.compute([field], (state) => get(state.field(field)));
  }
};
function sameArray(a, b) {
  return a == b || a.length == b.length && a.every((e, i) => e === b[i]);
}
var FacetProvider = class {
  constructor(dependencies, facet, type, value) {
    this.dependencies = dependencies;
    this.facet = facet;
    this.type = type;
    this.value = value;
    this.id = nextID++;
  }
  dynamicSlot(addresses) {
    var _a2;
    let getter = this.value;
    let compare2 = this.facet.compareInput;
    let id = this.id, idx = addresses[id] >> 1, multi = this.type == 2;
    let depDoc = false, depSel = false, depAddrs = [];
    for (let dep of this.dependencies) {
      if (dep == "doc")
        depDoc = true;
      else if (dep == "selection")
        depSel = true;
      else if ((((_a2 = addresses[dep.id]) !== null && _a2 !== void 0 ? _a2 : 1) & 1) == 0)
        depAddrs.push(addresses[dep.id]);
    }
    return {
      create(state) {
        state.values[idx] = getter(state);
        return 1;
      },
      update(state, tr) {
        if (depDoc && tr.docChanged || depSel && (tr.docChanged || tr.selection) || ensureAll(state, depAddrs)) {
          let newVal = getter(state);
          if (multi ? !compareArray(newVal, state.values[idx], compare2) : !compare2(newVal, state.values[idx])) {
            state.values[idx] = newVal;
            return 1;
          }
        }
        return 0;
      },
      reconfigure: (state, oldState) => {
        let newVal, oldAddr = oldState.config.address[id];
        if (oldAddr != null) {
          let oldVal = getAddr(oldState, oldAddr);
          if (this.dependencies.every((dep) => {
            return dep instanceof Facet ? oldState.facet(dep) === state.facet(dep) : dep instanceof StateField ? oldState.field(dep, false) == state.field(dep, false) : true;
          }) || (multi ? compareArray(newVal = getter(state), oldVal, compare2) : compare2(newVal = getter(state), oldVal))) {
            state.values[idx] = oldVal;
            return 0;
          }
        } else {
          newVal = getter(state);
        }
        state.values[idx] = newVal;
        return 1;
      }
    };
  }
};
function compareArray(a, b, compare2) {
  if (a.length != b.length)
    return false;
  for (let i = 0; i < a.length; i++)
    if (!compare2(a[i], b[i]))
      return false;
  return true;
}
function ensureAll(state, addrs) {
  let changed = false;
  for (let addr of addrs)
    if (ensureAddr(state, addr) & 1)
      changed = true;
  return changed;
}
function dynamicFacetSlot(addresses, facet, providers) {
  let providerAddrs = providers.map((p) => addresses[p.id]);
  let providerTypes = providers.map((p) => p.type);
  let dynamic = providerAddrs.filter((p) => !(p & 1));
  let idx = addresses[facet.id] >> 1;
  function get(state) {
    let values = [];
    for (let i = 0; i < providerAddrs.length; i++) {
      let value = getAddr(state, providerAddrs[i]);
      if (providerTypes[i] == 2)
        for (let val of value)
          values.push(val);
      else
        values.push(value);
    }
    return facet.combine(values);
  }
  return {
    create(state) {
      for (let addr of providerAddrs)
        ensureAddr(state, addr);
      state.values[idx] = get(state);
      return 1;
    },
    update(state, tr) {
      if (!ensureAll(state, dynamic))
        return 0;
      let value = get(state);
      if (facet.compare(value, state.values[idx]))
        return 0;
      state.values[idx] = value;
      return 1;
    },
    reconfigure(state, oldState) {
      let depChanged = ensureAll(state, providerAddrs);
      let oldProviders = oldState.config.facets[facet.id], oldValue = oldState.facet(facet);
      if (oldProviders && !depChanged && sameArray(providers, oldProviders)) {
        state.values[idx] = oldValue;
        return 0;
      }
      let value = get(state);
      if (facet.compare(value, oldValue)) {
        state.values[idx] = oldValue;
        return 0;
      }
      state.values[idx] = value;
      return 1;
    }
  };
}
var initField = /* @__PURE__ */ Facet.define({ static: true });
var StateField = class _StateField {
  constructor(id, createF, updateF, compareF, spec) {
    this.id = id;
    this.createF = createF;
    this.updateF = updateF;
    this.compareF = compareF;
    this.spec = spec;
    this.provides = void 0;
  }
  /**
  Define a state field.
  */
  static define(config) {
    let field = new _StateField(nextID++, config.create, config.update, config.compare || ((a, b) => a === b), config);
    if (config.provide)
      field.provides = config.provide(field);
    return field;
  }
  create(state) {
    let init = state.facet(initField).find((i) => i.field == this);
    return ((init === null || init === void 0 ? void 0 : init.create) || this.createF)(state);
  }
  /**
  @internal
  */
  slot(addresses) {
    let idx = addresses[this.id] >> 1;
    return {
      create: (state) => {
        state.values[idx] = this.create(state);
        return 1;
      },
      update: (state, tr) => {
        let oldVal = state.values[idx];
        let value = this.updateF(oldVal, tr);
        if (this.compareF(oldVal, value))
          return 0;
        state.values[idx] = value;
        return 1;
      },
      reconfigure: (state, oldState) => {
        if (oldState.config.address[this.id] != null) {
          state.values[idx] = oldState.field(this);
          return 0;
        }
        state.values[idx] = this.create(state);
        return 1;
      }
    };
  }
  /**
  Returns an extension that enables this field and overrides the
  way it is initialized. Can be useful when you need to provide a
  non-default starting value for the field.
  */
  init(create) {
    return [this, initField.of({ field: this, create })];
  }
  /**
  State field instances can be used as
  [`Extension`](https://codemirror.net/6/docs/ref/#state.Extension) values to enable the field in a
  given state.
  */
  get extension() {
    return this;
  }
};
var Prec_ = { lowest: 4, low: 3, default: 2, high: 1, highest: 0 };
function prec(value) {
  return (ext) => new PrecExtension(ext, value);
}
var Prec = {
  /**
  The highest precedence level, for extensions that should end up
  near the start of the precedence ordering.
  */
  highest: /* @__PURE__ */ prec(Prec_.highest),
  /**
  A higher-than-default precedence, for extensions that should
  come before those with default precedence.
  */
  high: /* @__PURE__ */ prec(Prec_.high),
  /**
  The default precedence, which is also used for extensions
  without an explicit precedence.
  */
  default: /* @__PURE__ */ prec(Prec_.default),
  /**
  A lower-than-default precedence.
  */
  low: /* @__PURE__ */ prec(Prec_.low),
  /**
  The lowest precedence level. Meant for things that should end up
  near the end of the extension order.
  */
  lowest: /* @__PURE__ */ prec(Prec_.lowest)
};
var PrecExtension = class {
  constructor(inner, prec2) {
    this.inner = inner;
    this.prec = prec2;
  }
};
var Compartment = class _Compartment {
  /**
  Create an instance of this compartment to add to your [state
  configuration](https://codemirror.net/6/docs/ref/#state.EditorStateConfig.extensions).
  */
  of(ext) {
    return new CompartmentInstance(this, ext);
  }
  /**
  Create an [effect](https://codemirror.net/6/docs/ref/#state.TransactionSpec.effects) that
  reconfigures this compartment.
  */
  reconfigure(content2) {
    return _Compartment.reconfigure.of({ compartment: this, extension: content2 });
  }
  /**
  Get the current content of the compartment in the state, or
  `undefined` if it isn't present.
  */
  get(state) {
    return state.config.compartments.get(this);
  }
};
var CompartmentInstance = class {
  constructor(compartment, inner) {
    this.compartment = compartment;
    this.inner = inner;
  }
};
var Configuration = class _Configuration {
  constructor(base2, compartments, dynamicSlots, address, staticValues, facets) {
    this.base = base2;
    this.compartments = compartments;
    this.dynamicSlots = dynamicSlots;
    this.address = address;
    this.staticValues = staticValues;
    this.facets = facets;
    this.statusTemplate = [];
    while (this.statusTemplate.length < dynamicSlots.length)
      this.statusTemplate.push(
        0
        /* SlotStatus.Unresolved */
      );
  }
  staticFacet(facet) {
    let addr = this.address[facet.id];
    return addr == null ? facet.default : this.staticValues[addr >> 1];
  }
  static resolve(base2, compartments, oldState) {
    let fields = [];
    let facets = /* @__PURE__ */ Object.create(null);
    let newCompartments = /* @__PURE__ */ new Map();
    for (let ext of flatten(base2, compartments, newCompartments)) {
      if (ext instanceof StateField)
        fields.push(ext);
      else
        (facets[ext.facet.id] || (facets[ext.facet.id] = [])).push(ext);
    }
    let address = /* @__PURE__ */ Object.create(null);
    let staticValues = [];
    let dynamicSlots = [];
    for (let field of fields) {
      address[field.id] = dynamicSlots.length << 1;
      dynamicSlots.push((a) => field.slot(a));
    }
    let oldFacets = oldState === null || oldState === void 0 ? void 0 : oldState.config.facets;
    for (let id in facets) {
      let providers = facets[id], facet = providers[0].facet;
      let oldProviders = oldFacets && oldFacets[id] || [];
      if (providers.every(
        (p) => p.type == 0
        /* Provider.Static */
      )) {
        address[facet.id] = staticValues.length << 1 | 1;
        if (sameArray(oldProviders, providers)) {
          staticValues.push(oldState.facet(facet));
        } else {
          let value = facet.combine(providers.map((p) => p.value));
          staticValues.push(oldState && facet.compare(value, oldState.facet(facet)) ? oldState.facet(facet) : value);
        }
      } else {
        for (let p of providers) {
          if (p.type == 0) {
            address[p.id] = staticValues.length << 1 | 1;
            staticValues.push(p.value);
          } else {
            address[p.id] = dynamicSlots.length << 1;
            dynamicSlots.push((a) => p.dynamicSlot(a));
          }
        }
        address[facet.id] = dynamicSlots.length << 1;
        dynamicSlots.push((a) => dynamicFacetSlot(a, facet, providers));
      }
    }
    let dynamic = dynamicSlots.map((f) => f(address));
    return new _Configuration(base2, newCompartments, dynamic, address, staticValues, facets);
  }
};
function flatten(extension, compartments, newCompartments) {
  let result = [[], [], [], [], []];
  let seen = /* @__PURE__ */ new Map();
  function inner(ext, prec2) {
    let known = seen.get(ext);
    if (known != null) {
      if (known <= prec2)
        return;
      let found = result[known].indexOf(ext);
      if (found > -1)
        result[known].splice(found, 1);
      if (ext instanceof CompartmentInstance)
        newCompartments.delete(ext.compartment);
    }
    seen.set(ext, prec2);
    if (Array.isArray(ext)) {
      for (let e of ext)
        inner(e, prec2);
    } else if (ext instanceof CompartmentInstance) {
      if (newCompartments.has(ext.compartment))
        throw new RangeError(`Duplicate use of compartment in extensions`);
      let content2 = compartments.get(ext.compartment) || ext.inner;
      newCompartments.set(ext.compartment, content2);
      inner(content2, prec2);
    } else if (ext instanceof PrecExtension) {
      inner(ext.inner, ext.prec);
    } else if (ext instanceof StateField) {
      result[prec2].push(ext);
      if (ext.provides)
        inner(ext.provides, prec2);
    } else if (ext instanceof FacetProvider) {
      result[prec2].push(ext);
      if (ext.facet.extensions)
        inner(ext.facet.extensions, Prec_.default);
    } else {
      let content2 = ext.extension;
      if (!content2)
        throw new Error(`Unrecognized extension value in extension set (${ext}). This sometimes happens because multiple instances of @codemirror/state are loaded, breaking instanceof checks.`);
      inner(content2, prec2);
    }
  }
  inner(extension, Prec_.default);
  return result.reduce((a, b) => a.concat(b));
}
function ensureAddr(state, addr) {
  if (addr & 1)
    return 2;
  let idx = addr >> 1;
  let status = state.status[idx];
  if (status == 4)
    throw new Error("Cyclic dependency between fields and/or facets");
  if (status & 2)
    return status;
  state.status[idx] = 4;
  let changed = state.computeSlot(state, state.config.dynamicSlots[idx]);
  return state.status[idx] = 2 | changed;
}
function getAddr(state, addr) {
  return addr & 1 ? state.config.staticValues[addr >> 1] : state.values[addr >> 1];
}
var languageData = /* @__PURE__ */ Facet.define();
var allowMultipleSelections = /* @__PURE__ */ Facet.define({
  combine: (values) => values.some((v) => v),
  static: true
});
var lineSeparator = /* @__PURE__ */ Facet.define({
  combine: (values) => values.length ? values[0] : void 0,
  static: true
});
var changeFilter = /* @__PURE__ */ Facet.define();
var transactionFilter = /* @__PURE__ */ Facet.define();
var transactionExtender = /* @__PURE__ */ Facet.define();
var readOnly = /* @__PURE__ */ Facet.define({
  combine: (values) => values.length ? values[0] : false
});
var Annotation = class {
  /**
  @internal
  */
  constructor(type, value) {
    this.type = type;
    this.value = value;
  }
  /**
  Define a new type of annotation.
  */
  static define() {
    return new AnnotationType();
  }
};
var AnnotationType = class {
  /**
  Create an instance of this annotation.
  */
  of(value) {
    return new Annotation(this, value);
  }
};
var StateEffectType = class {
  /**
  @internal
  */
  constructor(map) {
    this.map = map;
  }
  /**
  Create a [state effect](https://codemirror.net/6/docs/ref/#state.StateEffect) instance of this
  type.
  */
  of(value) {
    return new StateEffect(this, value);
  }
};
var StateEffect = class _StateEffect {
  /**
  @internal
  */
  constructor(type, value) {
    this.type = type;
    this.value = value;
  }
  /**
  Map this effect through a position mapping. Will return
  `undefined` when that ends up deleting the effect.
  */
  map(mapping) {
    let mapped = this.type.map(this.value, mapping);
    return mapped === void 0 ? void 0 : mapped == this.value ? this : new _StateEffect(this.type, mapped);
  }
  /**
  Tells you whether this effect object is of a given
  [type](https://codemirror.net/6/docs/ref/#state.StateEffectType).
  */
  is(type) {
    return this.type == type;
  }
  /**
  Define a new effect type. The type parameter indicates the type
  of values that his effect holds. It should be a type that
  doesn't include `undefined`, since that is used in
  [mapping](https://codemirror.net/6/docs/ref/#state.StateEffect.map) to indicate that an effect is
  removed.
  */
  static define(spec = {}) {
    return new StateEffectType(spec.map || ((v) => v));
  }
  /**
  Map an array of effects through a change set.
  */
  static mapEffects(effects, mapping) {
    if (!effects.length)
      return effects;
    let result = [];
    for (let effect of effects) {
      let mapped = effect.map(mapping);
      if (mapped)
        result.push(mapped);
    }
    return result;
  }
};
StateEffect.reconfigure = /* @__PURE__ */ StateEffect.define();
StateEffect.appendConfig = /* @__PURE__ */ StateEffect.define();
var Transaction = class _Transaction {
  constructor(startState, changes, selection, effects, annotations, scrollIntoView2) {
    this.startState = startState;
    this.changes = changes;
    this.selection = selection;
    this.effects = effects;
    this.annotations = annotations;
    this.scrollIntoView = scrollIntoView2;
    this._doc = null;
    this._state = null;
    if (selection)
      checkSelection(selection, changes.newLength);
    if (!annotations.some((a) => a.type == _Transaction.time))
      this.annotations = annotations.concat(_Transaction.time.of(Date.now()));
  }
  /**
  @internal
  */
  static create(startState, changes, selection, effects, annotations, scrollIntoView2) {
    return new _Transaction(startState, changes, selection, effects, annotations, scrollIntoView2);
  }
  /**
  The new document produced by the transaction. Contrary to
  [`.state`](https://codemirror.net/6/docs/ref/#state.Transaction.state)`.doc`, accessing this won't
  force the entire new state to be computed right away, so it is
  recommended that [transaction
  filters](https://codemirror.net/6/docs/ref/#state.EditorState^transactionFilter) use this getter
  when they need to look at the new document.
  */
  get newDoc() {
    return this._doc || (this._doc = this.changes.apply(this.startState.doc));
  }
  /**
  The new selection produced by the transaction. If
  [`this.selection`](https://codemirror.net/6/docs/ref/#state.Transaction.selection) is undefined,
  this will [map](https://codemirror.net/6/docs/ref/#state.EditorSelection.map) the start state's
  current selection through the changes made by the transaction.
  */
  get newSelection() {
    return this.selection || this.startState.selection.map(this.changes);
  }
  /**
  The new state created by the transaction. Computed on demand
  (but retained for subsequent access), so it is recommended not to
  access it in [transaction
  filters](https://codemirror.net/6/docs/ref/#state.EditorState^transactionFilter) when possible.
  */
  get state() {
    if (!this._state)
      this.startState.applyTransaction(this);
    return this._state;
  }
  /**
  Get the value of the given annotation type, if any.
  */
  annotation(type) {
    for (let ann of this.annotations)
      if (ann.type == type)
        return ann.value;
    return void 0;
  }
  /**
  Indicates whether the transaction changed the document.
  */
  get docChanged() {
    return !this.changes.empty;
  }
  /**
  Indicates whether this transaction reconfigures the state
  (through a [configuration compartment](https://codemirror.net/6/docs/ref/#state.Compartment) or
  with a top-level configuration
  [effect](https://codemirror.net/6/docs/ref/#state.StateEffect^reconfigure).
  */
  get reconfigured() {
    return this.startState.config != this.state.config;
  }
  /**
  Returns true if the transaction has a [user
  event](https://codemirror.net/6/docs/ref/#state.Transaction^userEvent) annotation that is equal to
  or more specific than `event`. For example, if the transaction
  has `"select.pointer"` as user event, `"select"` and
  `"select.pointer"` will match it.
  */
  isUserEvent(event) {
    let e = this.annotation(_Transaction.userEvent);
    return !!(e && (e == event || e.length > event.length && e.slice(0, event.length) == event && e[event.length] == "."));
  }
};
Transaction.time = /* @__PURE__ */ Annotation.define();
Transaction.userEvent = /* @__PURE__ */ Annotation.define();
Transaction.addToHistory = /* @__PURE__ */ Annotation.define();
Transaction.remote = /* @__PURE__ */ Annotation.define();
function joinRanges(a, b) {
  let result = [];
  for (let iA = 0, iB = 0; ; ) {
    let from, to;
    if (iA < a.length && (iB == b.length || b[iB] >= a[iA])) {
      from = a[iA++];
      to = a[iA++];
    } else if (iB < b.length) {
      from = b[iB++];
      to = b[iB++];
    } else
      return result;
    if (!result.length || result[result.length - 1] < from)
      result.push(from, to);
    else if (result[result.length - 1] < to)
      result[result.length - 1] = to;
  }
}
function mergeTransaction(a, b, sequential) {
  var _a2;
  let mapForA, mapForB, changes;
  if (sequential) {
    mapForA = b.changes;
    mapForB = ChangeSet.empty(b.changes.length);
    changes = a.changes.compose(b.changes);
  } else {
    mapForA = b.changes.map(a.changes);
    mapForB = a.changes.mapDesc(b.changes, true);
    changes = a.changes.compose(mapForA);
  }
  return {
    changes,
    selection: b.selection ? b.selection.map(mapForB) : (_a2 = a.selection) === null || _a2 === void 0 ? void 0 : _a2.map(mapForA),
    effects: StateEffect.mapEffects(a.effects, mapForA).concat(StateEffect.mapEffects(b.effects, mapForB)),
    annotations: a.annotations.length ? a.annotations.concat(b.annotations) : b.annotations,
    scrollIntoView: a.scrollIntoView || b.scrollIntoView
  };
}
function resolveTransactionInner(state, spec, docSize) {
  let sel = spec.selection, annotations = asArray(spec.annotations);
  if (spec.userEvent)
    annotations = annotations.concat(Transaction.userEvent.of(spec.userEvent));
  return {
    changes: spec.changes instanceof ChangeSet ? spec.changes : ChangeSet.of(spec.changes || [], docSize, state.facet(lineSeparator)),
    selection: sel && (sel instanceof EditorSelection ? sel : EditorSelection.single(sel.anchor, sel.head)),
    effects: asArray(spec.effects),
    annotations,
    scrollIntoView: !!spec.scrollIntoView
  };
}
function resolveTransaction(state, specs, filter) {
  let s2 = resolveTransactionInner(state, specs.length ? specs[0] : {}, state.doc.length);
  if (specs.length && specs[0].filter === false)
    filter = false;
  for (let i = 1; i < specs.length; i++) {
    if (specs[i].filter === false)
      filter = false;
    let seq = !!specs[i].sequential;
    s2 = mergeTransaction(s2, resolveTransactionInner(state, specs[i], seq ? s2.changes.newLength : state.doc.length), seq);
  }
  let tr = Transaction.create(state, s2.changes, s2.selection, s2.effects, s2.annotations, s2.scrollIntoView);
  return extendTransaction(filter ? filterTransaction(tr) : tr);
}
function filterTransaction(tr) {
  let state = tr.startState;
  let result = true;
  for (let filter of state.facet(changeFilter)) {
    let value = filter(tr);
    if (value === false) {
      result = false;
      break;
    }
    if (Array.isArray(value))
      result = result === true ? value : joinRanges(result, value);
  }
  if (result !== true) {
    let changes, back;
    if (result === false) {
      back = tr.changes.invertedDesc;
      changes = ChangeSet.empty(state.doc.length);
    } else {
      let filtered = tr.changes.filter(result);
      changes = filtered.changes;
      back = filtered.filtered.mapDesc(filtered.changes).invertedDesc;
    }
    tr = Transaction.create(state, changes, tr.selection && tr.selection.map(back), StateEffect.mapEffects(tr.effects, back), tr.annotations, tr.scrollIntoView);
  }
  let filters = state.facet(transactionFilter);
  for (let i = filters.length - 1; i >= 0; i--) {
    let filtered = filters[i](tr);
    if (filtered instanceof Transaction)
      tr = filtered;
    else if (Array.isArray(filtered) && filtered.length == 1 && filtered[0] instanceof Transaction)
      tr = filtered[0];
    else
      tr = resolveTransaction(state, asArray(filtered), false);
  }
  return tr;
}
function extendTransaction(tr) {
  let state = tr.startState, extenders = state.facet(transactionExtender), spec = tr;
  for (let i = extenders.length - 1; i >= 0; i--) {
    let extension = extenders[i](tr);
    if (extension && Object.keys(extension).length)
      spec = mergeTransaction(spec, resolveTransactionInner(state, extension, tr.changes.newLength), true);
  }
  return spec == tr ? tr : Transaction.create(state, tr.changes, tr.selection, spec.effects, spec.annotations, spec.scrollIntoView);
}
var none = [];
function asArray(value) {
  return value == null ? none : Array.isArray(value) ? value : [value];
}
var CharCategory = /* @__PURE__ */ function(CharCategory2) {
  CharCategory2[CharCategory2["Word"] = 0] = "Word";
  CharCategory2[CharCategory2["Space"] = 1] = "Space";
  CharCategory2[CharCategory2["Other"] = 2] = "Other";
  return CharCategory2;
}(CharCategory || (CharCategory = {}));
var nonASCIISingleCaseWordChar = /[\u00df\u0587\u0590-\u05f4\u0600-\u06ff\u3040-\u309f\u30a0-\u30ff\u3400-\u4db5\u4e00-\u9fcc\uac00-\ud7af]/;
var wordChar;
try {
  wordChar = /* @__PURE__ */ new RegExp("[\\p{Alphabetic}\\p{Number}_]", "u");
} catch (_) {
}
function hasWordChar(str) {
  if (wordChar)
    return wordChar.test(str);
  for (let i = 0; i < str.length; i++) {
    let ch = str[i];
    if (/\w/.test(ch) || ch > "\x80" && (ch.toUpperCase() != ch.toLowerCase() || nonASCIISingleCaseWordChar.test(ch)))
      return true;
  }
  return false;
}
function makeCategorizer(wordChars) {
  return (char) => {
    if (!/\S/.test(char))
      return CharCategory.Space;
    if (hasWordChar(char))
      return CharCategory.Word;
    for (let i = 0; i < wordChars.length; i++)
      if (char.indexOf(wordChars[i]) > -1)
        return CharCategory.Word;
    return CharCategory.Other;
  };
}
var EditorState = class _EditorState {
  constructor(config, doc2, selection, values, computeSlot, tr) {
    this.config = config;
    this.doc = doc2;
    this.selection = selection;
    this.values = values;
    this.status = config.statusTemplate.slice();
    this.computeSlot = computeSlot;
    if (tr)
      tr._state = this;
    for (let i = 0; i < this.config.dynamicSlots.length; i++)
      ensureAddr(this, i << 1);
    this.computeSlot = null;
  }
  field(field, require2 = true) {
    let addr = this.config.address[field.id];
    if (addr == null) {
      if (require2)
        throw new RangeError("Field is not present in this state");
      return void 0;
    }
    ensureAddr(this, addr);
    return getAddr(this, addr);
  }
  /**
  Create a [transaction](https://codemirror.net/6/docs/ref/#state.Transaction) that updates this
  state. Any number of [transaction specs](https://codemirror.net/6/docs/ref/#state.TransactionSpec)
  can be passed. Unless
  [`sequential`](https://codemirror.net/6/docs/ref/#state.TransactionSpec.sequential) is set, the
  [changes](https://codemirror.net/6/docs/ref/#state.TransactionSpec.changes) (if any) of each spec
  are assumed to start in the _current_ document (not the document
  produced by previous specs), and its
  [selection](https://codemirror.net/6/docs/ref/#state.TransactionSpec.selection) and
  [effects](https://codemirror.net/6/docs/ref/#state.TransactionSpec.effects) are assumed to refer
  to the document created by its _own_ changes. The resulting
  transaction contains the combined effect of all the different
  specs. For [selection](https://codemirror.net/6/docs/ref/#state.TransactionSpec.selection), later
  specs take precedence over earlier ones.
  */
  update(...specs) {
    return resolveTransaction(this, specs, true);
  }
  /**
  @internal
  */
  applyTransaction(tr) {
    let conf = this.config, { base: base2, compartments } = conf;
    for (let effect of tr.effects) {
      if (effect.is(Compartment.reconfigure)) {
        if (conf) {
          compartments = /* @__PURE__ */ new Map();
          conf.compartments.forEach((val, key) => compartments.set(key, val));
          conf = null;
        }
        compartments.set(effect.value.compartment, effect.value.extension);
      } else if (effect.is(StateEffect.reconfigure)) {
        conf = null;
        base2 = effect.value;
      } else if (effect.is(StateEffect.appendConfig)) {
        conf = null;
        base2 = asArray(base2).concat(effect.value);
      }
    }
    let startValues;
    if (!conf) {
      conf = Configuration.resolve(base2, compartments, this);
      let intermediateState = new _EditorState(conf, this.doc, this.selection, conf.dynamicSlots.map(() => null), (state, slot) => slot.reconfigure(state, this), null);
      startValues = intermediateState.values;
    } else {
      startValues = tr.startState.values.slice();
    }
    let selection = tr.startState.facet(allowMultipleSelections) ? tr.newSelection : tr.newSelection.asSingle();
    new _EditorState(conf, tr.newDoc, selection, startValues, (state, slot) => slot.update(state, tr), tr);
  }
  /**
  Create a [transaction spec](https://codemirror.net/6/docs/ref/#state.TransactionSpec) that
  replaces every selection range with the given content.
  */
  replaceSelection(text) {
    if (typeof text == "string")
      text = this.toText(text);
    return this.changeByRange((range) => ({
      changes: { from: range.from, to: range.to, insert: text },
      range: EditorSelection.cursor(range.from + text.length)
    }));
  }
  /**
  Create a set of changes and a new selection by running the given
  function for each range in the active selection. The function
  can return an optional set of changes (in the coordinate space
  of the start document), plus an updated range (in the coordinate
  space of the document produced by the call's own changes). This
  method will merge all the changes and ranges into a single
  changeset and selection, and return it as a [transaction
  spec](https://codemirror.net/6/docs/ref/#state.TransactionSpec), which can be passed to
  [`update`](https://codemirror.net/6/docs/ref/#state.EditorState.update).
  */
  changeByRange(f) {
    let sel = this.selection;
    let result1 = f(sel.ranges[0]);
    let changes = this.changes(result1.changes), ranges = [result1.range];
    let effects = asArray(result1.effects);
    for (let i = 1; i < sel.ranges.length; i++) {
      let result = f(sel.ranges[i]);
      let newChanges = this.changes(result.changes), newMapped = newChanges.map(changes);
      for (let j = 0; j < i; j++)
        ranges[j] = ranges[j].map(newMapped);
      let mapBy = changes.mapDesc(newChanges, true);
      ranges.push(result.range.map(mapBy));
      changes = changes.compose(newMapped);
      effects = StateEffect.mapEffects(effects, newMapped).concat(StateEffect.mapEffects(asArray(result.effects), mapBy));
    }
    return {
      changes,
      selection: EditorSelection.create(ranges, sel.mainIndex),
      effects
    };
  }
  /**
  Create a [change set](https://codemirror.net/6/docs/ref/#state.ChangeSet) from the given change
  description, taking the state's document length and line
  separator into account.
  */
  changes(spec = []) {
    if (spec instanceof ChangeSet)
      return spec;
    return ChangeSet.of(spec, this.doc.length, this.facet(_EditorState.lineSeparator));
  }
  /**
  Using the state's [line
  separator](https://codemirror.net/6/docs/ref/#state.EditorState^lineSeparator), create a
  [`Text`](https://codemirror.net/6/docs/ref/#state.Text) instance from the given string.
  */
  toText(string2) {
    return Text.of(string2.split(this.facet(_EditorState.lineSeparator) || DefaultSplit));
  }
  /**
  Return the given range of the document as a string.
  */
  sliceDoc(from = 0, to = this.doc.length) {
    return this.doc.sliceString(from, to, this.lineBreak);
  }
  /**
  Get the value of a state [facet](https://codemirror.net/6/docs/ref/#state.Facet).
  */
  facet(facet) {
    let addr = this.config.address[facet.id];
    if (addr == null)
      return facet.default;
    ensureAddr(this, addr);
    return getAddr(this, addr);
  }
  /**
  Convert this state to a JSON-serializable object. When custom
  fields should be serialized, you can pass them in as an object
  mapping property names (in the resulting object, which should
  not use `doc` or `selection`) to fields.
  */
  toJSON(fields) {
    let result = {
      doc: this.sliceDoc(),
      selection: this.selection.toJSON()
    };
    if (fields)
      for (let prop in fields) {
        let value = fields[prop];
        if (value instanceof StateField && this.config.address[value.id] != null)
          result[prop] = value.spec.toJSON(this.field(fields[prop]), this);
      }
    return result;
  }
  /**
  Deserialize a state from its JSON representation. When custom
  fields should be deserialized, pass the same object you passed
  to [`toJSON`](https://codemirror.net/6/docs/ref/#state.EditorState.toJSON) when serializing as
  third argument.
  */
  static fromJSON(json, config = {}, fields) {
    if (!json || typeof json.doc != "string")
      throw new RangeError("Invalid JSON representation for EditorState");
    let fieldInit = [];
    if (fields)
      for (let prop in fields) {
        if (Object.prototype.hasOwnProperty.call(json, prop)) {
          let field = fields[prop], value = json[prop];
          fieldInit.push(field.init((state) => field.spec.fromJSON(value, state)));
        }
      }
    return _EditorState.create({
      doc: json.doc,
      selection: EditorSelection.fromJSON(json.selection),
      extensions: config.extensions ? fieldInit.concat([config.extensions]) : fieldInit
    });
  }
  /**
  Create a new state. You'll usually only need this when
  initializing an editor—updated states are created by applying
  transactions.
  */
  static create(config = {}) {
    let configuration = Configuration.resolve(config.extensions || [], /* @__PURE__ */ new Map());
    let doc2 = config.doc instanceof Text ? config.doc : Text.of((config.doc || "").split(configuration.staticFacet(_EditorState.lineSeparator) || DefaultSplit));
    let selection = !config.selection ? EditorSelection.single(0) : config.selection instanceof EditorSelection ? config.selection : EditorSelection.single(config.selection.anchor, config.selection.head);
    checkSelection(selection, doc2.length);
    if (!configuration.staticFacet(allowMultipleSelections))
      selection = selection.asSingle();
    return new _EditorState(configuration, doc2, selection, configuration.dynamicSlots.map(() => null), (state, slot) => slot.create(state), null);
  }
  /**
  The size (in columns) of a tab in the document, determined by
  the [`tabSize`](https://codemirror.net/6/docs/ref/#state.EditorState^tabSize) facet.
  */
  get tabSize() {
    return this.facet(_EditorState.tabSize);
  }
  /**
  Get the proper [line-break](https://codemirror.net/6/docs/ref/#state.EditorState^lineSeparator)
  string for this state.
  */
  get lineBreak() {
    return this.facet(_EditorState.lineSeparator) || "\n";
  }
  /**
  Returns true when the editor is
  [configured](https://codemirror.net/6/docs/ref/#state.EditorState^readOnly) to be read-only.
  */
  get readOnly() {
    return this.facet(readOnly);
  }
  /**
  Look up a translation for the given phrase (via the
  [`phrases`](https://codemirror.net/6/docs/ref/#state.EditorState^phrases) facet), or return the
  original string if no translation is found.
  
  If additional arguments are passed, they will be inserted in
  place of markers like `$1` (for the first value) and `$2`, etc.
  A single `$` is equivalent to `$1`, and `$$` will produce a
  literal dollar sign.
  */
  phrase(phrase, ...insert2) {
    for (let map of this.facet(_EditorState.phrases))
      if (Object.prototype.hasOwnProperty.call(map, phrase)) {
        phrase = map[phrase];
        break;
      }
    if (insert2.length)
      phrase = phrase.replace(/\$(\$|\d*)/g, (m, i) => {
        if (i == "$")
          return "$";
        let n = +(i || 1);
        return !n || n > insert2.length ? m : insert2[n - 1];
      });
    return phrase;
  }
  /**
  Find the values for a given language data field, provided by the
  the [`languageData`](https://codemirror.net/6/docs/ref/#state.EditorState^languageData) facet.
  
  Examples of language data fields are...
  
  - [`"commentTokens"`](https://codemirror.net/6/docs/ref/#commands.CommentTokens) for specifying
    comment syntax.
  - [`"autocomplete"`](https://codemirror.net/6/docs/ref/#autocomplete.autocompletion^config.override)
    for providing language-specific completion sources.
  - [`"wordChars"`](https://codemirror.net/6/docs/ref/#state.EditorState.charCategorizer) for adding
    characters that should be considered part of words in this
    language.
  - [`"closeBrackets"`](https://codemirror.net/6/docs/ref/#autocomplete.CloseBracketConfig) controls
    bracket closing behavior.
  */
  languageDataAt(name2, pos, side = -1) {
    let values = [];
    for (let provider of this.facet(languageData)) {
      for (let result of provider(this, pos, side)) {
        if (Object.prototype.hasOwnProperty.call(result, name2))
          values.push(result[name2]);
      }
    }
    return values;
  }
  /**
  Return a function that can categorize strings (expected to
  represent a single [grapheme cluster](https://codemirror.net/6/docs/ref/#state.findClusterBreak))
  into one of:
  
   - Word (contains an alphanumeric character or a character
     explicitly listed in the local language's `"wordChars"`
     language data, which should be a string)
   - Space (contains only whitespace)
   - Other (anything else)
  */
  charCategorizer(at2) {
    return makeCategorizer(this.languageDataAt("wordChars", at2).join(""));
  }
  /**
  Find the word at the given position, meaning the range
  containing all [word](https://codemirror.net/6/docs/ref/#state.CharCategory.Word) characters
  around it. If no word characters are adjacent to the position,
  this returns null.
  */
  wordAt(pos) {
    let { text, from, length } = this.doc.lineAt(pos);
    let cat = this.charCategorizer(pos);
    let start = pos - from, end = pos - from;
    while (start > 0) {
      let prev = findClusterBreak(text, start, false);
      if (cat(text.slice(prev, start)) != CharCategory.Word)
        break;
      start = prev;
    }
    while (end < length) {
      let next = findClusterBreak(text, end);
      if (cat(text.slice(end, next)) != CharCategory.Word)
        break;
      end = next;
    }
    return start == end ? null : EditorSelection.range(start + from, end + from);
  }
};
EditorState.allowMultipleSelections = allowMultipleSelections;
EditorState.tabSize = /* @__PURE__ */ Facet.define({
  combine: (values) => values.length ? values[0] : 4
});
EditorState.lineSeparator = lineSeparator;
EditorState.readOnly = readOnly;
EditorState.phrases = /* @__PURE__ */ Facet.define({
  compare(a, b) {
    let kA = Object.keys(a), kB = Object.keys(b);
    return kA.length == kB.length && kA.every((k) => a[k] == b[k]);
  }
});
EditorState.languageData = languageData;
EditorState.changeFilter = changeFilter;
EditorState.transactionFilter = transactionFilter;
EditorState.transactionExtender = transactionExtender;
Compartment.reconfigure = /* @__PURE__ */ StateEffect.define();
function combineConfig(configs, defaults2, combine = {}) {
  let result = {};
  for (let config of configs)
    for (let key of Object.keys(config)) {
      let value = config[key], current = result[key];
      if (current === void 0)
        result[key] = value;
      else if (current === value || value === void 0) ;
      else if (Object.hasOwnProperty.call(combine, key))
        result[key] = combine[key](current, value);
      else
        throw new Error("Config merge conflict for field " + key);
    }
  for (let key in defaults2)
    if (result[key] === void 0)
      result[key] = defaults2[key];
  return result;
}
var RangeValue = class {
  /**
  Compare this value with another value. Used when comparing
  rangesets. The default implementation compares by identity.
  Unless you are only creating a fixed number of unique instances
  of your value type, it is a good idea to implement this
  properly.
  */
  eq(other) {
    return this == other;
  }
  /**
  Create a [range](https://codemirror.net/6/docs/ref/#state.Range) with this value.
  */
  range(from, to = from) {
    return Range.create(from, to, this);
  }
};
RangeValue.prototype.startSide = RangeValue.prototype.endSide = 0;
RangeValue.prototype.point = false;
RangeValue.prototype.mapMode = MapMode.TrackDel;
var Range = class _Range {
  constructor(from, to, value) {
    this.from = from;
    this.to = to;
    this.value = value;
  }
  /**
  @internal
  */
  static create(from, to, value) {
    return new _Range(from, to, value);
  }
};
function cmpRange(a, b) {
  return a.from - b.from || a.value.startSide - b.value.startSide;
}
var Chunk = class _Chunk {
  constructor(from, to, value, maxPoint) {
    this.from = from;
    this.to = to;
    this.value = value;
    this.maxPoint = maxPoint;
  }
  get length() {
    return this.to[this.to.length - 1];
  }
  // Find the index of the given position and side. Use the ranges'
  // `from` pos when `end == false`, `to` when `end == true`.
  findIndex(pos, side, end, startAt = 0) {
    let arr = end ? this.to : this.from;
    for (let lo = startAt, hi = arr.length; ; ) {
      if (lo == hi)
        return lo;
      let mid = lo + hi >> 1;
      let diff = arr[mid] - pos || (end ? this.value[mid].endSide : this.value[mid].startSide) - side;
      if (mid == lo)
        return diff >= 0 ? lo : hi;
      if (diff >= 0)
        hi = mid;
      else
        lo = mid + 1;
    }
  }
  between(offset, from, to, f) {
    for (let i = this.findIndex(from, -1e9, true), e = this.findIndex(to, 1e9, false, i); i < e; i++)
      if (f(this.from[i] + offset, this.to[i] + offset, this.value[i]) === false)
        return false;
  }
  map(offset, changes) {
    let value = [], from = [], to = [], newPos = -1, maxPoint = -1;
    for (let i = 0; i < this.value.length; i++) {
      let val = this.value[i], curFrom = this.from[i] + offset, curTo = this.to[i] + offset, newFrom, newTo;
      if (curFrom == curTo) {
        let mapped = changes.mapPos(curFrom, val.startSide, val.mapMode);
        if (mapped == null)
          continue;
        newFrom = newTo = mapped;
        if (val.startSide != val.endSide) {
          newTo = changes.mapPos(curFrom, val.endSide);
          if (newTo < newFrom)
            continue;
        }
      } else {
        newFrom = changes.mapPos(curFrom, val.startSide);
        newTo = changes.mapPos(curTo, val.endSide);
        if (newFrom > newTo || newFrom == newTo && val.startSide > 0 && val.endSide <= 0)
          continue;
      }
      if ((newTo - newFrom || val.endSide - val.startSide) < 0)
        continue;
      if (newPos < 0)
        newPos = newFrom;
      if (val.point)
        maxPoint = Math.max(maxPoint, newTo - newFrom);
      value.push(val);
      from.push(newFrom - newPos);
      to.push(newTo - newPos);
    }
    return { mapped: value.length ? new _Chunk(from, to, value, maxPoint) : null, pos: newPos };
  }
};
var RangeSet = class _RangeSet {
  constructor(chunkPos, chunk, nextLayer, maxPoint) {
    this.chunkPos = chunkPos;
    this.chunk = chunk;
    this.nextLayer = nextLayer;
    this.maxPoint = maxPoint;
  }
  /**
  @internal
  */
  static create(chunkPos, chunk, nextLayer, maxPoint) {
    return new _RangeSet(chunkPos, chunk, nextLayer, maxPoint);
  }
  /**
  @internal
  */
  get length() {
    let last = this.chunk.length - 1;
    return last < 0 ? 0 : Math.max(this.chunkEnd(last), this.nextLayer.length);
  }
  /**
  The number of ranges in the set.
  */
  get size() {
    if (this.isEmpty)
      return 0;
    let size = this.nextLayer.size;
    for (let chunk of this.chunk)
      size += chunk.value.length;
    return size;
  }
  /**
  @internal
  */
  chunkEnd(index) {
    return this.chunkPos[index] + this.chunk[index].length;
  }
  /**
  Update the range set, optionally adding new ranges or filtering
  out existing ones.
  
  (Note: The type parameter is just there as a kludge to work
  around TypeScript variance issues that prevented `RangeSet<X>`
  from being a subtype of `RangeSet<Y>` when `X` is a subtype of
  `Y`.)
  */
  update(updateSpec) {
    let { add = [], sort = false, filterFrom = 0, filterTo = this.length } = updateSpec;
    let filter = updateSpec.filter;
    if (add.length == 0 && !filter)
      return this;
    if (sort)
      add = add.slice().sort(cmpRange);
    if (this.isEmpty)
      return add.length ? _RangeSet.of(add) : this;
    let cur = new LayerCursor(this, null, -1).goto(0), i = 0, spill = [];
    let builder = new RangeSetBuilder();
    while (cur.value || i < add.length) {
      if (i < add.length && (cur.from - add[i].from || cur.startSide - add[i].value.startSide) >= 0) {
        let range = add[i++];
        if (!builder.addInner(range.from, range.to, range.value))
          spill.push(range);
      } else if (cur.rangeIndex == 1 && cur.chunkIndex < this.chunk.length && (i == add.length || this.chunkEnd(cur.chunkIndex) < add[i].from) && (!filter || filterFrom > this.chunkEnd(cur.chunkIndex) || filterTo < this.chunkPos[cur.chunkIndex]) && builder.addChunk(this.chunkPos[cur.chunkIndex], this.chunk[cur.chunkIndex])) {
        cur.nextChunk();
      } else {
        if (!filter || filterFrom > cur.to || filterTo < cur.from || filter(cur.from, cur.to, cur.value)) {
          if (!builder.addInner(cur.from, cur.to, cur.value))
            spill.push(Range.create(cur.from, cur.to, cur.value));
        }
        cur.next();
      }
    }
    return builder.finishInner(this.nextLayer.isEmpty && !spill.length ? _RangeSet.empty : this.nextLayer.update({ add: spill, filter, filterFrom, filterTo }));
  }
  /**
  Map this range set through a set of changes, return the new set.
  */
  map(changes) {
    if (changes.empty || this.isEmpty)
      return this;
    let chunks = [], chunkPos = [], maxPoint = -1;
    for (let i = 0; i < this.chunk.length; i++) {
      let start = this.chunkPos[i], chunk = this.chunk[i];
      let touch = changes.touchesRange(start, start + chunk.length);
      if (touch === false) {
        maxPoint = Math.max(maxPoint, chunk.maxPoint);
        chunks.push(chunk);
        chunkPos.push(changes.mapPos(start));
      } else if (touch === true) {
        let { mapped, pos } = chunk.map(start, changes);
        if (mapped) {
          maxPoint = Math.max(maxPoint, mapped.maxPoint);
          chunks.push(mapped);
          chunkPos.push(pos);
        }
      }
    }
    let next = this.nextLayer.map(changes);
    return chunks.length == 0 ? next : new _RangeSet(chunkPos, chunks, next || _RangeSet.empty, maxPoint);
  }
  /**
  Iterate over the ranges that touch the region `from` to `to`,
  calling `f` for each. There is no guarantee that the ranges will
  be reported in any specific order. When the callback returns
  `false`, iteration stops.
  */
  between(from, to, f) {
    if (this.isEmpty)
      return;
    for (let i = 0; i < this.chunk.length; i++) {
      let start = this.chunkPos[i], chunk = this.chunk[i];
      if (to >= start && from <= start + chunk.length && chunk.between(start, from - start, to - start, f) === false)
        return;
    }
    this.nextLayer.between(from, to, f);
  }
  /**
  Iterate over the ranges in this set, in order, including all
  ranges that end at or after `from`.
  */
  iter(from = 0) {
    return HeapCursor.from([this]).goto(from);
  }
  /**
  @internal
  */
  get isEmpty() {
    return this.nextLayer == this;
  }
  /**
  Iterate over the ranges in a collection of sets, in order,
  starting from `from`.
  */
  static iter(sets, from = 0) {
    return HeapCursor.from(sets).goto(from);
  }
  /**
  Iterate over two groups of sets, calling methods on `comparator`
  to notify it of possible differences.
  */
  static compare(oldSets, newSets, textDiff, comparator, minPointSize = -1) {
    let a = oldSets.filter((set) => set.maxPoint > 0 || !set.isEmpty && set.maxPoint >= minPointSize);
    let b = newSets.filter((set) => set.maxPoint > 0 || !set.isEmpty && set.maxPoint >= minPointSize);
    let sharedChunks = findSharedChunks(a, b, textDiff);
    let sideA = new SpanCursor(a, sharedChunks, minPointSize);
    let sideB = new SpanCursor(b, sharedChunks, minPointSize);
    textDiff.iterGaps((fromA, fromB, length) => compare(sideA, fromA, sideB, fromB, length, comparator));
    if (textDiff.empty && textDiff.length == 0)
      compare(sideA, 0, sideB, 0, 0, comparator);
  }
  /**
  Compare the contents of two groups of range sets, returning true
  if they are equivalent in the given range.
  */
  static eq(oldSets, newSets, from = 0, to) {
    if (to == null)
      to = 1e9 - 1;
    let a = oldSets.filter((set) => !set.isEmpty && newSets.indexOf(set) < 0);
    let b = newSets.filter((set) => !set.isEmpty && oldSets.indexOf(set) < 0);
    if (a.length != b.length)
      return false;
    if (!a.length)
      return true;
    let sharedChunks = findSharedChunks(a, b);
    let sideA = new SpanCursor(a, sharedChunks, 0).goto(from), sideB = new SpanCursor(b, sharedChunks, 0).goto(from);
    for (; ; ) {
      if (sideA.to != sideB.to || !sameValues(sideA.active, sideB.active) || sideA.point && (!sideB.point || !sideA.point.eq(sideB.point)))
        return false;
      if (sideA.to > to)
        return true;
      sideA.next();
      sideB.next();
    }
  }
  /**
  Iterate over a group of range sets at the same time, notifying
  the iterator about the ranges covering every given piece of
  content. Returns the open count (see
  [`SpanIterator.span`](https://codemirror.net/6/docs/ref/#state.SpanIterator.span)) at the end
  of the iteration.
  */
  static spans(sets, from, to, iterator, minPointSize = -1) {
    let cursor = new SpanCursor(sets, null, minPointSize).goto(from), pos = from;
    let openRanges = cursor.openStart;
    for (; ; ) {
      let curTo = Math.min(cursor.to, to);
      if (cursor.point) {
        let active = cursor.activeForPoint(cursor.to);
        let openCount = cursor.pointFrom < from ? active.length + 1 : cursor.point.startSide < 0 ? active.length : Math.min(active.length, openRanges);
        iterator.point(pos, curTo, cursor.point, active, openCount, cursor.pointRank);
        openRanges = Math.min(cursor.openEnd(curTo), active.length);
      } else if (curTo > pos) {
        iterator.span(pos, curTo, cursor.active, openRanges);
        openRanges = cursor.openEnd(curTo);
      }
      if (cursor.to > to)
        return openRanges + (cursor.point && cursor.to > to ? 1 : 0);
      pos = cursor.to;
      cursor.next();
    }
  }
  /**
  Create a range set for the given range or array of ranges. By
  default, this expects the ranges to be _sorted_ (by start
  position and, if two start at the same position,
  `value.startSide`). You can pass `true` as second argument to
  cause the method to sort them.
  */
  static of(ranges, sort = false) {
    let build = new RangeSetBuilder();
    for (let range of ranges instanceof Range ? [ranges] : sort ? lazySort(ranges) : ranges)
      build.add(range.from, range.to, range.value);
    return build.finish();
  }
  /**
  Join an array of range sets into a single set.
  */
  static join(sets) {
    if (!sets.length)
      return _RangeSet.empty;
    let result = sets[sets.length - 1];
    for (let i = sets.length - 2; i >= 0; i--) {
      for (let layer = sets[i]; layer != _RangeSet.empty; layer = layer.nextLayer)
        result = new _RangeSet(layer.chunkPos, layer.chunk, result, Math.max(layer.maxPoint, result.maxPoint));
    }
    return result;
  }
};
RangeSet.empty = /* @__PURE__ */ new RangeSet([], [], null, -1);
function lazySort(ranges) {
  if (ranges.length > 1)
    for (let prev = ranges[0], i = 1; i < ranges.length; i++) {
      let cur = ranges[i];
      if (cmpRange(prev, cur) > 0)
        return ranges.slice().sort(cmpRange);
      prev = cur;
    }
  return ranges;
}
RangeSet.empty.nextLayer = RangeSet.empty;
var RangeSetBuilder = class _RangeSetBuilder {
  finishChunk(newArrays) {
    this.chunks.push(new Chunk(this.from, this.to, this.value, this.maxPoint));
    this.chunkPos.push(this.chunkStart);
    this.chunkStart = -1;
    this.setMaxPoint = Math.max(this.setMaxPoint, this.maxPoint);
    this.maxPoint = -1;
    if (newArrays) {
      this.from = [];
      this.to = [];
      this.value = [];
    }
  }
  /**
  Create an empty builder.
  */
  constructor() {
    this.chunks = [];
    this.chunkPos = [];
    this.chunkStart = -1;
    this.last = null;
    this.lastFrom = -1e9;
    this.lastTo = -1e9;
    this.from = [];
    this.to = [];
    this.value = [];
    this.maxPoint = -1;
    this.setMaxPoint = -1;
    this.nextLayer = null;
  }
  /**
  Add a range. Ranges should be added in sorted (by `from` and
  `value.startSide`) order.
  */
  add(from, to, value) {
    if (!this.addInner(from, to, value))
      (this.nextLayer || (this.nextLayer = new _RangeSetBuilder())).add(from, to, value);
  }
  /**
  @internal
  */
  addInner(from, to, value) {
    let diff = from - this.lastTo || value.startSide - this.last.endSide;
    if (diff <= 0 && (from - this.lastFrom || value.startSide - this.last.startSide) < 0)
      throw new Error("Ranges must be added sorted by `from` position and `startSide`");
    if (diff < 0)
      return false;
    if (this.from.length == 250)
      this.finishChunk(true);
    if (this.chunkStart < 0)
      this.chunkStart = from;
    this.from.push(from - this.chunkStart);
    this.to.push(to - this.chunkStart);
    this.last = value;
    this.lastFrom = from;
    this.lastTo = to;
    this.value.push(value);
    if (value.point)
      this.maxPoint = Math.max(this.maxPoint, to - from);
    return true;
  }
  /**
  @internal
  */
  addChunk(from, chunk) {
    if ((from - this.lastTo || chunk.value[0].startSide - this.last.endSide) < 0)
      return false;
    if (this.from.length)
      this.finishChunk(true);
    this.setMaxPoint = Math.max(this.setMaxPoint, chunk.maxPoint);
    this.chunks.push(chunk);
    this.chunkPos.push(from);
    let last = chunk.value.length - 1;
    this.last = chunk.value[last];
    this.lastFrom = chunk.from[last] + from;
    this.lastTo = chunk.to[last] + from;
    return true;
  }
  /**
  Finish the range set. Returns the new set. The builder can't be
  used anymore after this has been called.
  */
  finish() {
    return this.finishInner(RangeSet.empty);
  }
  /**
  @internal
  */
  finishInner(next) {
    if (this.from.length)
      this.finishChunk(false);
    if (this.chunks.length == 0)
      return next;
    let result = RangeSet.create(this.chunkPos, this.chunks, this.nextLayer ? this.nextLayer.finishInner(next) : next, this.setMaxPoint);
    this.from = null;
    return result;
  }
};
function findSharedChunks(a, b, textDiff) {
  let inA = /* @__PURE__ */ new Map();
  for (let set of a)
    for (let i = 0; i < set.chunk.length; i++)
      if (set.chunk[i].maxPoint <= 0)
        inA.set(set.chunk[i], set.chunkPos[i]);
  let shared = /* @__PURE__ */ new Set();
  for (let set of b)
    for (let i = 0; i < set.chunk.length; i++) {
      let known = inA.get(set.chunk[i]);
      if (known != null && (textDiff ? textDiff.mapPos(known) : known) == set.chunkPos[i] && !(textDiff === null || textDiff === void 0 ? void 0 : textDiff.touchesRange(known, known + set.chunk[i].length)))
        shared.add(set.chunk[i]);
    }
  return shared;
}
var LayerCursor = class {
  constructor(layer, skip, minPoint, rank = 0) {
    this.layer = layer;
    this.skip = skip;
    this.minPoint = minPoint;
    this.rank = rank;
  }
  get startSide() {
    return this.value ? this.value.startSide : 0;
  }
  get endSide() {
    return this.value ? this.value.endSide : 0;
  }
  goto(pos, side = -1e9) {
    this.chunkIndex = this.rangeIndex = 0;
    this.gotoInner(pos, side, false);
    return this;
  }
  gotoInner(pos, side, forward) {
    while (this.chunkIndex < this.layer.chunk.length) {
      let next = this.layer.chunk[this.chunkIndex];
      if (!(this.skip && this.skip.has(next) || this.layer.chunkEnd(this.chunkIndex) < pos || next.maxPoint < this.minPoint))
        break;
      this.chunkIndex++;
      forward = false;
    }
    if (this.chunkIndex < this.layer.chunk.length) {
      let rangeIndex = this.layer.chunk[this.chunkIndex].findIndex(pos - this.layer.chunkPos[this.chunkIndex], side, true);
      if (!forward || this.rangeIndex < rangeIndex)
        this.setRangeIndex(rangeIndex);
    }
    this.next();
  }
  forward(pos, side) {
    if ((this.to - pos || this.endSide - side) < 0)
      this.gotoInner(pos, side, true);
  }
  next() {
    for (; ; ) {
      if (this.chunkIndex == this.layer.chunk.length) {
        this.from = this.to = 1e9;
        this.value = null;
        break;
      } else {
        let chunkPos = this.layer.chunkPos[this.chunkIndex], chunk = this.layer.chunk[this.chunkIndex];
        let from = chunkPos + chunk.from[this.rangeIndex];
        this.from = from;
        this.to = chunkPos + chunk.to[this.rangeIndex];
        this.value = chunk.value[this.rangeIndex];
        this.setRangeIndex(this.rangeIndex + 1);
        if (this.minPoint < 0 || this.value.point && this.to - this.from >= this.minPoint)
          break;
      }
    }
  }
  setRangeIndex(index) {
    if (index == this.layer.chunk[this.chunkIndex].value.length) {
      this.chunkIndex++;
      if (this.skip) {
        while (this.chunkIndex < this.layer.chunk.length && this.skip.has(this.layer.chunk[this.chunkIndex]))
          this.chunkIndex++;
      }
      this.rangeIndex = 0;
    } else {
      this.rangeIndex = index;
    }
  }
  nextChunk() {
    this.chunkIndex++;
    this.rangeIndex = 0;
    this.next();
  }
  compare(other) {
    return this.from - other.from || this.startSide - other.startSide || this.rank - other.rank || this.to - other.to || this.endSide - other.endSide;
  }
};
var HeapCursor = class _HeapCursor {
  constructor(heap) {
    this.heap = heap;
  }
  static from(sets, skip = null, minPoint = -1) {
    let heap = [];
    for (let i = 0; i < sets.length; i++) {
      for (let cur = sets[i]; !cur.isEmpty; cur = cur.nextLayer) {
        if (cur.maxPoint >= minPoint)
          heap.push(new LayerCursor(cur, skip, minPoint, i));
      }
    }
    return heap.length == 1 ? heap[0] : new _HeapCursor(heap);
  }
  get startSide() {
    return this.value ? this.value.startSide : 0;
  }
  goto(pos, side = -1e9) {
    for (let cur of this.heap)
      cur.goto(pos, side);
    for (let i = this.heap.length >> 1; i >= 0; i--)
      heapBubble(this.heap, i);
    this.next();
    return this;
  }
  forward(pos, side) {
    for (let cur of this.heap)
      cur.forward(pos, side);
    for (let i = this.heap.length >> 1; i >= 0; i--)
      heapBubble(this.heap, i);
    if ((this.to - pos || this.value.endSide - side) < 0)
      this.next();
  }
  next() {
    if (this.heap.length == 0) {
      this.from = this.to = 1e9;
      this.value = null;
      this.rank = -1;
    } else {
      let top2 = this.heap[0];
      this.from = top2.from;
      this.to = top2.to;
      this.value = top2.value;
      this.rank = top2.rank;
      if (top2.value)
        top2.next();
      heapBubble(this.heap, 0);
    }
  }
};
function heapBubble(heap, index) {
  for (let cur = heap[index]; ; ) {
    let childIndex = (index << 1) + 1;
    if (childIndex >= heap.length)
      break;
    let child = heap[childIndex];
    if (childIndex + 1 < heap.length && child.compare(heap[childIndex + 1]) >= 0) {
      child = heap[childIndex + 1];
      childIndex++;
    }
    if (cur.compare(child) < 0)
      break;
    heap[childIndex] = cur;
    heap[index] = child;
    index = childIndex;
  }
}
var SpanCursor = class {
  constructor(sets, skip, minPoint) {
    this.minPoint = minPoint;
    this.active = [];
    this.activeTo = [];
    this.activeRank = [];
    this.minActive = -1;
    this.point = null;
    this.pointFrom = 0;
    this.pointRank = 0;
    this.to = -1e9;
    this.endSide = 0;
    this.openStart = -1;
    this.cursor = HeapCursor.from(sets, skip, minPoint);
  }
  goto(pos, side = -1e9) {
    this.cursor.goto(pos, side);
    this.active.length = this.activeTo.length = this.activeRank.length = 0;
    this.minActive = -1;
    this.to = pos;
    this.endSide = side;
    this.openStart = -1;
    this.next();
    return this;
  }
  forward(pos, side) {
    while (this.minActive > -1 && (this.activeTo[this.minActive] - pos || this.active[this.minActive].endSide - side) < 0)
      this.removeActive(this.minActive);
    this.cursor.forward(pos, side);
  }
  removeActive(index) {
    remove(this.active, index);
    remove(this.activeTo, index);
    remove(this.activeRank, index);
    this.minActive = findMinIndex(this.active, this.activeTo);
  }
  addActive(trackOpen) {
    let i = 0, { value, to, rank } = this.cursor;
    while (i < this.activeRank.length && (rank - this.activeRank[i] || to - this.activeTo[i]) > 0)
      i++;
    insert(this.active, i, value);
    insert(this.activeTo, i, to);
    insert(this.activeRank, i, rank);
    if (trackOpen)
      insert(trackOpen, i, this.cursor.from);
    this.minActive = findMinIndex(this.active, this.activeTo);
  }
  // After calling this, if `this.point` != null, the next range is a
  // point. Otherwise, it's a regular range, covered by `this.active`.
  next() {
    let from = this.to, wasPoint = this.point;
    this.point = null;
    let trackOpen = this.openStart < 0 ? [] : null;
    for (; ; ) {
      let a = this.minActive;
      if (a > -1 && (this.activeTo[a] - this.cursor.from || this.active[a].endSide - this.cursor.startSide) < 0) {
        if (this.activeTo[a] > from) {
          this.to = this.activeTo[a];
          this.endSide = this.active[a].endSide;
          break;
        }
        this.removeActive(a);
        if (trackOpen)
          remove(trackOpen, a);
      } else if (!this.cursor.value) {
        this.to = this.endSide = 1e9;
        break;
      } else if (this.cursor.from > from) {
        this.to = this.cursor.from;
        this.endSide = this.cursor.startSide;
        break;
      } else {
        let nextVal = this.cursor.value;
        if (!nextVal.point) {
          this.addActive(trackOpen);
          this.cursor.next();
        } else if (wasPoint && this.cursor.to == this.to && this.cursor.from < this.cursor.to) {
          this.cursor.next();
        } else {
          this.point = nextVal;
          this.pointFrom = this.cursor.from;
          this.pointRank = this.cursor.rank;
          this.to = this.cursor.to;
          this.endSide = nextVal.endSide;
          this.cursor.next();
          this.forward(this.to, this.endSide);
          break;
        }
      }
    }
    if (trackOpen) {
      this.openStart = 0;
      for (let i = trackOpen.length - 1; i >= 0 && trackOpen[i] < from; i--)
        this.openStart++;
    }
  }
  activeForPoint(to) {
    if (!this.active.length)
      return this.active;
    let active = [];
    for (let i = this.active.length - 1; i >= 0; i--) {
      if (this.activeRank[i] < this.pointRank)
        break;
      if (this.activeTo[i] > to || this.activeTo[i] == to && this.active[i].endSide >= this.point.endSide)
        active.push(this.active[i]);
    }
    return active.reverse();
  }
  openEnd(to) {
    let open = 0;
    for (let i = this.activeTo.length - 1; i >= 0 && this.activeTo[i] > to; i--)
      open++;
    return open;
  }
};
function compare(a, startA, b, startB, length, comparator) {
  a.goto(startA);
  b.goto(startB);
  let endB = startB + length;
  let pos = startB, dPos = startB - startA;
  for (; ; ) {
    let diff = a.to + dPos - b.to || a.endSide - b.endSide;
    let end = diff < 0 ? a.to + dPos : b.to, clipEnd = Math.min(end, endB);
    if (a.point || b.point) {
      if (!(a.point && b.point && (a.point == b.point || a.point.eq(b.point)) && sameValues(a.activeForPoint(a.to), b.activeForPoint(b.to))))
        comparator.comparePoint(pos, clipEnd, a.point, b.point);
    } else {
      if (clipEnd > pos && !sameValues(a.active, b.active))
        comparator.compareRange(pos, clipEnd, a.active, b.active);
    }
    if (end > endB)
      break;
    pos = end;
    if (diff <= 0)
      a.next();
    if (diff >= 0)
      b.next();
  }
}
function sameValues(a, b) {
  if (a.length != b.length)
    return false;
  for (let i = 0; i < a.length; i++)
    if (a[i] != b[i] && !a[i].eq(b[i]))
      return false;
  return true;
}
function remove(array, index) {
  for (let i = index, e = array.length - 1; i < e; i++)
    array[i] = array[i + 1];
  array.pop();
}
function insert(array, index, value) {
  for (let i = array.length - 1; i >= index; i--)
    array[i + 1] = array[i];
  array[index] = value;
}
function findMinIndex(value, array) {
  let found = -1, foundPos = 1e9;
  for (let i = 0; i < array.length; i++)
    if ((array[i] - foundPos || value[i].endSide - value[found].endSide) < 0) {
      found = i;
      foundPos = array[i];
    }
  return found;
}
function countColumn(string2, tabSize, to = string2.length) {
  let n = 0;
  for (let i = 0; i < to; ) {
    if (string2.charCodeAt(i) == 9) {
      n += tabSize - n % tabSize;
      i++;
    } else {
      n++;
      i = findClusterBreak(string2, i);
    }
  }
  return n;
}
function findColumn(string2, col, tabSize, strict) {
  for (let i = 0, n = 0; ; ) {
    if (n >= col)
      return i;
    if (i == string2.length)
      break;
    n += string2.charCodeAt(i) == 9 ? tabSize - n % tabSize : 1;
    i = findClusterBreak(string2, i);
  }
  return strict === true ? -1 : string2.length;
}

// node_modules/style-mod/src/style-mod.js
var C = "\u037C";
var COUNT = typeof Symbol == "undefined" ? "__" + C : Symbol.for(C);
var SET = typeof Symbol == "undefined" ? "__styleSet" + Math.floor(Math.random() * 1e8) : Symbol("styleSet");
var top = typeof globalThis != "undefined" ? globalThis : typeof window != "undefined" ? window : {};
var StyleModule = class {
  // :: (Object<Style>, ?{finish: ?(string) → string})
  // Create a style module from the given spec.
  //
  // When `finish` is given, it is called on regular (non-`@`)
  // selectors (after `&` expansion) to compute the final selector.
  constructor(spec, options) {
    this.rules = [];
    let { finish } = options || {};
    function render(selectors, spec2, target, isKeyframes) {
      let local = [], isAt = /^@(\w+)\b/.exec(selectors[0]), keyframes = isAt && isAt[1] == "keyframes";
      if (isAt && spec2 == null) return target.push(selectors[0] + ";");
      for (let prop in spec2) {
        let value = spec2[prop];
        if (/&/.test(prop)) {
          render(
            prop.split(/,\s*/).map((part) => selectors.map((sel) => part.replace(/&/, sel))).reduce((a, b) => a.concat(b)),
            value,
            target
          );
        } else if (value && typeof value == "object") {
          if (!isAt) throw new RangeError("The value of a property (" + prop + ") should be a primitive value.");
          render(splitSelector(prop), value, local, keyframes);
        } else if (value != null) {
          if (!/^--/.test(prop)) prop = prop.replace(/_.*/, "").replace(/[A-Z]/g, (l) => "-" + l.toLowerCase());
          local.push(prop + ": " + value + ";");
        }
      }
      if (local.length || keyframes) {
        target.push((finish && !isAt && !isKeyframes ? selectors.map(finish) : selectors).join(", ") + " {" + local.join(" ") + "}");
      }
    }
    for (let prop in spec) render(splitSelector(prop), spec[prop], this.rules);
  }
  // :: () → string
  // Returns a string containing the module's CSS rules.
  getRules() {
    return this.rules.join("\n");
  }
  // :: () → string
  // Generate a new unique CSS class name.
  static newName() {
    let id = top[COUNT] || 1;
    top[COUNT] = id + 1;
    return C + id.toString(36);
  }
  // :: (union<Document, ShadowRoot>, union<[StyleModule], StyleModule>, ?{nonce: ?string})
  //
  // Mount the given set of modules in the given DOM root, which ensures
  // that the CSS rules defined by the module are available in that
  // context.
  //
  // Rules are only added to the document once per root.
  //
  // Rule order will follow the order of the modules, so that rules from
  // modules later in the array take precedence of those from earlier
  // modules. If you call this function multiple times for the same root
  // in a way that changes the order of already mounted modules, the old
  // order will be changed.
  //
  // If a Content Security Policy nonce is provided, it is added to
  // the `<style>` tag generated by the library.
  static mount(root2, modules, options) {
    let set = root2[SET], nonce = options && options.nonce;
    if (!set) set = new StyleSet(root2, nonce);
    else if (nonce) set.setNonce(nonce);
    set.mount(Array.isArray(modules) ? modules : [modules], root2);
  }
};
function splitSelector(selector) {
  if (/^@/.test(selector)) return [selector];
  let result = [], depth = 0, inStr = null, lastNonSpace = 0, cut = 0;
  for (let i = 0; i < selector.length; i++) {
    let next = selector[i];
    if (next == "\\") {
      i++;
    } else if (next == '"' || next == "'") {
      if (next == inStr) inStr = false;
      else if (!inStr) inStr = next;
    } else if ((next == "[" || next == "(") && !inStr) {
      depth++;
    } else if ((next == "]" || next == ")") && !inStr) {
      depth--;
    } else if (next == "," && !depth && !inStr) {
      result.push(selector.slice(cut, lastNonSpace));
      cut = i + 1;
    }
    if (/\S/.test(next)) lastNonSpace = i + 1;
    else if (i == cut) cut++;
  }
  result.push(selector.slice(cut, lastNonSpace));
  return result;
}
var adoptedSet = /* @__PURE__ */ new Map();
var StyleSet = class {
  constructor(root2, nonce) {
    let doc2 = root2.ownerDocument || root2, win = doc2.defaultView;
    if (!root2.head && root2.adoptedStyleSheets && win.CSSStyleSheet) {
      let adopted = adoptedSet.get(doc2);
      if (adopted) return root2[SET] = adopted;
      this.sheet = new win.CSSStyleSheet();
      adoptedSet.set(doc2, this);
    } else {
      this.styleTag = doc2.createElement("style");
      if (nonce) this.styleTag.setAttribute("nonce", nonce);
    }
    this.modules = [];
    root2[SET] = this;
  }
  mount(modules, root2) {
    let sheet = this.sheet;
    let pos = 0, j = 0;
    let changed = false;
    for (let i = 0; i < modules.length; i++) {
      let mod = modules[i], index = this.modules.indexOf(mod);
      if (index < j && index > -1) {
        this.modules.splice(index, 1);
        changed = true;
        j--;
        index = -1;
      }
      if (index == -1) {
        this.modules.splice(j++, 0, mod);
        changed = true;
        if (sheet) for (let k = 0; k < mod.rules.length; k++)
          sheet.insertRule(mod.rules[k], pos++);
      } else {
        while (j < index) pos += this.modules[j++].rules.length;
        pos += mod.rules.length;
        j++;
      }
    }
    if (sheet) {
      if (root2.adoptedStyleSheets.indexOf(this.sheet) < 0)
        root2.adoptedStyleSheets = [this.sheet, ...root2.adoptedStyleSheets];
    } else {
      if (changed) {
        let text = "";
        for (let i = 0; i < this.modules.length; i++)
          text += this.modules[i].getRules() + "\n";
        this.styleTag.textContent = text;
      }
      let target = root2.head || root2;
      if (this.styleTag.parentNode != target)
        target.insertBefore(this.styleTag, target.firstChild);
    }
  }
  setNonce(nonce) {
    if (this.styleTag && this.styleTag.getAttribute("nonce") != nonce)
      this.styleTag.setAttribute("nonce", nonce);
  }
};

// node_modules/w3c-keyname/index.js
var base = {
  8: "Backspace",
  9: "Tab",
  10: "Enter",
  12: "NumLock",
  13: "Enter",
  16: "Shift",
  17: "Control",
  18: "Alt",
  20: "CapsLock",
  27: "Escape",
  32: " ",
  33: "PageUp",
  34: "PageDown",
  35: "End",
  36: "Home",
  37: "ArrowLeft",
  38: "ArrowUp",
  39: "ArrowRight",
  40: "ArrowDown",
  44: "PrintScreen",
  45: "Insert",
  46: "Delete",
  59: ";",
  61: "=",
  91: "Meta",
  92: "Meta",
  106: "*",
  107: "+",
  108: ",",
  109: "-",
  110: ".",
  111: "/",
  144: "NumLock",
  145: "ScrollLock",
  160: "Shift",
  161: "Shift",
  162: "Control",
  163: "Control",
  164: "Alt",
  165: "Alt",
  173: "-",
  186: ";",
  187: "=",
  188: ",",
  189: "-",
  190: ".",
  191: "/",
  192: "`",
  219: "[",
  220: "\\",
  221: "]",
  222: "'"
};
var shift = {
  48: ")",
  49: "!",
  50: "@",
  51: "#",
  52: "$",
  53: "%",
  54: "^",
  55: "&",
  56: "*",
  57: "(",
  59: ":",
  61: "+",
  173: "_",
  186: ":",
  187: "+",
  188: "<",
  189: "_",
  190: ">",
  191: "?",
  192: "~",
  219: "{",
  220: "|",
  221: "}",
  222: '"'
};
var mac = typeof navigator != "undefined" && /Mac/.test(navigator.platform);
var ie = typeof navigator != "undefined" && /MSIE \d|Trident\/(?:[7-9]|\d{2,})\..*rv:(\d+)/.exec(navigator.userAgent);
for (i = 0; i < 10; i++) base[48 + i] = base[96 + i] = String(i);
var i;
for (i = 1; i <= 24; i++) base[i + 111] = "F" + i;
var i;
for (i = 65; i <= 90; i++) {
  base[i] = String.fromCharCode(i + 32);
  shift[i] = String.fromCharCode(i);
}
var i;
for (code in base) if (!shift.hasOwnProperty(code)) shift[code] = base[code];
var code;
function keyName(event) {
  var ignoreKey = mac && event.metaKey && event.shiftKey && !event.ctrlKey && !event.altKey || ie && event.shiftKey && event.key && event.key.length == 1 || event.key == "Unidentified";
  var name2 = !ignoreKey && event.key || (event.shiftKey ? shift : base)[event.keyCode] || event.key || "Unidentified";
  if (name2 == "Esc") name2 = "Escape";
  if (name2 == "Del") name2 = "Delete";
  if (name2 == "Left") name2 = "ArrowLeft";
  if (name2 == "Up") name2 = "ArrowUp";
  if (name2 == "Right") name2 = "ArrowRight";
  if (name2 == "Down") name2 = "ArrowDown";
  return name2;
}

// node_modules/@codemirror/view/dist/index.js
function getSelection(root2) {
  let target;
  if (root2.nodeType == 11) {
    target = root2.getSelection ? root2 : root2.ownerDocument;
  } else {
    target = root2;
  }
  return target.getSelection();
}
function contains(dom, node) {
  return node ? dom == node || dom.contains(node.nodeType != 1 ? node.parentNode : node) : false;
}
function deepActiveElement(doc2) {
  let elt = doc2.activeElement;
  while (elt && elt.shadowRoot)
    elt = elt.shadowRoot.activeElement;
  return elt;
}
function hasSelection(dom, selection) {
  if (!selection.anchorNode)
    return false;
  try {
    return contains(dom, selection.anchorNode);
  } catch (_) {
    return false;
  }
}
function clientRectsFor(dom) {
  if (dom.nodeType == 3)
    return textRange(dom, 0, dom.nodeValue.length).getClientRects();
  else if (dom.nodeType == 1)
    return dom.getClientRects();
  else
    return [];
}
function isEquivalentPosition(node, off, targetNode, targetOff) {
  return targetNode ? scanFor(node, off, targetNode, targetOff, -1) || scanFor(node, off, targetNode, targetOff, 1) : false;
}
function domIndex(node) {
  for (var index = 0; ; index++) {
    node = node.previousSibling;
    if (!node)
      return index;
  }
}
function isBlockElement(node) {
  return node.nodeType == 1 && /^(DIV|P|LI|UL|OL|BLOCKQUOTE|DD|DT|H\d|SECTION|PRE)$/.test(node.nodeName);
}
function scanFor(node, off, targetNode, targetOff, dir) {
  for (; ; ) {
    if (node == targetNode && off == targetOff)
      return true;
    if (off == (dir < 0 ? 0 : maxOffset(node))) {
      if (node.nodeName == "DIV")
        return false;
      let parent = node.parentNode;
      if (!parent || parent.nodeType != 1)
        return false;
      off = domIndex(node) + (dir < 0 ? 0 : 1);
      node = parent;
    } else if (node.nodeType == 1) {
      node = node.childNodes[off + (dir < 0 ? -1 : 0)];
      if (node.nodeType == 1 && node.contentEditable == "false")
        return false;
      off = dir < 0 ? maxOffset(node) : 0;
    } else {
      return false;
    }
  }
}
function maxOffset(node) {
  return node.nodeType == 3 ? node.nodeValue.length : node.childNodes.length;
}
function flattenRect(rect, left) {
  let x = left ? rect.left : rect.right;
  return { left: x, right: x, top: rect.top, bottom: rect.bottom };
}
function windowRect(win) {
  let vp = win.visualViewport;
  if (vp)
    return {
      left: 0,
      right: vp.width,
      top: 0,
      bottom: vp.height
    };
  return {
    left: 0,
    right: win.innerWidth,
    top: 0,
    bottom: win.innerHeight
  };
}
function getScale(elt, rect) {
  let scaleX = rect.width / elt.offsetWidth;
  let scaleY = rect.height / elt.offsetHeight;
  if (scaleX > 0.995 && scaleX < 1.005 || !isFinite(scaleX) || Math.abs(rect.width - elt.offsetWidth) < 1)
    scaleX = 1;
  if (scaleY > 0.995 && scaleY < 1.005 || !isFinite(scaleY) || Math.abs(rect.height - elt.offsetHeight) < 1)
    scaleY = 1;
  return { scaleX, scaleY };
}
function scrollRectIntoView(dom, rect, side, x, y, xMargin, yMargin, ltr) {
  let doc2 = dom.ownerDocument, win = doc2.defaultView || window;
  for (let cur = dom, stop = false; cur && !stop; ) {
    if (cur.nodeType == 1) {
      let bounding, top2 = cur == doc2.body;
      let scaleX = 1, scaleY = 1;
      if (top2) {
        bounding = windowRect(win);
      } else {
        if (/^(fixed|sticky)$/.test(getComputedStyle(cur).position))
          stop = true;
        if (cur.scrollHeight <= cur.clientHeight && cur.scrollWidth <= cur.clientWidth) {
          cur = cur.assignedSlot || cur.parentNode;
          continue;
        }
        let rect2 = cur.getBoundingClientRect();
        ({ scaleX, scaleY } = getScale(cur, rect2));
        bounding = {
          left: rect2.left,
          right: rect2.left + cur.clientWidth * scaleX,
          top: rect2.top,
          bottom: rect2.top + cur.clientHeight * scaleY
        };
      }
      let moveX = 0, moveY = 0;
      if (y == "nearest") {
        if (rect.top < bounding.top) {
          moveY = -(bounding.top - rect.top + yMargin);
          if (side > 0 && rect.bottom > bounding.bottom + moveY)
            moveY = rect.bottom - bounding.bottom + moveY + yMargin;
        } else if (rect.bottom > bounding.bottom) {
          moveY = rect.bottom - bounding.bottom + yMargin;
          if (side < 0 && rect.top - moveY < bounding.top)
            moveY = -(bounding.top + moveY - rect.top + yMargin);
        }
      } else {
        let rectHeight = rect.bottom - rect.top, boundingHeight = bounding.bottom - bounding.top;
        let targetTop = y == "center" && rectHeight <= boundingHeight ? rect.top + rectHeight / 2 - boundingHeight / 2 : y == "start" || y == "center" && side < 0 ? rect.top - yMargin : rect.bottom - boundingHeight + yMargin;
        moveY = targetTop - bounding.top;
      }
      if (x == "nearest") {
        if (rect.left < bounding.left) {
          moveX = -(bounding.left - rect.left + xMargin);
          if (side > 0 && rect.right > bounding.right + moveX)
            moveX = rect.right - bounding.right + moveX + xMargin;
        } else if (rect.right > bounding.right) {
          moveX = rect.right - bounding.right + xMargin;
          if (side < 0 && rect.left < bounding.left + moveX)
            moveX = -(bounding.left + moveX - rect.left + xMargin);
        }
      } else {
        let targetLeft = x == "center" ? rect.left + (rect.right - rect.left) / 2 - (bounding.right - bounding.left) / 2 : x == "start" == ltr ? rect.left - xMargin : rect.right - (bounding.right - bounding.left) + xMargin;
        moveX = targetLeft - bounding.left;
      }
      if (moveX || moveY) {
        if (top2) {
          win.scrollBy(moveX, moveY);
        } else {
          let movedX = 0, movedY = 0;
          if (moveY) {
            let start = cur.scrollTop;
            cur.scrollTop += moveY / scaleY;
            movedY = (cur.scrollTop - start) * scaleY;
          }
          if (moveX) {
            let start = cur.scrollLeft;
            cur.scrollLeft += moveX / scaleX;
            movedX = (cur.scrollLeft - start) * scaleX;
          }
          rect = {
            left: rect.left - movedX,
            top: rect.top - movedY,
            right: rect.right - movedX,
            bottom: rect.bottom - movedY
          };
          if (movedX && Math.abs(movedX - moveX) < 1)
            x = "nearest";
          if (movedY && Math.abs(movedY - moveY) < 1)
            y = "nearest";
        }
      }
      if (top2)
        break;
      cur = cur.assignedSlot || cur.parentNode;
    } else if (cur.nodeType == 11) {
      cur = cur.host;
    } else {
      break;
    }
  }
}
function scrollableParent(dom) {
  let doc2 = dom.ownerDocument;
  for (let cur = dom.parentNode; cur; ) {
    if (cur == doc2.body) {
      break;
    } else if (cur.nodeType == 1) {
      if (cur.scrollHeight > cur.clientHeight || cur.scrollWidth > cur.clientWidth)
        return cur;
      cur = cur.assignedSlot || cur.parentNode;
    } else if (cur.nodeType == 11) {
      cur = cur.host;
    } else {
      break;
    }
  }
  return null;
}
var DOMSelectionState = class {
  constructor() {
    this.anchorNode = null;
    this.anchorOffset = 0;
    this.focusNode = null;
    this.focusOffset = 0;
  }
  eq(domSel) {
    return this.anchorNode == domSel.anchorNode && this.anchorOffset == domSel.anchorOffset && this.focusNode == domSel.focusNode && this.focusOffset == domSel.focusOffset;
  }
  setRange(range) {
    let { anchorNode, focusNode } = range;
    this.set(anchorNode, Math.min(range.anchorOffset, anchorNode ? maxOffset(anchorNode) : 0), focusNode, Math.min(range.focusOffset, focusNode ? maxOffset(focusNode) : 0));
  }
  set(anchorNode, anchorOffset, focusNode, focusOffset) {
    this.anchorNode = anchorNode;
    this.anchorOffset = anchorOffset;
    this.focusNode = focusNode;
    this.focusOffset = focusOffset;
  }
};
var preventScrollSupported = null;
function focusPreventScroll(dom) {
  if (dom.setActive)
    return dom.setActive();
  if (preventScrollSupported)
    return dom.focus(preventScrollSupported);
  let stack = [];
  for (let cur = dom; cur; cur = cur.parentNode) {
    stack.push(cur, cur.scrollTop, cur.scrollLeft);
    if (cur == cur.ownerDocument)
      break;
  }
  dom.focus(preventScrollSupported == null ? {
    get preventScroll() {
      preventScrollSupported = { preventScroll: true };
      return true;
    }
  } : void 0);
  if (!preventScrollSupported) {
    preventScrollSupported = false;
    for (let i = 0; i < stack.length; ) {
      let elt = stack[i++], top2 = stack[i++], left = stack[i++];
      if (elt.scrollTop != top2)
        elt.scrollTop = top2;
      if (elt.scrollLeft != left)
        elt.scrollLeft = left;
    }
  }
}
var scratchRange;
function textRange(node, from, to = from) {
  let range = scratchRange || (scratchRange = document.createRange());
  range.setEnd(node, to);
  range.setStart(node, from);
  return range;
}
function dispatchKey(elt, name2, code, mods) {
  let options = { key: name2, code: name2, keyCode: code, which: code, cancelable: true };
  if (mods)
    ({ altKey: options.altKey, ctrlKey: options.ctrlKey, shiftKey: options.shiftKey, metaKey: options.metaKey } = mods);
  let down = new KeyboardEvent("keydown", options);
  down.synthetic = true;
  elt.dispatchEvent(down);
  let up = new KeyboardEvent("keyup", options);
  up.synthetic = true;
  elt.dispatchEvent(up);
  return down.defaultPrevented || up.defaultPrevented;
}
function getRoot(node) {
  while (node) {
    if (node && (node.nodeType == 9 || node.nodeType == 11 && node.host))
      return node;
    node = node.assignedSlot || node.parentNode;
  }
  return null;
}
function clearAttributes(node) {
  while (node.attributes.length)
    node.removeAttributeNode(node.attributes[0]);
}
function atElementStart(doc2, selection) {
  let node = selection.focusNode, offset = selection.focusOffset;
  if (!node || selection.anchorNode != node || selection.anchorOffset != offset)
    return false;
  offset = Math.min(offset, maxOffset(node));
  for (; ; ) {
    if (offset) {
      if (node.nodeType != 1)
        return false;
      let prev = node.childNodes[offset - 1];
      if (prev.contentEditable == "false")
        offset--;
      else {
        node = prev;
        offset = maxOffset(node);
      }
    } else if (node == doc2) {
      return true;
    } else {
      offset = domIndex(node);
      node = node.parentNode;
    }
  }
}
function isScrolledToBottom(elt) {
  return elt.scrollTop > Math.max(1, elt.scrollHeight - elt.clientHeight - 4);
}
function textNodeBefore(startNode, startOffset) {
  for (let node = startNode, offset = startOffset; ; ) {
    if (node.nodeType == 3 && offset > 0) {
      return { node, offset };
    } else if (node.nodeType == 1 && offset > 0) {
      if (node.contentEditable == "false")
        return null;
      node = node.childNodes[offset - 1];
      offset = maxOffset(node);
    } else if (node.parentNode && !isBlockElement(node)) {
      offset = domIndex(node);
      node = node.parentNode;
    } else {
      return null;
    }
  }
}
function textNodeAfter(startNode, startOffset) {
  for (let node = startNode, offset = startOffset; ; ) {
    if (node.nodeType == 3 && offset < node.nodeValue.length) {
      return { node, offset };
    } else if (node.nodeType == 1 && offset < node.childNodes.length) {
      if (node.contentEditable == "false")
        return null;
      node = node.childNodes[offset];
      offset = 0;
    } else if (node.parentNode && !isBlockElement(node)) {
      offset = domIndex(node) + 1;
      node = node.parentNode;
    } else {
      return null;
    }
  }
}
var DOMPos = class _DOMPos {
  constructor(node, offset, precise = true) {
    this.node = node;
    this.offset = offset;
    this.precise = precise;
  }
  static before(dom, precise) {
    return new _DOMPos(dom.parentNode, domIndex(dom), precise);
  }
  static after(dom, precise) {
    return new _DOMPos(dom.parentNode, domIndex(dom) + 1, precise);
  }
};
var noChildren = [];
var ContentView = class _ContentView {
  constructor() {
    this.parent = null;
    this.dom = null;
    this.flags = 2;
  }
  get overrideDOMText() {
    return null;
  }
  get posAtStart() {
    return this.parent ? this.parent.posBefore(this) : 0;
  }
  get posAtEnd() {
    return this.posAtStart + this.length;
  }
  posBefore(view) {
    let pos = this.posAtStart;
    for (let child of this.children) {
      if (child == view)
        return pos;
      pos += child.length + child.breakAfter;
    }
    throw new RangeError("Invalid child in posBefore");
  }
  posAfter(view) {
    return this.posBefore(view) + view.length;
  }
  sync(view, track) {
    if (this.flags & 2) {
      let parent = this.dom;
      let prev = null, next;
      for (let child of this.children) {
        if (child.flags & 7) {
          if (!child.dom && (next = prev ? prev.nextSibling : parent.firstChild)) {
            let contentView = _ContentView.get(next);
            if (!contentView || !contentView.parent && contentView.canReuseDOM(child))
              child.reuseDOM(next);
          }
          child.sync(view, track);
          child.flags &= ~7;
        }
        next = prev ? prev.nextSibling : parent.firstChild;
        if (track && !track.written && track.node == parent && next != child.dom)
          track.written = true;
        if (child.dom.parentNode == parent) {
          while (next && next != child.dom)
            next = rm$1(next);
        } else {
          parent.insertBefore(child.dom, next);
        }
        prev = child.dom;
      }
      next = prev ? prev.nextSibling : parent.firstChild;
      if (next && track && track.node == parent)
        track.written = true;
      while (next)
        next = rm$1(next);
    } else if (this.flags & 1) {
      for (let child of this.children)
        if (child.flags & 7) {
          child.sync(view, track);
          child.flags &= ~7;
        }
    }
  }
  reuseDOM(_dom) {
  }
  localPosFromDOM(node, offset) {
    let after;
    if (node == this.dom) {
      after = this.dom.childNodes[offset];
    } else {
      let bias = maxOffset(node) == 0 ? 0 : offset == 0 ? -1 : 1;
      for (; ; ) {
        let parent = node.parentNode;
        if (parent == this.dom)
          break;
        if (bias == 0 && parent.firstChild != parent.lastChild) {
          if (node == parent.firstChild)
            bias = -1;
          else
            bias = 1;
        }
        node = parent;
      }
      if (bias < 0)
        after = node;
      else
        after = node.nextSibling;
    }
    if (after == this.dom.firstChild)
      return 0;
    while (after && !_ContentView.get(after))
      after = after.nextSibling;
    if (!after)
      return this.length;
    for (let i = 0, pos = 0; ; i++) {
      let child = this.children[i];
      if (child.dom == after)
        return pos;
      pos += child.length + child.breakAfter;
    }
  }
  domBoundsAround(from, to, offset = 0) {
    let fromI = -1, fromStart = -1, toI = -1, toEnd = -1;
    for (let i = 0, pos = offset, prevEnd = offset; i < this.children.length; i++) {
      let child = this.children[i], end = pos + child.length;
      if (pos < from && end > to)
        return child.domBoundsAround(from, to, pos);
      if (end >= from && fromI == -1) {
        fromI = i;
        fromStart = pos;
      }
      if (pos > to && child.dom.parentNode == this.dom) {
        toI = i;
        toEnd = prevEnd;
        break;
      }
      prevEnd = end;
      pos = end + child.breakAfter;
    }
    return {
      from: fromStart,
      to: toEnd < 0 ? offset + this.length : toEnd,
      startDOM: (fromI ? this.children[fromI - 1].dom.nextSibling : null) || this.dom.firstChild,
      endDOM: toI < this.children.length && toI >= 0 ? this.children[toI].dom : null
    };
  }
  markDirty(andParent = false) {
    this.flags |= 2;
    this.markParentsDirty(andParent);
  }
  markParentsDirty(childList) {
    for (let parent = this.parent; parent; parent = parent.parent) {
      if (childList)
        parent.flags |= 2;
      if (parent.flags & 1)
        return;
      parent.flags |= 1;
      childList = false;
    }
  }
  setParent(parent) {
    if (this.parent != parent) {
      this.parent = parent;
      if (this.flags & 7)
        this.markParentsDirty(true);
    }
  }
  setDOM(dom) {
    if (this.dom == dom)
      return;
    if (this.dom)
      this.dom.cmView = null;
    this.dom = dom;
    dom.cmView = this;
  }
  get rootView() {
    for (let v = this; ; ) {
      let parent = v.parent;
      if (!parent)
        return v;
      v = parent;
    }
  }
  replaceChildren(from, to, children = noChildren) {
    this.markDirty();
    for (let i = from; i < to; i++) {
      let child = this.children[i];
      if (child.parent == this && children.indexOf(child) < 0)
        child.destroy();
    }
    this.children.splice(from, to - from, ...children);
    for (let i = 0; i < children.length; i++)
      children[i].setParent(this);
  }
  ignoreMutation(_rec) {
    return false;
  }
  ignoreEvent(_event) {
    return false;
  }
  childCursor(pos = this.length) {
    return new ChildCursor(this.children, pos, this.children.length);
  }
  childPos(pos, bias = 1) {
    return this.childCursor().findPos(pos, bias);
  }
  toString() {
    let name2 = this.constructor.name.replace("View", "");
    return name2 + (this.children.length ? "(" + this.children.join() + ")" : this.length ? "[" + (name2 == "Text" ? this.text : this.length) + "]" : "") + (this.breakAfter ? "#" : "");
  }
  static get(node) {
    return node.cmView;
  }
  get isEditable() {
    return true;
  }
  get isWidget() {
    return false;
  }
  get isHidden() {
    return false;
  }
  merge(from, to, source, hasStart, openStart, openEnd) {
    return false;
  }
  become(other) {
    return false;
  }
  canReuseDOM(other) {
    return other.constructor == this.constructor && !((this.flags | other.flags) & 8);
  }
  // When this is a zero-length view with a side, this should return a
  // number <= 0 to indicate it is before its position, or a
  // number > 0 when after its position.
  getSide() {
    return 0;
  }
  destroy() {
    for (let child of this.children)
      if (child.parent == this)
        child.destroy();
    this.parent = null;
  }
};
ContentView.prototype.breakAfter = 0;
function rm$1(dom) {
  let next = dom.nextSibling;
  dom.parentNode.removeChild(dom);
  return next;
}
var ChildCursor = class {
  constructor(children, pos, i) {
    this.children = children;
    this.pos = pos;
    this.i = i;
    this.off = 0;
  }
  findPos(pos, bias = 1) {
    for (; ; ) {
      if (pos > this.pos || pos == this.pos && (bias > 0 || this.i == 0 || this.children[this.i - 1].breakAfter)) {
        this.off = pos - this.pos;
        return this;
      }
      let next = this.children[--this.i];
      this.pos -= next.length + next.breakAfter;
    }
  }
};
function replaceRange(parent, fromI, fromOff, toI, toOff, insert2, breakAtStart, openStart, openEnd) {
  let { children } = parent;
  let before = children.length ? children[fromI] : null;
  let last = insert2.length ? insert2[insert2.length - 1] : null;
  let breakAtEnd = last ? last.breakAfter : breakAtStart;
  if (fromI == toI && before && !breakAtStart && !breakAtEnd && insert2.length < 2 && before.merge(fromOff, toOff, insert2.length ? last : null, fromOff == 0, openStart, openEnd))
    return;
  if (toI < children.length) {
    let after = children[toI];
    if (after && (toOff < after.length || after.breakAfter && (last === null || last === void 0 ? void 0 : last.breakAfter))) {
      if (fromI == toI) {
        after = after.split(toOff);
        toOff = 0;
      }
      if (!breakAtEnd && last && after.merge(0, toOff, last, true, 0, openEnd)) {
        insert2[insert2.length - 1] = after;
      } else {
        if (toOff || after.children.length && !after.children[0].length)
          after.merge(0, toOff, null, false, 0, openEnd);
        insert2.push(after);
      }
    } else if (after === null || after === void 0 ? void 0 : after.breakAfter) {
      if (last)
        last.breakAfter = 1;
      else
        breakAtStart = 1;
    }
    toI++;
  }
  if (before) {
    before.breakAfter = breakAtStart;
    if (fromOff > 0) {
      if (!breakAtStart && insert2.length && before.merge(fromOff, before.length, insert2[0], false, openStart, 0)) {
        before.breakAfter = insert2.shift().breakAfter;
      } else if (fromOff < before.length || before.children.length && before.children[before.children.length - 1].length == 0) {
        before.merge(fromOff, before.length, null, false, openStart, 0);
      }
      fromI++;
    }
  }
  while (fromI < toI && insert2.length) {
    if (children[toI - 1].become(insert2[insert2.length - 1])) {
      toI--;
      insert2.pop();
      openEnd = insert2.length ? 0 : openStart;
    } else if (children[fromI].become(insert2[0])) {
      fromI++;
      insert2.shift();
      openStart = insert2.length ? 0 : openEnd;
    } else {
      break;
    }
  }
  if (!insert2.length && fromI && toI < children.length && !children[fromI - 1].breakAfter && children[toI].merge(0, 0, children[fromI - 1], false, openStart, openEnd))
    fromI--;
  if (fromI < toI || insert2.length)
    parent.replaceChildren(fromI, toI, insert2);
}
function mergeChildrenInto(parent, from, to, insert2, openStart, openEnd) {
  let cur = parent.childCursor();
  let { i: toI, off: toOff } = cur.findPos(to, 1);
  let { i: fromI, off: fromOff } = cur.findPos(from, -1);
  let dLen = from - to;
  for (let view of insert2)
    dLen += view.length;
  parent.length += dLen;
  replaceRange(parent, fromI, fromOff, toI, toOff, insert2, 0, openStart, openEnd);
}
var nav = typeof navigator != "undefined" ? navigator : { userAgent: "", vendor: "", platform: "" };
var doc = typeof document != "undefined" ? document : { documentElement: { style: {} } };
var ie_edge = /* @__PURE__ */ /Edge\/(\d+)/.exec(nav.userAgent);
var ie_upto10 = /* @__PURE__ */ /MSIE \d/.test(nav.userAgent);
var ie_11up = /* @__PURE__ */ /Trident\/(?:[7-9]|\d{2,})\..*rv:(\d+)/.exec(nav.userAgent);
var ie2 = !!(ie_upto10 || ie_11up || ie_edge);
var gecko = !ie2 && /* @__PURE__ */ /gecko\/(\d+)/i.test(nav.userAgent);
var chrome = !ie2 && /* @__PURE__ */ /Chrome\/(\d+)/.exec(nav.userAgent);
var webkit = "webkitFontSmoothing" in doc.documentElement.style;
var safari = !ie2 && /* @__PURE__ */ /Apple Computer/.test(nav.vendor);
var ios = safari && (/* @__PURE__ */ /Mobile\/\w+/.test(nav.userAgent) || nav.maxTouchPoints > 2);
var browser = {
  mac: ios || /* @__PURE__ */ /Mac/.test(nav.platform),
  windows: /* @__PURE__ */ /Win/.test(nav.platform),
  linux: /* @__PURE__ */ /Linux|X11/.test(nav.platform),
  ie: ie2,
  ie_version: ie_upto10 ? doc.documentMode || 6 : ie_11up ? +ie_11up[1] : ie_edge ? +ie_edge[1] : 0,
  gecko,
  gecko_version: gecko ? +(/* @__PURE__ */ /Firefox\/(\d+)/.exec(nav.userAgent) || [0, 0])[1] : 0,
  chrome: !!chrome,
  chrome_version: chrome ? +chrome[1] : 0,
  ios,
  android: /* @__PURE__ */ /Android\b/.test(nav.userAgent),
  webkit,
  safari,
  webkit_version: webkit ? +(/* @__PURE__ */ /\bAppleWebKit\/(\d+)/.exec(navigator.userAgent) || [0, 0])[1] : 0,
  tabSize: doc.documentElement.style.tabSize != null ? "tab-size" : "-moz-tab-size"
};
var MaxJoinLen = 256;
var TextView = class _TextView extends ContentView {
  constructor(text) {
    super();
    this.text = text;
  }
  get length() {
    return this.text.length;
  }
  createDOM(textDOM) {
    this.setDOM(textDOM || document.createTextNode(this.text));
  }
  sync(view, track) {
    if (!this.dom)
      this.createDOM();
    if (this.dom.nodeValue != this.text) {
      if (track && track.node == this.dom)
        track.written = true;
      this.dom.nodeValue = this.text;
    }
  }
  reuseDOM(dom) {
    if (dom.nodeType == 3)
      this.createDOM(dom);
  }
  merge(from, to, source) {
    if (this.flags & 8 || source && (!(source instanceof _TextView) || this.length - (to - from) + source.length > MaxJoinLen || source.flags & 8))
      return false;
    this.text = this.text.slice(0, from) + (source ? source.text : "") + this.text.slice(to);
    this.markDirty();
    return true;
  }
  split(from) {
    let result = new _TextView(this.text.slice(from));
    this.text = this.text.slice(0, from);
    this.markDirty();
    result.flags |= this.flags & 8;
    return result;
  }
  localPosFromDOM(node, offset) {
    return node == this.dom ? offset : offset ? this.text.length : 0;
  }
  domAtPos(pos) {
    return new DOMPos(this.dom, pos);
  }
  domBoundsAround(_from, _to, offset) {
    return { from: offset, to: offset + this.length, startDOM: this.dom, endDOM: this.dom.nextSibling };
  }
  coordsAt(pos, side) {
    return textCoords(this.dom, pos, side);
  }
};
var MarkView = class _MarkView extends ContentView {
  constructor(mark2, children = [], length = 0) {
    super();
    this.mark = mark2;
    this.children = children;
    this.length = length;
    for (let ch of children)
      ch.setParent(this);
  }
  setAttrs(dom) {
    clearAttributes(dom);
    if (this.mark.class)
      dom.className = this.mark.class;
    if (this.mark.attrs)
      for (let name2 in this.mark.attrs)
        dom.setAttribute(name2, this.mark.attrs[name2]);
    return dom;
  }
  canReuseDOM(other) {
    return super.canReuseDOM(other) && !((this.flags | other.flags) & 8);
  }
  reuseDOM(node) {
    if (node.nodeName == this.mark.tagName.toUpperCase()) {
      this.setDOM(node);
      this.flags |= 4 | 2;
    }
  }
  sync(view, track) {
    if (!this.dom)
      this.setDOM(this.setAttrs(document.createElement(this.mark.tagName)));
    else if (this.flags & 4)
      this.setAttrs(this.dom);
    super.sync(view, track);
  }
  merge(from, to, source, _hasStart, openStart, openEnd) {
    if (source && (!(source instanceof _MarkView && source.mark.eq(this.mark)) || from && openStart <= 0 || to < this.length && openEnd <= 0))
      return false;
    mergeChildrenInto(this, from, to, source ? source.children.slice() : [], openStart - 1, openEnd - 1);
    this.markDirty();
    return true;
  }
  split(from) {
    let result = [], off = 0, detachFrom = -1, i = 0;
    for (let elt of this.children) {
      let end = off + elt.length;
      if (end > from)
        result.push(off < from ? elt.split(from - off) : elt);
      if (detachFrom < 0 && off >= from)
        detachFrom = i;
      off = end;
      i++;
    }
    let length = this.length - from;
    this.length = from;
    if (detachFrom > -1) {
      this.children.length = detachFrom;
      this.markDirty();
    }
    return new _MarkView(this.mark, result, length);
  }
  domAtPos(pos) {
    return inlineDOMAtPos(this, pos);
  }
  coordsAt(pos, side) {
    return coordsInChildren(this, pos, side);
  }
};
function textCoords(text, pos, side) {
  let length = text.nodeValue.length;
  if (pos > length)
    pos = length;
  let from = pos, to = pos, flatten2 = 0;
  if (pos == 0 && side < 0 || pos == length && side >= 0) {
    if (!(browser.chrome || browser.gecko)) {
      if (pos) {
        from--;
        flatten2 = 1;
      } else if (to < length) {
        to++;
        flatten2 = -1;
      }
    }
  } else {
    if (side < 0)
      from--;
    else if (to < length)
      to++;
  }
  let rects = textRange(text, from, to).getClientRects();
  if (!rects.length)
    return null;
  let rect = rects[(flatten2 ? flatten2 < 0 : side >= 0) ? 0 : rects.length - 1];
  if (browser.safari && !flatten2 && rect.width == 0)
    rect = Array.prototype.find.call(rects, (r) => r.width) || rect;
  return flatten2 ? flattenRect(rect, flatten2 < 0) : rect || null;
}
var WidgetView = class _WidgetView extends ContentView {
  static create(widget, length, side) {
    return new _WidgetView(widget, length, side);
  }
  constructor(widget, length, side) {
    super();
    this.widget = widget;
    this.length = length;
    this.side = side;
    this.prevWidget = null;
  }
  split(from) {
    let result = _WidgetView.create(this.widget, this.length - from, this.side);
    this.length -= from;
    return result;
  }
  sync(view) {
    if (!this.dom || !this.widget.updateDOM(this.dom, view)) {
      if (this.dom && this.prevWidget)
        this.prevWidget.destroy(this.dom);
      this.prevWidget = null;
      this.setDOM(this.widget.toDOM(view));
      if (!this.widget.editable)
        this.dom.contentEditable = "false";
    }
  }
  getSide() {
    return this.side;
  }
  merge(from, to, source, hasStart, openStart, openEnd) {
    if (source && (!(source instanceof _WidgetView) || !this.widget.compare(source.widget) || from > 0 && openStart <= 0 || to < this.length && openEnd <= 0))
      return false;
    this.length = from + (source ? source.length : 0) + (this.length - to);
    return true;
  }
  become(other) {
    if (other instanceof _WidgetView && other.side == this.side && this.widget.constructor == other.widget.constructor) {
      if (!this.widget.compare(other.widget))
        this.markDirty(true);
      if (this.dom && !this.prevWidget)
        this.prevWidget = this.widget;
      this.widget = other.widget;
      this.length = other.length;
      return true;
    }
    return false;
  }
  ignoreMutation() {
    return true;
  }
  ignoreEvent(event) {
    return this.widget.ignoreEvent(event);
  }
  get overrideDOMText() {
    if (this.length == 0)
      return Text.empty;
    let top2 = this;
    while (top2.parent)
      top2 = top2.parent;
    let { view } = top2, text = view && view.state.doc, start = this.posAtStart;
    return text ? text.slice(start, start + this.length) : Text.empty;
  }
  domAtPos(pos) {
    return (this.length ? pos == 0 : this.side > 0) ? DOMPos.before(this.dom) : DOMPos.after(this.dom, pos == this.length);
  }
  domBoundsAround() {
    return null;
  }
  coordsAt(pos, side) {
    let custom = this.widget.coordsAt(this.dom, pos, side);
    if (custom)
      return custom;
    let rects = this.dom.getClientRects(), rect = null;
    if (!rects.length)
      return null;
    let fromBack = this.side ? this.side < 0 : pos > 0;
    for (let i = fromBack ? rects.length - 1 : 0; ; i += fromBack ? -1 : 1) {
      rect = rects[i];
      if (pos > 0 ? i == 0 : i == rects.length - 1 || rect.top < rect.bottom)
        break;
    }
    return flattenRect(rect, !fromBack);
  }
  get isEditable() {
    return false;
  }
  get isWidget() {
    return true;
  }
  get isHidden() {
    return this.widget.isHidden;
  }
  destroy() {
    super.destroy();
    if (this.dom)
      this.widget.destroy(this.dom);
  }
};
var WidgetBufferView = class _WidgetBufferView extends ContentView {
  constructor(side) {
    super();
    this.side = side;
  }
  get length() {
    return 0;
  }
  merge() {
    return false;
  }
  become(other) {
    return other instanceof _WidgetBufferView && other.side == this.side;
  }
  split() {
    return new _WidgetBufferView(this.side);
  }
  sync() {
    if (!this.dom) {
      let dom = document.createElement("img");
      dom.className = "cm-widgetBuffer";
      dom.setAttribute("aria-hidden", "true");
      this.setDOM(dom);
    }
  }
  getSide() {
    return this.side;
  }
  domAtPos(pos) {
    return this.side > 0 ? DOMPos.before(this.dom) : DOMPos.after(this.dom);
  }
  localPosFromDOM() {
    return 0;
  }
  domBoundsAround() {
    return null;
  }
  coordsAt(pos) {
    return this.dom.getBoundingClientRect();
  }
  get overrideDOMText() {
    return Text.empty;
  }
  get isHidden() {
    return true;
  }
};
TextView.prototype.children = WidgetView.prototype.children = WidgetBufferView.prototype.children = noChildren;
function inlineDOMAtPos(parent, pos) {
  let dom = parent.dom, { children } = parent, i = 0;
  for (let off = 0; i < children.length; i++) {
    let child = children[i], end = off + child.length;
    if (end == off && child.getSide() <= 0)
      continue;
    if (pos > off && pos < end && child.dom.parentNode == dom)
      return child.domAtPos(pos - off);
    if (pos <= off)
      break;
    off = end;
  }
  for (let j = i; j > 0; j--) {
    let prev = children[j - 1];
    if (prev.dom.parentNode == dom)
      return prev.domAtPos(prev.length);
  }
  for (let j = i; j < children.length; j++) {
    let next = children[j];
    if (next.dom.parentNode == dom)
      return next.domAtPos(0);
  }
  return new DOMPos(dom, 0);
}
function joinInlineInto(parent, view, open) {
  let last, { children } = parent;
  if (open > 0 && view instanceof MarkView && children.length && (last = children[children.length - 1]) instanceof MarkView && last.mark.eq(view.mark)) {
    joinInlineInto(last, view.children[0], open - 1);
  } else {
    children.push(view);
    view.setParent(parent);
  }
  parent.length += view.length;
}
function coordsInChildren(view, pos, side) {
  let before = null, beforePos = -1, after = null, afterPos = -1;
  function scan(view2, pos2) {
    for (let i = 0, off = 0; i < view2.children.length && off <= pos2; i++) {
      let child = view2.children[i], end = off + child.length;
      if (end >= pos2) {
        if (child.children.length) {
          scan(child, pos2 - off);
        } else if ((!after || after.isHidden && side > 0) && (end > pos2 || off == end && child.getSide() > 0)) {
          after = child;
          afterPos = pos2 - off;
        } else if (off < pos2 || off == end && child.getSide() < 0 && !child.isHidden) {
          before = child;
          beforePos = pos2 - off;
        }
      }
      off = end;
    }
  }
  scan(view, pos);
  let target = (side < 0 ? before : after) || before || after;
  if (target)
    return target.coordsAt(Math.max(0, target == before ? beforePos : afterPos), side);
  return fallbackRect(view);
}
function fallbackRect(view) {
  let last = view.dom.lastChild;
  if (!last)
    return view.dom.getBoundingClientRect();
  let rects = clientRectsFor(last);
  return rects[rects.length - 1] || null;
}
function combineAttrs(source, target) {
  for (let name2 in source) {
    if (name2 == "class" && target.class)
      target.class += " " + source.class;
    else if (name2 == "style" && target.style)
      target.style += ";" + source.style;
    else
      target[name2] = source[name2];
  }
  return target;
}
var noAttrs = /* @__PURE__ */ Object.create(null);
function attrsEq(a, b, ignore) {
  if (a == b)
    return true;
  if (!a)
    a = noAttrs;
  if (!b)
    b = noAttrs;
  let keysA = Object.keys(a), keysB = Object.keys(b);
  if (keysA.length - (ignore && keysA.indexOf(ignore) > -1 ? 1 : 0) != keysB.length - (ignore && keysB.indexOf(ignore) > -1 ? 1 : 0))
    return false;
  for (let key of keysA) {
    if (key != ignore && (keysB.indexOf(key) == -1 || a[key] !== b[key]))
      return false;
  }
  return true;
}
function updateAttrs(dom, prev, attrs) {
  let changed = false;
  if (prev) {
    for (let name2 in prev)
      if (!(attrs && name2 in attrs)) {
        changed = true;
        if (name2 == "style")
          dom.style.cssText = "";
        else
          dom.removeAttribute(name2);
      }
  }
  if (attrs) {
    for (let name2 in attrs)
      if (!(prev && prev[name2] == attrs[name2])) {
        changed = true;
        if (name2 == "style")
          dom.style.cssText = attrs[name2];
        else
          dom.setAttribute(name2, attrs[name2]);
      }
  }
  return changed;
}
function getAttrs(dom) {
  let attrs = /* @__PURE__ */ Object.create(null);
  for (let i = 0; i < dom.attributes.length; i++) {
    let attr = dom.attributes[i];
    attrs[attr.name] = attr.value;
  }
  return attrs;
}
var LineView = class _LineView extends ContentView {
  constructor() {
    super(...arguments);
    this.children = [];
    this.length = 0;
    this.prevAttrs = void 0;
    this.attrs = null;
    this.breakAfter = 0;
  }
  // Consumes source
  merge(from, to, source, hasStart, openStart, openEnd) {
    if (source) {
      if (!(source instanceof _LineView))
        return false;
      if (!this.dom)
        source.transferDOM(this);
    }
    if (hasStart)
      this.setDeco(source ? source.attrs : null);
    mergeChildrenInto(this, from, to, source ? source.children.slice() : [], openStart, openEnd);
    return true;
  }
  split(at2) {
    let end = new _LineView();
    end.breakAfter = this.breakAfter;
    if (this.length == 0)
      return end;
    let { i, off } = this.childPos(at2);
    if (off) {
      end.append(this.children[i].split(off), 0);
      this.children[i].merge(off, this.children[i].length, null, false, 0, 0);
      i++;
    }
    for (let j = i; j < this.children.length; j++)
      end.append(this.children[j], 0);
    while (i > 0 && this.children[i - 1].length == 0)
      this.children[--i].destroy();
    this.children.length = i;
    this.markDirty();
    this.length = at2;
    return end;
  }
  transferDOM(other) {
    if (!this.dom)
      return;
    this.markDirty();
    other.setDOM(this.dom);
    other.prevAttrs = this.prevAttrs === void 0 ? this.attrs : this.prevAttrs;
    this.prevAttrs = void 0;
    this.dom = null;
  }
  setDeco(attrs) {
    if (!attrsEq(this.attrs, attrs)) {
      if (this.dom) {
        this.prevAttrs = this.attrs;
        this.markDirty();
      }
      this.attrs = attrs;
    }
  }
  append(child, openStart) {
    joinInlineInto(this, child, openStart);
  }
  // Only called when building a line view in ContentBuilder
  addLineDeco(deco) {
    let attrs = deco.spec.attributes, cls = deco.spec.class;
    if (attrs)
      this.attrs = combineAttrs(attrs, this.attrs || {});
    if (cls)
      this.attrs = combineAttrs({ class: cls }, this.attrs || {});
  }
  domAtPos(pos) {
    return inlineDOMAtPos(this, pos);
  }
  reuseDOM(node) {
    if (node.nodeName == "DIV") {
      this.setDOM(node);
      this.flags |= 4 | 2;
    }
  }
  sync(view, track) {
    var _a2;
    if (!this.dom) {
      this.setDOM(document.createElement("div"));
      this.dom.className = "cm-line";
      this.prevAttrs = this.attrs ? null : void 0;
    } else if (this.flags & 4) {
      clearAttributes(this.dom);
      this.dom.className = "cm-line";
      this.prevAttrs = this.attrs ? null : void 0;
    }
    if (this.prevAttrs !== void 0) {
      updateAttrs(this.dom, this.prevAttrs, this.attrs);
      this.dom.classList.add("cm-line");
      this.prevAttrs = void 0;
    }
    super.sync(view, track);
    let last = this.dom.lastChild;
    while (last && ContentView.get(last) instanceof MarkView)
      last = last.lastChild;
    if (!last || !this.length || last.nodeName != "BR" && ((_a2 = ContentView.get(last)) === null || _a2 === void 0 ? void 0 : _a2.isEditable) == false && (!browser.ios || !this.children.some((ch) => ch instanceof TextView))) {
      let hack = document.createElement("BR");
      hack.cmIgnore = true;
      this.dom.appendChild(hack);
    }
  }
  measureTextSize() {
    if (this.children.length == 0 || this.length > 20)
      return null;
    let totalWidth = 0, textHeight;
    for (let child of this.children) {
      if (!(child instanceof TextView) || /[^ -~]/.test(child.text))
        return null;
      let rects = clientRectsFor(child.dom);
      if (rects.length != 1)
        return null;
      totalWidth += rects[0].width;
      textHeight = rects[0].height;
    }
    return !totalWidth ? null : {
      lineHeight: this.dom.getBoundingClientRect().height,
      charWidth: totalWidth / this.length,
      textHeight
    };
  }
  coordsAt(pos, side) {
    let rect = coordsInChildren(this, pos, side);
    if (!this.children.length && rect && this.parent) {
      let { heightOracle } = this.parent.view.viewState, height = rect.bottom - rect.top;
      if (Math.abs(height - heightOracle.lineHeight) < 2 && heightOracle.textHeight < height) {
        let dist2 = (height - heightOracle.textHeight) / 2;
        return { top: rect.top + dist2, bottom: rect.bottom - dist2, left: rect.left, right: rect.left };
      }
    }
    return rect;
  }
  become(_other) {
    return false;
  }
  covers() {
    return true;
  }
  static find(docView, pos) {
    for (let i = 0, off = 0; i < docView.children.length; i++) {
      let block = docView.children[i], end = off + block.length;
      if (end >= pos) {
        if (block instanceof _LineView)
          return block;
        if (end > pos)
          break;
      }
      off = end + block.breakAfter;
    }
    return null;
  }
};
var BlockWidgetView = class _BlockWidgetView extends ContentView {
  constructor(widget, length, deco) {
    super();
    this.widget = widget;
    this.length = length;
    this.deco = deco;
    this.breakAfter = 0;
    this.prevWidget = null;
  }
  merge(from, to, source, _takeDeco, openStart, openEnd) {
    if (source && (!(source instanceof _BlockWidgetView) || !this.widget.compare(source.widget) || from > 0 && openStart <= 0 || to < this.length && openEnd <= 0))
      return false;
    this.length = from + (source ? source.length : 0) + (this.length - to);
    return true;
  }
  domAtPos(pos) {
    return pos == 0 ? DOMPos.before(this.dom) : DOMPos.after(this.dom, pos == this.length);
  }
  split(at2) {
    let len = this.length - at2;
    this.length = at2;
    let end = new _BlockWidgetView(this.widget, len, this.deco);
    end.breakAfter = this.breakAfter;
    return end;
  }
  get children() {
    return noChildren;
  }
  sync(view) {
    if (!this.dom || !this.widget.updateDOM(this.dom, view)) {
      if (this.dom && this.prevWidget)
        this.prevWidget.destroy(this.dom);
      this.prevWidget = null;
      this.setDOM(this.widget.toDOM(view));
      if (!this.widget.editable)
        this.dom.contentEditable = "false";
    }
  }
  get overrideDOMText() {
    return this.parent ? this.parent.view.state.doc.slice(this.posAtStart, this.posAtEnd) : Text.empty;
  }
  domBoundsAround() {
    return null;
  }
  become(other) {
    if (other instanceof _BlockWidgetView && other.widget.constructor == this.widget.constructor) {
      if (!other.widget.compare(this.widget))
        this.markDirty(true);
      if (this.dom && !this.prevWidget)
        this.prevWidget = this.widget;
      this.widget = other.widget;
      this.length = other.length;
      this.deco = other.deco;
      this.breakAfter = other.breakAfter;
      return true;
    }
    return false;
  }
  ignoreMutation() {
    return true;
  }
  ignoreEvent(event) {
    return this.widget.ignoreEvent(event);
  }
  get isEditable() {
    return false;
  }
  get isWidget() {
    return true;
  }
  coordsAt(pos, side) {
    return this.widget.coordsAt(this.dom, pos, side);
  }
  destroy() {
    super.destroy();
    if (this.dom)
      this.widget.destroy(this.dom);
  }
  covers(side) {
    let { startSide, endSide } = this.deco;
    return startSide == endSide ? false : side < 0 ? startSide < 0 : endSide > 0;
  }
};
var WidgetType = class {
  /**
  Compare this instance to another instance of the same type.
  (TypeScript can't express this, but only instances of the same
  specific class will be passed to this method.) This is used to
  avoid redrawing widgets when they are replaced by a new
  decoration of the same type. The default implementation just
  returns `false`, which will cause new instances of the widget to
  always be redrawn.
  */
  eq(widget) {
    return false;
  }
  /**
  Update a DOM element created by a widget of the same type (but
  different, non-`eq` content) to reflect this widget. May return
  true to indicate that it could update, false to indicate it
  couldn't (in which case the widget will be redrawn). The default
  implementation just returns false.
  */
  updateDOM(dom, view) {
    return false;
  }
  /**
  @internal
  */
  compare(other) {
    return this == other || this.constructor == other.constructor && this.eq(other);
  }
  /**
  The estimated height this widget will have, to be used when
  estimating the height of content that hasn't been drawn. May
  return -1 to indicate you don't know. The default implementation
  returns -1.
  */
  get estimatedHeight() {
    return -1;
  }
  /**
  For inline widgets that are displayed inline (as opposed to
  `inline-block`) and introduce line breaks (through `<br>` tags
  or textual newlines), this must indicate the amount of line
  breaks they introduce. Defaults to 0.
  */
  get lineBreaks() {
    return 0;
  }
  /**
  Can be used to configure which kinds of events inside the widget
  should be ignored by the editor. The default is to ignore all
  events.
  */
  ignoreEvent(event) {
    return true;
  }
  /**
  Override the way screen coordinates for positions at/in the
  widget are found. `pos` will be the offset into the widget, and
  `side` the side of the position that is being queried—less than
  zero for before, greater than zero for after, and zero for
  directly at that position.
  */
  coordsAt(dom, pos, side) {
    return null;
  }
  /**
  @internal
  */
  get isHidden() {
    return false;
  }
  /**
  @internal
  */
  get editable() {
    return false;
  }
  /**
  This is called when the an instance of the widget is removed
  from the editor view.
  */
  destroy(dom) {
  }
};
var BlockType = /* @__PURE__ */ function(BlockType2) {
  BlockType2[BlockType2["Text"] = 0] = "Text";
  BlockType2[BlockType2["WidgetBefore"] = 1] = "WidgetBefore";
  BlockType2[BlockType2["WidgetAfter"] = 2] = "WidgetAfter";
  BlockType2[BlockType2["WidgetRange"] = 3] = "WidgetRange";
  return BlockType2;
}(BlockType || (BlockType = {}));
var Decoration = class extends RangeValue {
  constructor(startSide, endSide, widget, spec) {
    super();
    this.startSide = startSide;
    this.endSide = endSide;
    this.widget = widget;
    this.spec = spec;
  }
  /**
  @internal
  */
  get heightRelevant() {
    return false;
  }
  /**
  Create a mark decoration, which influences the styling of the
  content in its range. Nested mark decorations will cause nested
  DOM elements to be created. Nesting order is determined by
  precedence of the [facet](https://codemirror.net/6/docs/ref/#view.EditorView^decorations), with
  the higher-precedence decorations creating the inner DOM nodes.
  Such elements are split on line boundaries and on the boundaries
  of lower-precedence decorations.
  */
  static mark(spec) {
    return new MarkDecoration(spec);
  }
  /**
  Create a widget decoration, which displays a DOM element at the
  given position.
  */
  static widget(spec) {
    let side = Math.max(-1e4, Math.min(1e4, spec.side || 0)), block = !!spec.block;
    side += block && !spec.inlineOrder ? side > 0 ? 3e8 : -4e8 : side > 0 ? 1e8 : -1e8;
    return new PointDecoration(spec, side, side, block, spec.widget || null, false);
  }
  /**
  Create a replace decoration which replaces the given range with
  a widget, or simply hides it.
  */
  static replace(spec) {
    let block = !!spec.block, startSide, endSide;
    if (spec.isBlockGap) {
      startSide = -5e8;
      endSide = 4e8;
    } else {
      let { start, end } = getInclusive(spec, block);
      startSide = (start ? block ? -3e8 : -1 : 5e8) - 1;
      endSide = (end ? block ? 2e8 : 1 : -6e8) + 1;
    }
    return new PointDecoration(spec, startSide, endSide, block, spec.widget || null, true);
  }
  /**
  Create a line decoration, which can add DOM attributes to the
  line starting at the given position.
  */
  static line(spec) {
    return new LineDecoration(spec);
  }
  /**
  Build a [`DecorationSet`](https://codemirror.net/6/docs/ref/#view.DecorationSet) from the given
  decorated range or ranges. If the ranges aren't already sorted,
  pass `true` for `sort` to make the library sort them for you.
  */
  static set(of, sort = false) {
    return RangeSet.of(of, sort);
  }
  /**
  @internal
  */
  hasHeight() {
    return this.widget ? this.widget.estimatedHeight > -1 : false;
  }
};
Decoration.none = RangeSet.empty;
var MarkDecoration = class _MarkDecoration extends Decoration {
  constructor(spec) {
    let { start, end } = getInclusive(spec);
    super(start ? -1 : 5e8, end ? 1 : -6e8, null, spec);
    this.tagName = spec.tagName || "span";
    this.class = spec.class || "";
    this.attrs = spec.attributes || null;
  }
  eq(other) {
    var _a2, _b;
    return this == other || other instanceof _MarkDecoration && this.tagName == other.tagName && (this.class || ((_a2 = this.attrs) === null || _a2 === void 0 ? void 0 : _a2.class)) == (other.class || ((_b = other.attrs) === null || _b === void 0 ? void 0 : _b.class)) && attrsEq(this.attrs, other.attrs, "class");
  }
  range(from, to = from) {
    if (from >= to)
      throw new RangeError("Mark decorations may not be empty");
    return super.range(from, to);
  }
};
MarkDecoration.prototype.point = false;
var LineDecoration = class _LineDecoration extends Decoration {
  constructor(spec) {
    super(-2e8, -2e8, null, spec);
  }
  eq(other) {
    return other instanceof _LineDecoration && this.spec.class == other.spec.class && attrsEq(this.spec.attributes, other.spec.attributes);
  }
  range(from, to = from) {
    if (to != from)
      throw new RangeError("Line decoration ranges must be zero-length");
    return super.range(from, to);
  }
};
LineDecoration.prototype.mapMode = MapMode.TrackBefore;
LineDecoration.prototype.point = true;
var PointDecoration = class _PointDecoration extends Decoration {
  constructor(spec, startSide, endSide, block, widget, isReplace) {
    super(startSide, endSide, widget, spec);
    this.block = block;
    this.isReplace = isReplace;
    this.mapMode = !block ? MapMode.TrackDel : startSide <= 0 ? MapMode.TrackBefore : MapMode.TrackAfter;
  }
  // Only relevant when this.block == true
  get type() {
    return this.startSide != this.endSide ? BlockType.WidgetRange : this.startSide <= 0 ? BlockType.WidgetBefore : BlockType.WidgetAfter;
  }
  get heightRelevant() {
    return this.block || !!this.widget && (this.widget.estimatedHeight >= 5 || this.widget.lineBreaks > 0);
  }
  eq(other) {
    return other instanceof _PointDecoration && widgetsEq(this.widget, other.widget) && this.block == other.block && this.startSide == other.startSide && this.endSide == other.endSide;
  }
  range(from, to = from) {
    if (this.isReplace && (from > to || from == to && this.startSide > 0 && this.endSide <= 0))
      throw new RangeError("Invalid range for replacement decoration");
    if (!this.isReplace && to != from)
      throw new RangeError("Widget decorations can only have zero-length ranges");
    return super.range(from, to);
  }
};
PointDecoration.prototype.point = true;
function getInclusive(spec, block = false) {
  let { inclusiveStart: start, inclusiveEnd: end } = spec;
  if (start == null)
    start = spec.inclusive;
  if (end == null)
    end = spec.inclusive;
  return { start: start !== null && start !== void 0 ? start : block, end: end !== null && end !== void 0 ? end : block };
}
function widgetsEq(a, b) {
  return a == b || !!(a && b && a.compare(b));
}
function addRange(from, to, ranges, margin = 0) {
  let last = ranges.length - 1;
  if (last >= 0 && ranges[last] + margin >= from)
    ranges[last] = Math.max(ranges[last], to);
  else
    ranges.push(from, to);
}
var ContentBuilder = class _ContentBuilder {
  constructor(doc2, pos, end, disallowBlockEffectsFor) {
    this.doc = doc2;
    this.pos = pos;
    this.end = end;
    this.disallowBlockEffectsFor = disallowBlockEffectsFor;
    this.content = [];
    this.curLine = null;
    this.breakAtStart = 0;
    this.pendingBuffer = 0;
    this.bufferMarks = [];
    this.atCursorPos = true;
    this.openStart = -1;
    this.openEnd = -1;
    this.text = "";
    this.textOff = 0;
    this.cursor = doc2.iter();
    this.skip = pos;
  }
  posCovered() {
    if (this.content.length == 0)
      return !this.breakAtStart && this.doc.lineAt(this.pos).from != this.pos;
    let last = this.content[this.content.length - 1];
    return !(last.breakAfter || last instanceof BlockWidgetView && last.deco.endSide < 0);
  }
  getLine() {
    if (!this.curLine) {
      this.content.push(this.curLine = new LineView());
      this.atCursorPos = true;
    }
    return this.curLine;
  }
  flushBuffer(active = this.bufferMarks) {
    if (this.pendingBuffer) {
      this.curLine.append(wrapMarks(new WidgetBufferView(-1), active), active.length);
      this.pendingBuffer = 0;
    }
  }
  addBlockWidget(view) {
    this.flushBuffer();
    this.curLine = null;
    this.content.push(view);
  }
  finish(openEnd) {
    if (this.pendingBuffer && openEnd <= this.bufferMarks.length)
      this.flushBuffer();
    else
      this.pendingBuffer = 0;
    if (!this.posCovered() && !(openEnd && this.content.length && this.content[this.content.length - 1] instanceof BlockWidgetView))
      this.getLine();
  }
  buildText(length, active, openStart) {
    while (length > 0) {
      if (this.textOff == this.text.length) {
        let { value, lineBreak, done } = this.cursor.next(this.skip);
        this.skip = 0;
        if (done)
          throw new Error("Ran out of text content when drawing inline views");
        if (lineBreak) {
          if (!this.posCovered())
            this.getLine();
          if (this.content.length)
            this.content[this.content.length - 1].breakAfter = 1;
          else
            this.breakAtStart = 1;
          this.flushBuffer();
          this.curLine = null;
          this.atCursorPos = true;
          length--;
          continue;
        } else {
          this.text = value;
          this.textOff = 0;
        }
      }
      let take = Math.min(
        this.text.length - this.textOff,
        length,
        512
        /* T.Chunk */
      );
      this.flushBuffer(active.slice(active.length - openStart));
      this.getLine().append(wrapMarks(new TextView(this.text.slice(this.textOff, this.textOff + take)), active), openStart);
      this.atCursorPos = true;
      this.textOff += take;
      length -= take;
      openStart = 0;
    }
  }
  span(from, to, active, openStart) {
    this.buildText(to - from, active, openStart);
    this.pos = to;
    if (this.openStart < 0)
      this.openStart = openStart;
  }
  point(from, to, deco, active, openStart, index) {
    if (this.disallowBlockEffectsFor[index] && deco instanceof PointDecoration) {
      if (deco.block)
        throw new RangeError("Block decorations may not be specified via plugins");
      if (to > this.doc.lineAt(this.pos).to)
        throw new RangeError("Decorations that replace line breaks may not be specified via plugins");
    }
    let len = to - from;
    if (deco instanceof PointDecoration) {
      if (deco.block) {
        if (deco.startSide > 0 && !this.posCovered())
          this.getLine();
        this.addBlockWidget(new BlockWidgetView(deco.widget || NullWidget.block, len, deco));
      } else {
        let view = WidgetView.create(deco.widget || NullWidget.inline, len, len ? 0 : deco.startSide);
        let cursorBefore = this.atCursorPos && !view.isEditable && openStart <= active.length && (from < to || deco.startSide > 0);
        let cursorAfter = !view.isEditable && (from < to || openStart > active.length || deco.startSide <= 0);
        let line = this.getLine();
        if (this.pendingBuffer == 2 && !cursorBefore && !view.isEditable)
          this.pendingBuffer = 0;
        this.flushBuffer(active);
        if (cursorBefore) {
          line.append(wrapMarks(new WidgetBufferView(1), active), openStart);
          openStart = active.length + Math.max(0, openStart - active.length);
        }
        line.append(wrapMarks(view, active), openStart);
        this.atCursorPos = cursorAfter;
        this.pendingBuffer = !cursorAfter ? 0 : from < to || openStart > active.length ? 1 : 2;
        if (this.pendingBuffer)
          this.bufferMarks = active.slice();
      }
    } else if (this.doc.lineAt(this.pos).from == this.pos) {
      this.getLine().addLineDeco(deco);
    }
    if (len) {
      if (this.textOff + len <= this.text.length) {
        this.textOff += len;
      } else {
        this.skip += len - (this.text.length - this.textOff);
        this.text = "";
        this.textOff = 0;
      }
      this.pos = to;
    }
    if (this.openStart < 0)
      this.openStart = openStart;
  }
  static build(text, from, to, decorations2, dynamicDecorationMap) {
    let builder = new _ContentBuilder(text, from, to, dynamicDecorationMap);
    builder.openEnd = RangeSet.spans(decorations2, from, to, builder);
    if (builder.openStart < 0)
      builder.openStart = builder.openEnd;
    builder.finish(builder.openEnd);
    return builder;
  }
};
function wrapMarks(view, active) {
  for (let mark2 of active)
    view = new MarkView(mark2, [view], view.length);
  return view;
}
var NullWidget = class extends WidgetType {
  constructor(tag) {
    super();
    this.tag = tag;
  }
  eq(other) {
    return other.tag == this.tag;
  }
  toDOM() {
    return document.createElement(this.tag);
  }
  updateDOM(elt) {
    return elt.nodeName.toLowerCase() == this.tag;
  }
  get isHidden() {
    return true;
  }
};
NullWidget.inline = /* @__PURE__ */ new NullWidget("span");
NullWidget.block = /* @__PURE__ */ new NullWidget("div");
var Direction = /* @__PURE__ */ function(Direction2) {
  Direction2[Direction2["LTR"] = 0] = "LTR";
  Direction2[Direction2["RTL"] = 1] = "RTL";
  return Direction2;
}(Direction || (Direction = {}));
var LTR = Direction.LTR;
var RTL = Direction.RTL;
function dec(str) {
  let result = [];
  for (let i = 0; i < str.length; i++)
    result.push(1 << +str[i]);
  return result;
}
var LowTypes = /* @__PURE__ */ dec("88888888888888888888888888888888888666888888787833333333337888888000000000000000000000000008888880000000000000000000000000088888888888888888888888888888888888887866668888088888663380888308888800000000000000000000000800000000000000000000000000000008");
var ArabicTypes = /* @__PURE__ */ dec("4444448826627288999999999992222222222222222222222222222222222222222222222229999999999999999999994444444444644222822222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222222999999949999999229989999223333333333");
var Brackets = /* @__PURE__ */ Object.create(null);
var BracketStack = [];
for (let p of ["()", "[]", "{}"]) {
  let l = /* @__PURE__ */ p.charCodeAt(0), r = /* @__PURE__ */ p.charCodeAt(1);
  Brackets[l] = r;
  Brackets[r] = -l;
}
function charType(ch) {
  return ch <= 247 ? LowTypes[ch] : 1424 <= ch && ch <= 1524 ? 2 : 1536 <= ch && ch <= 1785 ? ArabicTypes[ch - 1536] : 1774 <= ch && ch <= 2220 ? 4 : 8192 <= ch && ch <= 8204 ? 256 : 64336 <= ch && ch <= 65023 ? 4 : 1;
}
var BidiRE = /[\u0590-\u05f4\u0600-\u06ff\u0700-\u08ac\ufb50-\ufdff]/;
var BidiSpan = class {
  /**
  The direction of this span.
  */
  get dir() {
    return this.level % 2 ? RTL : LTR;
  }
  /**
  @internal
  */
  constructor(from, to, level) {
    this.from = from;
    this.to = to;
    this.level = level;
  }
  /**
  @internal
  */
  side(end, dir) {
    return this.dir == dir == end ? this.to : this.from;
  }
  /**
  @internal
  */
  forward(forward, dir) {
    return forward == (this.dir == dir);
  }
  /**
  @internal
  */
  static find(order, index, level, assoc) {
    let maybe = -1;
    for (let i = 0; i < order.length; i++) {
      let span = order[i];
      if (span.from <= index && span.to >= index) {
        if (span.level == level)
          return i;
        if (maybe < 0 || (assoc != 0 ? assoc < 0 ? span.from < index : span.to > index : order[maybe].level > span.level))
          maybe = i;
      }
    }
    if (maybe < 0)
      throw new RangeError("Index out of range");
    return maybe;
  }
};
function isolatesEq(a, b) {
  if (a.length != b.length)
    return false;
  for (let i = 0; i < a.length; i++) {
    let iA = a[i], iB = b[i];
    if (iA.from != iB.from || iA.to != iB.to || iA.direction != iB.direction || !isolatesEq(iA.inner, iB.inner))
      return false;
  }
  return true;
}
var types = [];
function computeCharTypes(line, rFrom, rTo, isolates, outerType) {
  for (let iI = 0; iI <= isolates.length; iI++) {
    let from = iI ? isolates[iI - 1].to : rFrom, to = iI < isolates.length ? isolates[iI].from : rTo;
    let prevType = iI ? 256 : outerType;
    for (let i = from, prev = prevType, prevStrong = prevType; i < to; i++) {
      let type = charType(line.charCodeAt(i));
      if (type == 512)
        type = prev;
      else if (type == 8 && prevStrong == 4)
        type = 16;
      types[i] = type == 4 ? 2 : type;
      if (type & 7)
        prevStrong = type;
      prev = type;
    }
    for (let i = from, prev = prevType, prevStrong = prevType; i < to; i++) {
      let type = types[i];
      if (type == 128) {
        if (i < to - 1 && prev == types[i + 1] && prev & 24)
          type = types[i] = prev;
        else
          types[i] = 256;
      } else if (type == 64) {
        let end = i + 1;
        while (end < to && types[end] == 64)
          end++;
        let replace = i && prev == 8 || end < rTo && types[end] == 8 ? prevStrong == 1 ? 1 : 8 : 256;
        for (let j = i; j < end; j++)
          types[j] = replace;
        i = end - 1;
      } else if (type == 8 && prevStrong == 1) {
        types[i] = 1;
      }
      prev = type;
      if (type & 7)
        prevStrong = type;
    }
  }
}
function processBracketPairs(line, rFrom, rTo, isolates, outerType) {
  let oppositeType = outerType == 1 ? 2 : 1;
  for (let iI = 0, sI = 0, context = 0; iI <= isolates.length; iI++) {
    let from = iI ? isolates[iI - 1].to : rFrom, to = iI < isolates.length ? isolates[iI].from : rTo;
    for (let i = from, ch, br, type; i < to; i++) {
      if (br = Brackets[ch = line.charCodeAt(i)]) {
        if (br < 0) {
          for (let sJ = sI - 3; sJ >= 0; sJ -= 3) {
            if (BracketStack[sJ + 1] == -br) {
              let flags = BracketStack[sJ + 2];
              let type2 = flags & 2 ? outerType : !(flags & 4) ? 0 : flags & 1 ? oppositeType : outerType;
              if (type2)
                types[i] = types[BracketStack[sJ]] = type2;
              sI = sJ;
              break;
            }
          }
        } else if (BracketStack.length == 189) {
          break;
        } else {
          BracketStack[sI++] = i;
          BracketStack[sI++] = ch;
          BracketStack[sI++] = context;
        }
      } else if ((type = types[i]) == 2 || type == 1) {
        let embed = type == outerType;
        context = embed ? 0 : 1;
        for (let sJ = sI - 3; sJ >= 0; sJ -= 3) {
          let cur = BracketStack[sJ + 2];
          if (cur & 2)
            break;
          if (embed) {
            BracketStack[sJ + 2] |= 2;
          } else {
            if (cur & 4)
              break;
            BracketStack[sJ + 2] |= 4;
          }
        }
      }
    }
  }
}
function processNeutrals(rFrom, rTo, isolates, outerType) {
  for (let iI = 0, prev = outerType; iI <= isolates.length; iI++) {
    let from = iI ? isolates[iI - 1].to : rFrom, to = iI < isolates.length ? isolates[iI].from : rTo;
    for (let i = from; i < to; ) {
      let type = types[i];
      if (type == 256) {
        let end = i + 1;
        for (; ; ) {
          if (end == to) {
            if (iI == isolates.length)
              break;
            end = isolates[iI++].to;
            to = iI < isolates.length ? isolates[iI].from : rTo;
          } else if (types[end] == 256) {
            end++;
          } else {
            break;
          }
        }
        let beforeL = prev == 1;
        let afterL = (end < rTo ? types[end] : outerType) == 1;
        let replace = beforeL == afterL ? beforeL ? 1 : 2 : outerType;
        for (let j = end, jI = iI, fromJ = jI ? isolates[jI - 1].to : rFrom; j > i; ) {
          if (j == fromJ) {
            j = isolates[--jI].from;
            fromJ = jI ? isolates[jI - 1].to : rFrom;
          }
          types[--j] = replace;
        }
        i = end;
      } else {
        prev = type;
        i++;
      }
    }
  }
}
function emitSpans(line, from, to, level, baseLevel, isolates, order) {
  let ourType = level % 2 ? 2 : 1;
  if (level % 2 == baseLevel % 2) {
    for (let iCh = from, iI = 0; iCh < to; ) {
      let sameDir = true, isNum3 = false;
      if (iI == isolates.length || iCh < isolates[iI].from) {
        let next = types[iCh];
        if (next != ourType) {
          sameDir = false;
          isNum3 = next == 16;
        }
      }
      let recurse = !sameDir && ourType == 1 ? [] : null;
      let localLevel = sameDir ? level : level + 1;
      let iScan = iCh;
      run: for (; ; ) {
        if (iI < isolates.length && iScan == isolates[iI].from) {
          if (isNum3)
            break run;
          let iso = isolates[iI];
          if (!sameDir)
            for (let upto = iso.to, jI = iI + 1; ; ) {
              if (upto == to)
                break run;
              if (jI < isolates.length && isolates[jI].from == upto)
                upto = isolates[jI++].to;
              else if (types[upto] == ourType)
                break run;
              else
                break;
            }
          iI++;
          if (recurse) {
            recurse.push(iso);
          } else {
            if (iso.from > iCh)
              order.push(new BidiSpan(iCh, iso.from, localLevel));
            let dirSwap = iso.direction == LTR != !(localLevel % 2);
            computeSectionOrder(line, dirSwap ? level + 1 : level, baseLevel, iso.inner, iso.from, iso.to, order);
            iCh = iso.to;
          }
          iScan = iso.to;
        } else if (iScan == to || (sameDir ? types[iScan] != ourType : types[iScan] == ourType)) {
          break;
        } else {
          iScan++;
        }
      }
      if (recurse)
        emitSpans(line, iCh, iScan, level + 1, baseLevel, recurse, order);
      else if (iCh < iScan)
        order.push(new BidiSpan(iCh, iScan, localLevel));
      iCh = iScan;
    }
  } else {
    for (let iCh = to, iI = isolates.length; iCh > from; ) {
      let sameDir = true, isNum3 = false;
      if (!iI || iCh > isolates[iI - 1].to) {
        let next = types[iCh - 1];
        if (next != ourType) {
          sameDir = false;
          isNum3 = next == 16;
        }
      }
      let recurse = !sameDir && ourType == 1 ? [] : null;
      let localLevel = sameDir ? level : level + 1;
      let iScan = iCh;
      run: for (; ; ) {
        if (iI && iScan == isolates[iI - 1].to) {
          if (isNum3)
            break run;
          let iso = isolates[--iI];
          if (!sameDir)
            for (let upto = iso.from, jI = iI; ; ) {
              if (upto == from)
                break run;
              if (jI && isolates[jI - 1].to == upto)
                upto = isolates[--jI].from;
              else if (types[upto - 1] == ourType)
                break run;
              else
                break;
            }
          if (recurse) {
            recurse.push(iso);
          } else {
            if (iso.to < iCh)
              order.push(new BidiSpan(iso.to, iCh, localLevel));
            let dirSwap = iso.direction == LTR != !(localLevel % 2);
            computeSectionOrder(line, dirSwap ? level + 1 : level, baseLevel, iso.inner, iso.from, iso.to, order);
            iCh = iso.from;
          }
          iScan = iso.from;
        } else if (iScan == from || (sameDir ? types[iScan - 1] != ourType : types[iScan - 1] == ourType)) {
          break;
        } else {
          iScan--;
        }
      }
      if (recurse)
        emitSpans(line, iScan, iCh, level + 1, baseLevel, recurse, order);
      else if (iScan < iCh)
        order.push(new BidiSpan(iScan, iCh, localLevel));
      iCh = iScan;
    }
  }
}
function computeSectionOrder(line, level, baseLevel, isolates, from, to, order) {
  let outerType = level % 2 ? 2 : 1;
  computeCharTypes(line, from, to, isolates, outerType);
  processBracketPairs(line, from, to, isolates, outerType);
  processNeutrals(from, to, isolates, outerType);
  emitSpans(line, from, to, level, baseLevel, isolates, order);
}
function computeOrder(line, direction, isolates) {
  if (!line)
    return [new BidiSpan(0, 0, direction == RTL ? 1 : 0)];
  if (direction == LTR && !isolates.length && !BidiRE.test(line))
    return trivialOrder(line.length);
  if (isolates.length)
    while (line.length > types.length)
      types[types.length] = 256;
  let order = [], level = direction == LTR ? 0 : 1;
  computeSectionOrder(line, level, level, isolates, 0, line.length, order);
  return order;
}
function trivialOrder(length) {
  return [new BidiSpan(0, length, 0)];
}
var movedOver = "";
function moveVisually(line, order, dir, start, forward) {
  var _a2;
  let startIndex = start.head - line.from;
  let spanI = BidiSpan.find(order, startIndex, (_a2 = start.bidiLevel) !== null && _a2 !== void 0 ? _a2 : -1, start.assoc);
  let span = order[spanI], spanEnd = span.side(forward, dir);
  if (startIndex == spanEnd) {
    let nextI = spanI += forward ? 1 : -1;
    if (nextI < 0 || nextI >= order.length)
      return null;
    span = order[spanI = nextI];
    startIndex = span.side(!forward, dir);
    spanEnd = span.side(forward, dir);
  }
  let nextIndex = findClusterBreak(line.text, startIndex, span.forward(forward, dir));
  if (nextIndex < span.from || nextIndex > span.to)
    nextIndex = spanEnd;
  movedOver = line.text.slice(Math.min(startIndex, nextIndex), Math.max(startIndex, nextIndex));
  let nextSpan = spanI == (forward ? order.length - 1 : 0) ? null : order[spanI + (forward ? 1 : -1)];
  if (nextSpan && nextIndex == spanEnd && nextSpan.level + (forward ? 0 : 1) < span.level)
    return EditorSelection.cursor(nextSpan.side(!forward, dir) + line.from, nextSpan.forward(forward, dir) ? 1 : -1, nextSpan.level);
  return EditorSelection.cursor(nextIndex + line.from, span.forward(forward, dir) ? -1 : 1, span.level);
}
function autoDirection(text, from, to) {
  for (let i = from; i < to; i++) {
    let type = charType(text.charCodeAt(i));
    if (type == 1)
      return LTR;
    if (type == 2 || type == 4)
      return RTL;
  }
  return LTR;
}
var clickAddsSelectionRange = /* @__PURE__ */ Facet.define();
var dragMovesSelection$1 = /* @__PURE__ */ Facet.define();
var mouseSelectionStyle = /* @__PURE__ */ Facet.define();
var exceptionSink = /* @__PURE__ */ Facet.define();
var updateListener = /* @__PURE__ */ Facet.define();
var inputHandler = /* @__PURE__ */ Facet.define();
var focusChangeEffect = /* @__PURE__ */ Facet.define();
var perLineTextDirection = /* @__PURE__ */ Facet.define({
  combine: (values) => values.some((x) => x)
});
var nativeSelectionHidden = /* @__PURE__ */ Facet.define({
  combine: (values) => values.some((x) => x)
});
var scrollHandler = /* @__PURE__ */ Facet.define();
var ScrollTarget = class _ScrollTarget {
  constructor(range, y = "nearest", x = "nearest", yMargin = 5, xMargin = 5, isSnapshot = false) {
    this.range = range;
    this.y = y;
    this.x = x;
    this.yMargin = yMargin;
    this.xMargin = xMargin;
    this.isSnapshot = isSnapshot;
  }
  map(changes) {
    return changes.empty ? this : new _ScrollTarget(this.range.map(changes), this.y, this.x, this.yMargin, this.xMargin, this.isSnapshot);
  }
  clip(state) {
    return this.range.to <= state.doc.length ? this : new _ScrollTarget(EditorSelection.cursor(state.doc.length), this.y, this.x, this.yMargin, this.xMargin, this.isSnapshot);
  }
};
var scrollIntoView = /* @__PURE__ */ StateEffect.define({ map: (t2, ch) => t2.map(ch) });
function logException(state, exception, context) {
  let handler = state.facet(exceptionSink);
  if (handler.length)
    handler[0](exception);
  else if (window.onerror)
    window.onerror(String(exception), context, void 0, void 0, exception);
  else if (context)
    console.error(context + ":", exception);
  else
    console.error(exception);
}
var editable = /* @__PURE__ */ Facet.define({ combine: (values) => values.length ? values[0] : true });
var nextPluginID = 0;
var viewPlugin = /* @__PURE__ */ Facet.define();
var ViewPlugin = class _ViewPlugin {
  constructor(id, create, domEventHandlers, domEventObservers, buildExtensions) {
    this.id = id;
    this.create = create;
    this.domEventHandlers = domEventHandlers;
    this.domEventObservers = domEventObservers;
    this.extension = buildExtensions(this);
  }
  /**
  Define a plugin from a constructor function that creates the
  plugin's value, given an editor view.
  */
  static define(create, spec) {
    const { eventHandlers, eventObservers, provide, decorations: deco } = spec || {};
    return new _ViewPlugin(nextPluginID++, create, eventHandlers, eventObservers, (plugin) => {
      let ext = [viewPlugin.of(plugin)];
      if (deco)
        ext.push(decorations.of((view) => {
          let pluginInst = view.plugin(plugin);
          return pluginInst ? deco(pluginInst) : Decoration.none;
        }));
      if (provide)
        ext.push(provide(plugin));
      return ext;
    });
  }
  /**
  Create a plugin for a class whose constructor takes a single
  editor view as argument.
  */
  static fromClass(cls, spec) {
    return _ViewPlugin.define((view) => new cls(view), spec);
  }
};
var PluginInstance = class {
  constructor(spec) {
    this.spec = spec;
    this.mustUpdate = null;
    this.value = null;
  }
  update(view) {
    if (!this.value) {
      if (this.spec) {
        try {
          this.value = this.spec.create(view);
        } catch (e) {
          logException(view.state, e, "CodeMirror plugin crashed");
          this.deactivate();
        }
      }
    } else if (this.mustUpdate) {
      let update = this.mustUpdate;
      this.mustUpdate = null;
      if (this.value.update) {
        try {
          this.value.update(update);
        } catch (e) {
          logException(update.state, e, "CodeMirror plugin crashed");
          if (this.value.destroy)
            try {
              this.value.destroy();
            } catch (_) {
            }
          this.deactivate();
        }
      }
    }
    return this;
  }
  destroy(view) {
    var _a2;
    if ((_a2 = this.value) === null || _a2 === void 0 ? void 0 : _a2.destroy) {
      try {
        this.value.destroy();
      } catch (e) {
        logException(view.state, e, "CodeMirror plugin crashed");
      }
    }
  }
  deactivate() {
    this.spec = this.value = null;
  }
};
var editorAttributes = /* @__PURE__ */ Facet.define();
var contentAttributes = /* @__PURE__ */ Facet.define();
var decorations = /* @__PURE__ */ Facet.define();
var outerDecorations = /* @__PURE__ */ Facet.define();
var atomicRanges = /* @__PURE__ */ Facet.define();
var bidiIsolatedRanges = /* @__PURE__ */ Facet.define();
function getIsolatedRanges(view, line) {
  let isolates = view.state.facet(bidiIsolatedRanges);
  if (!isolates.length)
    return isolates;
  let sets = isolates.map((i) => i instanceof Function ? i(view) : i);
  let result = [];
  RangeSet.spans(sets, line.from, line.to, {
    point() {
    },
    span(fromDoc, toDoc, active, open) {
      let from = fromDoc - line.from, to = toDoc - line.from;
      let level = result;
      for (let i = active.length - 1; i >= 0; i--, open--) {
        let direction = active[i].spec.bidiIsolate, update;
        if (direction == null)
          direction = autoDirection(line.text, from, to);
        if (open > 0 && level.length && (update = level[level.length - 1]).to == from && update.direction == direction) {
          update.to = to;
          level = update.inner;
        } else {
          let add = { from, to, direction, inner: [] };
          level.push(add);
          level = add.inner;
        }
      }
    }
  });
  return result;
}
var scrollMargins = /* @__PURE__ */ Facet.define();
function getScrollMargins(view) {
  let left = 0, right = 0, top2 = 0, bottom = 0;
  for (let source of view.state.facet(scrollMargins)) {
    let m = source(view);
    if (m) {
      if (m.left != null)
        left = Math.max(left, m.left);
      if (m.right != null)
        right = Math.max(right, m.right);
      if (m.top != null)
        top2 = Math.max(top2, m.top);
      if (m.bottom != null)
        bottom = Math.max(bottom, m.bottom);
    }
  }
  return { left, right, top: top2, bottom };
}
var styleModule = /* @__PURE__ */ Facet.define();
var ChangedRange = class _ChangedRange {
  constructor(fromA, toA, fromB, toB) {
    this.fromA = fromA;
    this.toA = toA;
    this.fromB = fromB;
    this.toB = toB;
  }
  join(other) {
    return new _ChangedRange(Math.min(this.fromA, other.fromA), Math.max(this.toA, other.toA), Math.min(this.fromB, other.fromB), Math.max(this.toB, other.toB));
  }
  addToSet(set) {
    let i = set.length, me = this;
    for (; i > 0; i--) {
      let range = set[i - 1];
      if (range.fromA > me.toA)
        continue;
      if (range.toA < me.fromA)
        break;
      me = me.join(range);
      set.splice(i - 1, 1);
    }
    set.splice(i, 0, me);
    return set;
  }
  static extendWithRanges(diff, ranges) {
    if (ranges.length == 0)
      return diff;
    let result = [];
    for (let dI = 0, rI = 0, posA = 0, posB = 0; ; dI++) {
      let next = dI == diff.length ? null : diff[dI], off = posA - posB;
      let end = next ? next.fromB : 1e9;
      while (rI < ranges.length && ranges[rI] < end) {
        let from = ranges[rI], to = ranges[rI + 1];
        let fromB = Math.max(posB, from), toB = Math.min(end, to);
        if (fromB <= toB)
          new _ChangedRange(fromB + off, toB + off, fromB, toB).addToSet(result);
        if (to > end)
          break;
        else
          rI += 2;
      }
      if (!next)
        return result;
      new _ChangedRange(next.fromA, next.toA, next.fromB, next.toB).addToSet(result);
      posA = next.toA;
      posB = next.toB;
    }
  }
};
var ViewUpdate = class _ViewUpdate {
  constructor(view, state, transactions) {
    this.view = view;
    this.state = state;
    this.transactions = transactions;
    this.flags = 0;
    this.startState = view.state;
    this.changes = ChangeSet.empty(this.startState.doc.length);
    for (let tr of transactions)
      this.changes = this.changes.compose(tr.changes);
    let changedRanges = [];
    this.changes.iterChangedRanges((fromA, toA, fromB, toB) => changedRanges.push(new ChangedRange(fromA, toA, fromB, toB)));
    this.changedRanges = changedRanges;
  }
  /**
  @internal
  */
  static create(view, state, transactions) {
    return new _ViewUpdate(view, state, transactions);
  }
  /**
  Tells you whether the [viewport](https://codemirror.net/6/docs/ref/#view.EditorView.viewport) or
  [visible ranges](https://codemirror.net/6/docs/ref/#view.EditorView.visibleRanges) changed in this
  update.
  */
  get viewportChanged() {
    return (this.flags & 4) > 0;
  }
  /**
  Indicates whether the height of a block element in the editor
  changed in this update.
  */
  get heightChanged() {
    return (this.flags & 2) > 0;
  }
  /**
  Returns true when the document was modified or the size of the
  editor, or elements within the editor, changed.
  */
  get geometryChanged() {
    return this.docChanged || (this.flags & (8 | 2)) > 0;
  }
  /**
  True when this update indicates a focus change.
  */
  get focusChanged() {
    return (this.flags & 1) > 0;
  }
  /**
  Whether the document changed in this update.
  */
  get docChanged() {
    return !this.changes.empty;
  }
  /**
  Whether the selection was explicitly set in this update.
  */
  get selectionSet() {
    return this.transactions.some((tr) => tr.selection);
  }
  /**
  @internal
  */
  get empty() {
    return this.flags == 0 && this.transactions.length == 0;
  }
};
var DocView = class extends ContentView {
  get length() {
    return this.view.state.doc.length;
  }
  constructor(view) {
    super();
    this.view = view;
    this.decorations = [];
    this.dynamicDecorationMap = [];
    this.domChanged = null;
    this.hasComposition = null;
    this.markedForComposition = /* @__PURE__ */ new Set();
    this.lastCompositionAfterCursor = false;
    this.minWidth = 0;
    this.minWidthFrom = 0;
    this.minWidthTo = 0;
    this.impreciseAnchor = null;
    this.impreciseHead = null;
    this.forceSelection = false;
    this.lastUpdate = Date.now();
    this.setDOM(view.contentDOM);
    this.children = [new LineView()];
    this.children[0].setParent(this);
    this.updateDeco();
    this.updateInner([new ChangedRange(0, 0, 0, view.state.doc.length)], 0, null);
  }
  // Update the document view to a given state.
  update(update) {
    var _a2;
    let changedRanges = update.changedRanges;
    if (this.minWidth > 0 && changedRanges.length) {
      if (!changedRanges.every(({ fromA, toA }) => toA < this.minWidthFrom || fromA > this.minWidthTo)) {
        this.minWidth = this.minWidthFrom = this.minWidthTo = 0;
      } else {
        this.minWidthFrom = update.changes.mapPos(this.minWidthFrom, 1);
        this.minWidthTo = update.changes.mapPos(this.minWidthTo, 1);
      }
    }
    let readCompositionAt = -1;
    if (this.view.inputState.composing >= 0) {
      if ((_a2 = this.domChanged) === null || _a2 === void 0 ? void 0 : _a2.newSel)
        readCompositionAt = this.domChanged.newSel.head;
      else if (!touchesComposition(update.changes, this.hasComposition) && !update.selectionSet)
        readCompositionAt = update.state.selection.main.head;
    }
    let composition = readCompositionAt > -1 ? findCompositionRange(this.view, update.changes, readCompositionAt) : null;
    this.domChanged = null;
    if (this.hasComposition) {
      this.markedForComposition.clear();
      let { from, to } = this.hasComposition;
      changedRanges = new ChangedRange(from, to, update.changes.mapPos(from, -1), update.changes.mapPos(to, 1)).addToSet(changedRanges.slice());
    }
    this.hasComposition = composition ? { from: composition.range.fromB, to: composition.range.toB } : null;
    if ((browser.ie || browser.chrome) && !composition && update && update.state.doc.lines != update.startState.doc.lines)
      this.forceSelection = true;
    let prevDeco = this.decorations, deco = this.updateDeco();
    let decoDiff = findChangedDeco(prevDeco, deco, update.changes);
    changedRanges = ChangedRange.extendWithRanges(changedRanges, decoDiff);
    if (!(this.flags & 7) && changedRanges.length == 0) {
      return false;
    } else {
      this.updateInner(changedRanges, update.startState.doc.length, composition);
      if (update.transactions.length)
        this.lastUpdate = Date.now();
      return true;
    }
  }
  // Used by update and the constructor do perform the actual DOM
  // update
  updateInner(changes, oldLength, composition) {
    this.view.viewState.mustMeasureContent = true;
    this.updateChildren(changes, oldLength, composition);
    let { observer } = this.view;
    observer.ignore(() => {
      this.dom.style.height = this.view.viewState.contentHeight / this.view.scaleY + "px";
      this.dom.style.flexBasis = this.minWidth ? this.minWidth + "px" : "";
      let track = browser.chrome || browser.ios ? { node: observer.selectionRange.focusNode, written: false } : void 0;
      this.sync(this.view, track);
      this.flags &= ~7;
      if (track && (track.written || observer.selectionRange.focusNode != track.node))
        this.forceSelection = true;
      this.dom.style.height = "";
    });
    this.markedForComposition.forEach(
      (cView) => cView.flags &= ~8
      /* ViewFlag.Composition */
    );
    let gaps = [];
    if (this.view.viewport.from || this.view.viewport.to < this.view.state.doc.length) {
      for (let child of this.children)
        if (child instanceof BlockWidgetView && child.widget instanceof BlockGapWidget)
          gaps.push(child.dom);
    }
    observer.updateGaps(gaps);
  }
  updateChildren(changes, oldLength, composition) {
    let ranges = composition ? composition.range.addToSet(changes.slice()) : changes;
    let cursor = this.childCursor(oldLength);
    for (let i = ranges.length - 1; ; i--) {
      let next = i >= 0 ? ranges[i] : null;
      if (!next)
        break;
      let { fromA, toA, fromB, toB } = next, content2, breakAtStart, openStart, openEnd;
      if (composition && composition.range.fromB < toB && composition.range.toB > fromB) {
        let before = ContentBuilder.build(this.view.state.doc, fromB, composition.range.fromB, this.decorations, this.dynamicDecorationMap);
        let after = ContentBuilder.build(this.view.state.doc, composition.range.toB, toB, this.decorations, this.dynamicDecorationMap);
        breakAtStart = before.breakAtStart;
        openStart = before.openStart;
        openEnd = after.openEnd;
        let compLine = this.compositionView(composition);
        if (after.breakAtStart) {
          compLine.breakAfter = 1;
        } else if (after.content.length && compLine.merge(compLine.length, compLine.length, after.content[0], false, after.openStart, 0)) {
          compLine.breakAfter = after.content[0].breakAfter;
          after.content.shift();
        }
        if (before.content.length && compLine.merge(0, 0, before.content[before.content.length - 1], true, 0, before.openEnd)) {
          before.content.pop();
        }
        content2 = before.content.concat(compLine).concat(after.content);
      } else {
        ({ content: content2, breakAtStart, openStart, openEnd } = ContentBuilder.build(this.view.state.doc, fromB, toB, this.decorations, this.dynamicDecorationMap));
      }
      let { i: toI, off: toOff } = cursor.findPos(toA, 1);
      let { i: fromI, off: fromOff } = cursor.findPos(fromA, -1);
      replaceRange(this, fromI, fromOff, toI, toOff, content2, breakAtStart, openStart, openEnd);
    }
    if (composition)
      this.fixCompositionDOM(composition);
  }
  compositionView(composition) {
    let cur = new TextView(composition.text.nodeValue);
    cur.flags |= 8;
    for (let { deco } of composition.marks)
      cur = new MarkView(deco, [cur], cur.length);
    let line = new LineView();
    line.append(cur, 0);
    return line;
  }
  fixCompositionDOM(composition) {
    let fix = (dom, cView2) => {
      cView2.flags |= 8 | (cView2.children.some(
        (c) => c.flags & 7
        /* ViewFlag.Dirty */
      ) ? 1 : 0);
      this.markedForComposition.add(cView2);
      let prev = ContentView.get(dom);
      if (prev && prev != cView2)
        prev.dom = null;
      cView2.setDOM(dom);
    };
    let pos = this.childPos(composition.range.fromB, 1);
    let cView = this.children[pos.i];
    fix(composition.line, cView);
    for (let i = composition.marks.length - 1; i >= -1; i--) {
      pos = cView.childPos(pos.off, 1);
      cView = cView.children[pos.i];
      fix(i >= 0 ? composition.marks[i].node : composition.text, cView);
    }
  }
  // Sync the DOM selection to this.state.selection
  updateSelection(mustRead = false, fromPointer = false) {
    if (mustRead || !this.view.observer.selectionRange.focusNode)
      this.view.observer.readSelectionRange();
    let activeElt = this.view.root.activeElement, focused = activeElt == this.dom;
    let selectionNotFocus = !focused && hasSelection(this.dom, this.view.observer.selectionRange) && !(activeElt && this.dom.contains(activeElt));
    if (!(focused || fromPointer || selectionNotFocus))
      return;
    let force = this.forceSelection;
    this.forceSelection = false;
    let main = this.view.state.selection.main;
    let anchor = this.moveToLine(this.domAtPos(main.anchor));
    let head = main.empty ? anchor : this.moveToLine(this.domAtPos(main.head));
    if (browser.gecko && main.empty && !this.hasComposition && betweenUneditable(anchor)) {
      let dummy = document.createTextNode("");
      this.view.observer.ignore(() => anchor.node.insertBefore(dummy, anchor.node.childNodes[anchor.offset] || null));
      anchor = head = new DOMPos(dummy, 0);
      force = true;
    }
    let domSel = this.view.observer.selectionRange;
    if (force || !domSel.focusNode || (!isEquivalentPosition(anchor.node, anchor.offset, domSel.anchorNode, domSel.anchorOffset) || !isEquivalentPosition(head.node, head.offset, domSel.focusNode, domSel.focusOffset)) && !this.suppressWidgetCursorChange(domSel, main)) {
      this.view.observer.ignore(() => {
        if (browser.android && browser.chrome && this.dom.contains(domSel.focusNode) && inUneditable(domSel.focusNode, this.dom)) {
          this.dom.blur();
          this.dom.focus({ preventScroll: true });
        }
        let rawSel = getSelection(this.view.root);
        if (!rawSel) ;
        else if (main.empty) {
          if (browser.gecko) {
            let nextTo = nextToUneditable(anchor.node, anchor.offset);
            if (nextTo && nextTo != (1 | 2)) {
              let text = (nextTo == 1 ? textNodeBefore : textNodeAfter)(anchor.node, anchor.offset);
              if (text)
                anchor = new DOMPos(text.node, text.offset);
            }
          }
          rawSel.collapse(anchor.node, anchor.offset);
          if (main.bidiLevel != null && rawSel.caretBidiLevel !== void 0)
            rawSel.caretBidiLevel = main.bidiLevel;
        } else if (rawSel.extend) {
          rawSel.collapse(anchor.node, anchor.offset);
          try {
            rawSel.extend(head.node, head.offset);
          } catch (_) {
          }
        } else {
          let range = document.createRange();
          if (main.anchor > main.head)
            [anchor, head] = [head, anchor];
          range.setEnd(head.node, head.offset);
          range.setStart(anchor.node, anchor.offset);
          rawSel.removeAllRanges();
          rawSel.addRange(range);
        }
        if (selectionNotFocus && this.view.root.activeElement == this.dom) {
          this.dom.blur();
          if (activeElt)
            activeElt.focus();
        }
      });
      this.view.observer.setSelectionRange(anchor, head);
    }
    this.impreciseAnchor = anchor.precise ? null : new DOMPos(domSel.anchorNode, domSel.anchorOffset);
    this.impreciseHead = head.precise ? null : new DOMPos(domSel.focusNode, domSel.focusOffset);
  }
  // If a zero-length widget is inserted next to the cursor during
  // composition, avoid moving it across it and disrupting the
  // composition.
  suppressWidgetCursorChange(sel, cursor) {
    return this.hasComposition && cursor.empty && isEquivalentPosition(sel.focusNode, sel.focusOffset, sel.anchorNode, sel.anchorOffset) && this.posFromDOM(sel.focusNode, sel.focusOffset) == cursor.head;
  }
  enforceCursorAssoc() {
    if (this.hasComposition)
      return;
    let { view } = this, cursor = view.state.selection.main;
    let sel = getSelection(view.root);
    let { anchorNode, anchorOffset } = view.observer.selectionRange;
    if (!sel || !cursor.empty || !cursor.assoc || !sel.modify)
      return;
    let line = LineView.find(this, cursor.head);
    if (!line)
      return;
    let lineStart = line.posAtStart;
    if (cursor.head == lineStart || cursor.head == lineStart + line.length)
      return;
    let before = this.coordsAt(cursor.head, -1), after = this.coordsAt(cursor.head, 1);
    if (!before || !after || before.bottom > after.top)
      return;
    let dom = this.domAtPos(cursor.head + cursor.assoc);
    sel.collapse(dom.node, dom.offset);
    sel.modify("move", cursor.assoc < 0 ? "forward" : "backward", "lineboundary");
    view.observer.readSelectionRange();
    let newRange = view.observer.selectionRange;
    if (view.docView.posFromDOM(newRange.anchorNode, newRange.anchorOffset) != cursor.from)
      sel.collapse(anchorNode, anchorOffset);
  }
  // If a position is in/near a block widget, move it to a nearby text
  // line, since we don't want the cursor inside a block widget.
  moveToLine(pos) {
    let dom = this.dom, newPos;
    if (pos.node != dom)
      return pos;
    for (let i = pos.offset; !newPos && i < dom.childNodes.length; i++) {
      let view = ContentView.get(dom.childNodes[i]);
      if (view instanceof LineView)
        newPos = view.domAtPos(0);
    }
    for (let i = pos.offset - 1; !newPos && i >= 0; i--) {
      let view = ContentView.get(dom.childNodes[i]);
      if (view instanceof LineView)
        newPos = view.domAtPos(view.length);
    }
    return newPos ? new DOMPos(newPos.node, newPos.offset, true) : pos;
  }
  nearest(dom) {
    for (let cur = dom; cur; ) {
      let domView = ContentView.get(cur);
      if (domView && domView.rootView == this)
        return domView;
      cur = cur.parentNode;
    }
    return null;
  }
  posFromDOM(node, offset) {
    let view = this.nearest(node);
    if (!view)
      throw new RangeError("Trying to find position for a DOM position outside of the document");
    return view.localPosFromDOM(node, offset) + view.posAtStart;
  }
  domAtPos(pos) {
    let { i, off } = this.childCursor().findPos(pos, -1);
    for (; i < this.children.length - 1; ) {
      let child = this.children[i];
      if (off < child.length || child instanceof LineView)
        break;
      i++;
      off = 0;
    }
    return this.children[i].domAtPos(off);
  }
  coordsAt(pos, side) {
    let best = null, bestPos = 0;
    for (let off = this.length, i = this.children.length - 1; i >= 0; i--) {
      let child = this.children[i], end = off - child.breakAfter, start = end - child.length;
      if (end < pos)
        break;
      if (start <= pos && (start < pos || child.covers(-1)) && (end > pos || child.covers(1)) && (!best || child instanceof LineView && !(best instanceof LineView && side >= 0))) {
        best = child;
        bestPos = start;
      }
      off = start;
    }
    return best ? best.coordsAt(pos - bestPos, side) : null;
  }
  coordsForChar(pos) {
    let { i, off } = this.childPos(pos, 1), child = this.children[i];
    if (!(child instanceof LineView))
      return null;
    while (child.children.length) {
      let { i: i2, off: childOff } = child.childPos(off, 1);
      for (; ; i2++) {
        if (i2 == child.children.length)
          return null;
        if ((child = child.children[i2]).length)
          break;
      }
      off = childOff;
    }
    if (!(child instanceof TextView))
      return null;
    let end = findClusterBreak(child.text, off);
    if (end == off)
      return null;
    let rects = textRange(child.dom, off, end).getClientRects();
    for (let i2 = 0; i2 < rects.length; i2++) {
      let rect = rects[i2];
      if (i2 == rects.length - 1 || rect.top < rect.bottom && rect.left < rect.right)
        return rect;
    }
    return null;
  }
  measureVisibleLineHeights(viewport) {
    let result = [], { from, to } = viewport;
    let contentWidth = this.view.contentDOM.clientWidth;
    let isWider = contentWidth > Math.max(this.view.scrollDOM.clientWidth, this.minWidth) + 1;
    let widest = -1, ltr = this.view.textDirection == Direction.LTR;
    for (let pos = 0, i = 0; i < this.children.length; i++) {
      let child = this.children[i], end = pos + child.length;
      if (end > to)
        break;
      if (pos >= from) {
        let childRect = child.dom.getBoundingClientRect();
        result.push(childRect.height);
        if (isWider) {
          let last = child.dom.lastChild;
          let rects = last ? clientRectsFor(last) : [];
          if (rects.length) {
            let rect = rects[rects.length - 1];
            let width = ltr ? rect.right - childRect.left : childRect.right - rect.left;
            if (width > widest) {
              widest = width;
              this.minWidth = contentWidth;
              this.minWidthFrom = pos;
              this.minWidthTo = end;
            }
          }
        }
      }
      pos = end + child.breakAfter;
    }
    return result;
  }
  textDirectionAt(pos) {
    let { i } = this.childPos(pos, 1);
    return getComputedStyle(this.children[i].dom).direction == "rtl" ? Direction.RTL : Direction.LTR;
  }
  measureTextSize() {
    for (let child of this.children) {
      if (child instanceof LineView) {
        let measure = child.measureTextSize();
        if (measure)
          return measure;
      }
    }
    let dummy = document.createElement("div"), lineHeight, charWidth, textHeight;
    dummy.className = "cm-line";
    dummy.style.width = "99999px";
    dummy.style.position = "absolute";
    dummy.textContent = "abc def ghi jkl mno pqr stu";
    this.view.observer.ignore(() => {
      this.dom.appendChild(dummy);
      let rect = clientRectsFor(dummy.firstChild)[0];
      lineHeight = dummy.getBoundingClientRect().height;
      charWidth = rect ? rect.width / 27 : 7;
      textHeight = rect ? rect.height : lineHeight;
      dummy.remove();
    });
    return { lineHeight, charWidth, textHeight };
  }
  childCursor(pos = this.length) {
    let i = this.children.length;
    if (i)
      pos -= this.children[--i].length;
    return new ChildCursor(this.children, pos, i);
  }
  computeBlockGapDeco() {
    let deco = [], vs = this.view.viewState;
    for (let pos = 0, i = 0; ; i++) {
      let next = i == vs.viewports.length ? null : vs.viewports[i];
      let end = next ? next.from - 1 : this.length;
      if (end > pos) {
        let height = (vs.lineBlockAt(end).bottom - vs.lineBlockAt(pos).top) / this.view.scaleY;
        deco.push(Decoration.replace({
          widget: new BlockGapWidget(height),
          block: true,
          inclusive: true,
          isBlockGap: true
        }).range(pos, end));
      }
      if (!next)
        break;
      pos = next.to + 1;
    }
    return Decoration.set(deco);
  }
  updateDeco() {
    let i = 0;
    let allDeco = this.view.state.facet(decorations).map((d) => {
      let dynamic = this.dynamicDecorationMap[i++] = typeof d == "function";
      return dynamic ? d(this.view) : d;
    });
    let dynamicOuter = false, outerDeco = this.view.state.facet(outerDecorations).map((d, i2) => {
      let dynamic = typeof d == "function";
      if (dynamic)
        dynamicOuter = true;
      return dynamic ? d(this.view) : d;
    });
    if (outerDeco.length) {
      this.dynamicDecorationMap[i++] = dynamicOuter;
      allDeco.push(RangeSet.join(outerDeco));
    }
    this.decorations = [
      ...allDeco,
      this.computeBlockGapDeco(),
      this.view.viewState.lineGapDeco
    ];
    while (i < this.decorations.length)
      this.dynamicDecorationMap[i++] = false;
    return this.decorations;
  }
  scrollIntoView(target) {
    if (target.isSnapshot) {
      let ref = this.view.viewState.lineBlockAt(target.range.head);
      this.view.scrollDOM.scrollTop = ref.top - target.yMargin;
      this.view.scrollDOM.scrollLeft = target.xMargin;
      return;
    }
    for (let handler of this.view.state.facet(scrollHandler)) {
      try {
        if (handler(this.view, target.range, target))
          return true;
      } catch (e) {
        logException(this.view.state, e, "scroll handler");
      }
    }
    let { range } = target;
    let rect = this.coordsAt(range.head, range.empty ? range.assoc : range.head > range.anchor ? -1 : 1), other;
    if (!rect)
      return;
    if (!range.empty && (other = this.coordsAt(range.anchor, range.anchor > range.head ? -1 : 1)))
      rect = {
        left: Math.min(rect.left, other.left),
        top: Math.min(rect.top, other.top),
        right: Math.max(rect.right, other.right),
        bottom: Math.max(rect.bottom, other.bottom)
      };
    let margins = getScrollMargins(this.view);
    let targetRect = {
      left: rect.left - margins.left,
      top: rect.top - margins.top,
      right: rect.right + margins.right,
      bottom: rect.bottom + margins.bottom
    };
    let { offsetWidth, offsetHeight } = this.view.scrollDOM;
    scrollRectIntoView(this.view.scrollDOM, targetRect, range.head < range.anchor ? -1 : 1, target.x, target.y, Math.max(Math.min(target.xMargin, offsetWidth), -offsetWidth), Math.max(Math.min(target.yMargin, offsetHeight), -offsetHeight), this.view.textDirection == Direction.LTR);
  }
};
function betweenUneditable(pos) {
  return pos.node.nodeType == 1 && pos.node.firstChild && (pos.offset == 0 || pos.node.childNodes[pos.offset - 1].contentEditable == "false") && (pos.offset == pos.node.childNodes.length || pos.node.childNodes[pos.offset].contentEditable == "false");
}
var BlockGapWidget = class extends WidgetType {
  constructor(height) {
    super();
    this.height = height;
  }
  toDOM() {
    let elt = document.createElement("div");
    elt.className = "cm-gap";
    this.updateDOM(elt);
    return elt;
  }
  eq(other) {
    return other.height == this.height;
  }
  updateDOM(elt) {
    elt.style.height = this.height + "px";
    return true;
  }
  get editable() {
    return true;
  }
  get estimatedHeight() {
    return this.height;
  }
  ignoreEvent() {
    return false;
  }
};
function findCompositionNode(view, headPos) {
  let sel = view.observer.selectionRange;
  if (!sel.focusNode)
    return null;
  let textBefore = textNodeBefore(sel.focusNode, sel.focusOffset);
  let textAfter = textNodeAfter(sel.focusNode, sel.focusOffset);
  let textNode = textBefore || textAfter;
  if (textAfter && textBefore && textAfter.node != textBefore.node) {
    let descAfter = ContentView.get(textAfter.node);
    if (!descAfter || descAfter instanceof TextView && descAfter.text != textAfter.node.nodeValue) {
      textNode = textAfter;
    } else if (view.docView.lastCompositionAfterCursor) {
      let descBefore = ContentView.get(textBefore.node);
      if (!(!descBefore || descBefore instanceof TextView && descBefore.text != textBefore.node.nodeValue))
        textNode = textAfter;
    }
  }
  view.docView.lastCompositionAfterCursor = textNode != textBefore;
  if (!textNode)
    return null;
  let from = headPos - textNode.offset;
  return { from, to: from + textNode.node.nodeValue.length, node: textNode.node };
}
function findCompositionRange(view, changes, headPos) {
  let found = findCompositionNode(view, headPos);
  if (!found)
    return null;
  let { node: textNode, from, to } = found, text = textNode.nodeValue;
  if (/[\n\r]/.test(text))
    return null;
  if (view.state.doc.sliceString(found.from, found.to) != text)
    return null;
  let inv = changes.invertedDesc;
  let range = new ChangedRange(inv.mapPos(from), inv.mapPos(to), from, to);
  let marks2 = [];
  for (let parent = textNode.parentNode; ; parent = parent.parentNode) {
    let parentView = ContentView.get(parent);
    if (parentView instanceof MarkView)
      marks2.push({ node: parent, deco: parentView.mark });
    else if (parentView instanceof LineView || parent.nodeName == "DIV" && parent.parentNode == view.contentDOM)
      return { range, text: textNode, marks: marks2, line: parent };
    else if (parent != view.contentDOM)
      marks2.push({ node: parent, deco: new MarkDecoration({
        inclusive: true,
        attributes: getAttrs(parent),
        tagName: parent.tagName.toLowerCase()
      }) });
    else
      return null;
  }
}
function nextToUneditable(node, offset) {
  if (node.nodeType != 1)
    return 0;
  return (offset && node.childNodes[offset - 1].contentEditable == "false" ? 1 : 0) | (offset < node.childNodes.length && node.childNodes[offset].contentEditable == "false" ? 2 : 0);
}
var DecorationComparator$1 = class DecorationComparator {
  constructor() {
    this.changes = [];
  }
  compareRange(from, to) {
    addRange(from, to, this.changes);
  }
  comparePoint(from, to) {
    addRange(from, to, this.changes);
  }
};
function findChangedDeco(a, b, diff) {
  let comp = new DecorationComparator$1();
  RangeSet.compare(a, b, diff, comp);
  return comp.changes;
}
function inUneditable(node, inside2) {
  for (let cur = node; cur && cur != inside2; cur = cur.assignedSlot || cur.parentNode) {
    if (cur.nodeType == 1 && cur.contentEditable == "false") {
      return true;
    }
  }
  return false;
}
function touchesComposition(changes, composition) {
  let touched = false;
  if (composition)
    changes.iterChangedRanges((from, to) => {
      if (from < composition.to && to > composition.from)
        touched = true;
    });
  return touched;
}
function groupAt(state, pos, bias = 1) {
  let categorize = state.charCategorizer(pos);
  let line = state.doc.lineAt(pos), linePos = pos - line.from;
  if (line.length == 0)
    return EditorSelection.cursor(pos);
  if (linePos == 0)
    bias = 1;
  else if (linePos == line.length)
    bias = -1;
  let from = linePos, to = linePos;
  if (bias < 0)
    from = findClusterBreak(line.text, linePos, false);
  else
    to = findClusterBreak(line.text, linePos);
  let cat = categorize(line.text.slice(from, to));
  while (from > 0) {
    let prev = findClusterBreak(line.text, from, false);
    if (categorize(line.text.slice(prev, from)) != cat)
      break;
    from = prev;
  }
  while (to < line.length) {
    let next = findClusterBreak(line.text, to);
    if (categorize(line.text.slice(to, next)) != cat)
      break;
    to = next;
  }
  return EditorSelection.range(from + line.from, to + line.from);
}
function getdx(x, rect) {
  return rect.left > x ? rect.left - x : Math.max(0, x - rect.right);
}
function getdy(y, rect) {
  return rect.top > y ? rect.top - y : Math.max(0, y - rect.bottom);
}
function yOverlap(a, b) {
  return a.top < b.bottom - 1 && a.bottom > b.top + 1;
}
function upTop(rect, top2) {
  return top2 < rect.top ? { top: top2, left: rect.left, right: rect.right, bottom: rect.bottom } : rect;
}
function upBot(rect, bottom) {
  return bottom > rect.bottom ? { top: rect.top, left: rect.left, right: rect.right, bottom } : rect;
}
function domPosAtCoords(parent, x, y) {
  let closest, closestRect, closestX, closestY, closestOverlap = false;
  let above, below, aboveRect, belowRect;
  for (let child = parent.firstChild; child; child = child.nextSibling) {
    let rects = clientRectsFor(child);
    for (let i = 0; i < rects.length; i++) {
      let rect = rects[i];
      if (closestRect && yOverlap(closestRect, rect))
        rect = upTop(upBot(rect, closestRect.bottom), closestRect.top);
      let dx = getdx(x, rect), dy = getdy(y, rect);
      if (dx == 0 && dy == 0)
        return child.nodeType == 3 ? domPosInText(child, x, y) : domPosAtCoords(child, x, y);
      if (!closest || closestY > dy || closestY == dy && closestX > dx) {
        closest = child;
        closestRect = rect;
        closestX = dx;
        closestY = dy;
        let side = dy ? y < rect.top ? -1 : 1 : dx ? x < rect.left ? -1 : 1 : 0;
        closestOverlap = !side || (side > 0 ? i < rects.length - 1 : i > 0);
      }
      if (dx == 0) {
        if (y > rect.bottom && (!aboveRect || aboveRect.bottom < rect.bottom)) {
          above = child;
          aboveRect = rect;
        } else if (y < rect.top && (!belowRect || belowRect.top > rect.top)) {
          below = child;
          belowRect = rect;
        }
      } else if (aboveRect && yOverlap(aboveRect, rect)) {
        aboveRect = upBot(aboveRect, rect.bottom);
      } else if (belowRect && yOverlap(belowRect, rect)) {
        belowRect = upTop(belowRect, rect.top);
      }
    }
  }
  if (aboveRect && aboveRect.bottom >= y) {
    closest = above;
    closestRect = aboveRect;
  } else if (belowRect && belowRect.top <= y) {
    closest = below;
    closestRect = belowRect;
  }
  if (!closest)
    return { node: parent, offset: 0 };
  let clipX = Math.max(closestRect.left, Math.min(closestRect.right, x));
  if (closest.nodeType == 3)
    return domPosInText(closest, clipX, y);
  if (closestOverlap && closest.contentEditable != "false")
    return domPosAtCoords(closest, clipX, y);
  let offset = Array.prototype.indexOf.call(parent.childNodes, closest) + (x >= (closestRect.left + closestRect.right) / 2 ? 1 : 0);
  return { node: parent, offset };
}
function domPosInText(node, x, y) {
  let len = node.nodeValue.length;
  let closestOffset = -1, closestDY = 1e9, generalSide = 0;
  for (let i = 0; i < len; i++) {
    let rects = textRange(node, i, i + 1).getClientRects();
    for (let j = 0; j < rects.length; j++) {
      let rect = rects[j];
      if (rect.top == rect.bottom)
        continue;
      if (!generalSide)
        generalSide = x - rect.left;
      let dy = (rect.top > y ? rect.top - y : y - rect.bottom) - 1;
      if (rect.left - 1 <= x && rect.right + 1 >= x && dy < closestDY) {
        let right = x >= (rect.left + rect.right) / 2, after = right;
        if (browser.chrome || browser.gecko) {
          let rectBefore = textRange(node, i).getBoundingClientRect();
          if (rectBefore.left == rect.right)
            after = !right;
        }
        if (dy <= 0)
          return { node, offset: i + (after ? 1 : 0) };
        closestOffset = i + (after ? 1 : 0);
        closestDY = dy;
      }
    }
  }
  return { node, offset: closestOffset > -1 ? closestOffset : generalSide > 0 ? node.nodeValue.length : 0 };
}
function posAtCoords(view, coords, precise, bias = -1) {
  var _a2, _b;
  let content2 = view.contentDOM.getBoundingClientRect(), docTop = content2.top + view.viewState.paddingTop;
  let block, { docHeight } = view.viewState;
  let { x, y } = coords, yOffset = y - docTop;
  if (yOffset < 0)
    return 0;
  if (yOffset > docHeight)
    return view.state.doc.length;
  for (let halfLine = view.viewState.heightOracle.textHeight / 2, bounced = false; ; ) {
    block = view.elementAtHeight(yOffset);
    if (block.type == BlockType.Text)
      break;
    for (; ; ) {
      yOffset = bias > 0 ? block.bottom + halfLine : block.top - halfLine;
      if (yOffset >= 0 && yOffset <= docHeight)
        break;
      if (bounced)
        return precise ? null : 0;
      bounced = true;
      bias = -bias;
    }
  }
  y = docTop + yOffset;
  let lineStart = block.from;
  if (lineStart < view.viewport.from)
    return view.viewport.from == 0 ? 0 : precise ? null : posAtCoordsImprecise(view, content2, block, x, y);
  if (lineStart > view.viewport.to)
    return view.viewport.to == view.state.doc.length ? view.state.doc.length : precise ? null : posAtCoordsImprecise(view, content2, block, x, y);
  let doc2 = view.dom.ownerDocument;
  let root2 = view.root.elementFromPoint ? view.root : doc2;
  let element = root2.elementFromPoint(x, y);
  if (element && !view.contentDOM.contains(element))
    element = null;
  if (!element) {
    x = Math.max(content2.left + 1, Math.min(content2.right - 1, x));
    element = root2.elementFromPoint(x, y);
    if (element && !view.contentDOM.contains(element))
      element = null;
  }
  let node, offset = -1;
  if (element && ((_a2 = view.docView.nearest(element)) === null || _a2 === void 0 ? void 0 : _a2.isEditable) != false) {
    if (doc2.caretPositionFromPoint) {
      let pos = doc2.caretPositionFromPoint(x, y);
      if (pos)
        ({ offsetNode: node, offset } = pos);
    } else if (doc2.caretRangeFromPoint) {
      let range = doc2.caretRangeFromPoint(x, y);
      if (range) {
        ({ startContainer: node, startOffset: offset } = range);
        if (!view.contentDOM.contains(node) || browser.safari && isSuspiciousSafariCaretResult(node, offset, x) || browser.chrome && isSuspiciousChromeCaretResult(node, offset, x))
          node = void 0;
      }
    }
  }
  if (!node || !view.docView.dom.contains(node)) {
    let line = LineView.find(view.docView, lineStart);
    if (!line)
      return yOffset > block.top + block.height / 2 ? block.to : block.from;
    ({ node, offset } = domPosAtCoords(line.dom, x, y));
  }
  let nearest2 = view.docView.nearest(node);
  if (!nearest2)
    return null;
  if (nearest2.isWidget && ((_b = nearest2.dom) === null || _b === void 0 ? void 0 : _b.nodeType) == 1) {
    let rect = nearest2.dom.getBoundingClientRect();
    return coords.y < rect.top || coords.y <= rect.bottom && coords.x <= (rect.left + rect.right) / 2 ? nearest2.posAtStart : nearest2.posAtEnd;
  } else {
    return nearest2.localPosFromDOM(node, offset) + nearest2.posAtStart;
  }
}
function posAtCoordsImprecise(view, contentRect, block, x, y) {
  let into = Math.round((x - contentRect.left) * view.defaultCharacterWidth);
  if (view.lineWrapping && block.height > view.defaultLineHeight * 1.5) {
    let textHeight = view.viewState.heightOracle.textHeight;
    let line = Math.floor((y - block.top - (view.defaultLineHeight - textHeight) * 0.5) / textHeight);
    into += line * view.viewState.heightOracle.lineLength;
  }
  let content2 = view.state.sliceDoc(block.from, block.to);
  return block.from + findColumn(content2, into, view.state.tabSize);
}
function isSuspiciousSafariCaretResult(node, offset, x) {
  let len;
  if (node.nodeType != 3 || offset != (len = node.nodeValue.length))
    return false;
  for (let next = node.nextSibling; next; next = next.nextSibling)
    if (next.nodeType != 1 || next.nodeName != "BR")
      return false;
  return textRange(node, len - 1, len).getBoundingClientRect().left > x;
}
function isSuspiciousChromeCaretResult(node, offset, x) {
  if (offset != 0)
    return false;
  for (let cur = node; ; ) {
    let parent = cur.parentNode;
    if (!parent || parent.nodeType != 1 || parent.firstChild != cur)
      return false;
    if (parent.classList.contains("cm-line"))
      break;
    cur = parent;
  }
  let rect = node.nodeType == 1 ? node.getBoundingClientRect() : textRange(node, 0, Math.max(node.nodeValue.length, 1)).getBoundingClientRect();
  return x - rect.left > 5;
}
function blockAt(view, pos) {
  let line = view.lineBlockAt(pos);
  if (Array.isArray(line.type))
    for (let l of line.type) {
      if (l.to > pos || l.to == pos && (l.to == line.to || l.type == BlockType.Text))
        return l;
    }
  return line;
}
function moveToLineBoundary(view, start, forward, includeWrap) {
  let line = blockAt(view, start.head);
  let coords = !includeWrap || line.type != BlockType.Text || !(view.lineWrapping || line.widgetLineBreaks) ? null : view.coordsAtPos(start.assoc < 0 && start.head > line.from ? start.head - 1 : start.head);
  if (coords) {
    let editorRect = view.dom.getBoundingClientRect();
    let direction = view.textDirectionAt(line.from);
    let pos = view.posAtCoords({
      x: forward == (direction == Direction.LTR) ? editorRect.right - 1 : editorRect.left + 1,
      y: (coords.top + coords.bottom) / 2
    });
    if (pos != null)
      return EditorSelection.cursor(pos, forward ? -1 : 1);
  }
  return EditorSelection.cursor(forward ? line.to : line.from, forward ? -1 : 1);
}
function moveByChar(view, start, forward, by) {
  let line = view.state.doc.lineAt(start.head), spans = view.bidiSpans(line);
  let direction = view.textDirectionAt(line.from);
  for (let cur = start, check = null; ; ) {
    let next = moveVisually(line, spans, direction, cur, forward), char = movedOver;
    if (!next) {
      if (line.number == (forward ? view.state.doc.lines : 1))
        return cur;
      char = "\n";
      line = view.state.doc.line(line.number + (forward ? 1 : -1));
      spans = view.bidiSpans(line);
      next = view.visualLineSide(line, !forward);
    }
    if (!check) {
      if (!by)
        return next;
      check = by(char);
    } else if (!check(char)) {
      return cur;
    }
    cur = next;
  }
}
function byGroup(view, pos, start) {
  let categorize = view.state.charCategorizer(pos);
  let cat = categorize(start);
  return (next) => {
    let nextCat = categorize(next);
    if (cat == CharCategory.Space)
      cat = nextCat;
    return cat == nextCat;
  };
}
function moveVertically(view, start, forward, distance) {
  let startPos = start.head, dir = forward ? 1 : -1;
  if (startPos == (forward ? view.state.doc.length : 0))
    return EditorSelection.cursor(startPos, start.assoc);
  let goal = start.goalColumn, startY;
  let rect = view.contentDOM.getBoundingClientRect();
  let startCoords = view.coordsAtPos(startPos, start.assoc || -1), docTop = view.documentTop;
  if (startCoords) {
    if (goal == null)
      goal = startCoords.left - rect.left;
    startY = dir < 0 ? startCoords.top : startCoords.bottom;
  } else {
    let line = view.viewState.lineBlockAt(startPos);
    if (goal == null)
      goal = Math.min(rect.right - rect.left, view.defaultCharacterWidth * (startPos - line.from));
    startY = (dir < 0 ? line.top : line.bottom) + docTop;
  }
  let resolvedGoal = rect.left + goal;
  let dist2 = distance !== null && distance !== void 0 ? distance : view.viewState.heightOracle.textHeight >> 1;
  for (let extra = 0; ; extra += 10) {
    let curY = startY + (dist2 + extra) * dir;
    let pos = posAtCoords(view, { x: resolvedGoal, y: curY }, false, dir);
    if (curY < rect.top || curY > rect.bottom || (dir < 0 ? pos < startPos : pos > startPos)) {
      let charRect = view.docView.coordsForChar(pos);
      let assoc = !charRect || curY < charRect.top ? -1 : 1;
      return EditorSelection.cursor(pos, assoc, void 0, goal);
    }
  }
}
function skipAtomicRanges(atoms, pos, bias) {
  for (; ; ) {
    let moved = 0;
    for (let set of atoms) {
      set.between(pos - 1, pos + 1, (from, to, value) => {
        if (pos > from && pos < to) {
          let side = moved || bias || (pos - from < to - pos ? -1 : 1);
          pos = side < 0 ? from : to;
          moved = side;
        }
      });
    }
    if (!moved)
      return pos;
  }
}
function skipAtoms(view, oldPos, pos) {
  let newPos = skipAtomicRanges(view.state.facet(atomicRanges).map((f) => f(view)), pos.from, oldPos.head > pos.from ? -1 : 1);
  return newPos == pos.from ? pos : EditorSelection.cursor(newPos, newPos < pos.from ? 1 : -1);
}
var InputState = class {
  setSelectionOrigin(origin) {
    this.lastSelectionOrigin = origin;
    this.lastSelectionTime = Date.now();
  }
  constructor(view) {
    this.view = view;
    this.lastKeyCode = 0;
    this.lastKeyTime = 0;
    this.lastTouchTime = 0;
    this.lastFocusTime = 0;
    this.lastScrollTop = 0;
    this.lastScrollLeft = 0;
    this.pendingIOSKey = void 0;
    this.lastSelectionOrigin = null;
    this.lastSelectionTime = 0;
    this.lastEscPress = 0;
    this.lastContextMenu = 0;
    this.scrollHandlers = [];
    this.handlers = /* @__PURE__ */ Object.create(null);
    this.composing = -1;
    this.compositionFirstChange = null;
    this.compositionEndedAt = 0;
    this.compositionPendingKey = false;
    this.compositionPendingChange = false;
    this.mouseSelection = null;
    this.draggedContent = null;
    this.handleEvent = this.handleEvent.bind(this);
    this.notifiedFocused = view.hasFocus;
    if (browser.safari)
      view.contentDOM.addEventListener("input", () => null);
    if (browser.gecko)
      firefoxCopyCutHack(view.contentDOM.ownerDocument);
  }
  handleEvent(event) {
    if (!eventBelongsToEditor(this.view, event) || this.ignoreDuringComposition(event))
      return;
    if (event.type == "keydown" && this.keydown(event))
      return;
    this.runHandlers(event.type, event);
  }
  runHandlers(type, event) {
    let handlers2 = this.handlers[type];
    if (handlers2) {
      for (let observer of handlers2.observers)
        observer(this.view, event);
      for (let handler of handlers2.handlers) {
        if (event.defaultPrevented)
          break;
        if (handler(this.view, event)) {
          event.preventDefault();
          break;
        }
      }
    }
  }
  ensureHandlers(plugins) {
    let handlers2 = computeHandlers(plugins), prev = this.handlers, dom = this.view.contentDOM;
    for (let type in handlers2)
      if (type != "scroll") {
        let passive = !handlers2[type].handlers.length;
        let exists = prev[type];
        if (exists && passive != !exists.handlers.length) {
          dom.removeEventListener(type, this.handleEvent);
          exists = null;
        }
        if (!exists)
          dom.addEventListener(type, this.handleEvent, { passive });
      }
    for (let type in prev)
      if (type != "scroll" && !handlers2[type])
        dom.removeEventListener(type, this.handleEvent);
    this.handlers = handlers2;
  }
  keydown(event) {
    this.lastKeyCode = event.keyCode;
    this.lastKeyTime = Date.now();
    if (event.keyCode == 9 && Date.now() < this.lastEscPress + 2e3)
      return true;
    if (event.keyCode != 27 && modifierCodes.indexOf(event.keyCode) < 0)
      this.view.inputState.lastEscPress = 0;
    if (browser.android && browser.chrome && !event.synthetic && (event.keyCode == 13 || event.keyCode == 8)) {
      this.view.observer.delayAndroidKey(event.key, event.keyCode);
      return true;
    }
    let pending;
    if (browser.ios && !event.synthetic && !event.altKey && !event.metaKey && ((pending = PendingKeys.find((key) => key.keyCode == event.keyCode)) && !event.ctrlKey || EmacsyPendingKeys.indexOf(event.key) > -1 && event.ctrlKey && !event.shiftKey)) {
      this.pendingIOSKey = pending || event;
      setTimeout(() => this.flushIOSKey(), 250);
      return true;
    }
    if (event.keyCode != 229)
      this.view.observer.forceFlush();
    return false;
  }
  flushIOSKey(change) {
    let key = this.pendingIOSKey;
    if (!key)
      return false;
    if (key.key == "Enter" && change && change.from < change.to && /^\S+$/.test(change.insert.toString()))
      return false;
    this.pendingIOSKey = void 0;
    return dispatchKey(this.view.contentDOM, key.key, key.keyCode, key instanceof KeyboardEvent ? key : void 0);
  }
  ignoreDuringComposition(event) {
    if (!/^key/.test(event.type))
      return false;
    if (this.composing > 0)
      return true;
    if (browser.safari && !browser.ios && this.compositionPendingKey && Date.now() - this.compositionEndedAt < 100) {
      this.compositionPendingKey = false;
      return true;
    }
    return false;
  }
  startMouseSelection(mouseSelection) {
    if (this.mouseSelection)
      this.mouseSelection.destroy();
    this.mouseSelection = mouseSelection;
  }
  update(update) {
    if (this.mouseSelection)
      this.mouseSelection.update(update);
    if (this.draggedContent && update.docChanged)
      this.draggedContent = this.draggedContent.map(update.changes);
    if (update.transactions.length)
      this.lastKeyCode = this.lastSelectionTime = 0;
  }
  destroy() {
    if (this.mouseSelection)
      this.mouseSelection.destroy();
  }
};
function bindHandler(plugin, handler) {
  return (view, event) => {
    try {
      return handler.call(plugin, event, view);
    } catch (e) {
      logException(view.state, e);
    }
  };
}
function computeHandlers(plugins) {
  let result = /* @__PURE__ */ Object.create(null);
  function record(type) {
    return result[type] || (result[type] = { observers: [], handlers: [] });
  }
  for (let plugin of plugins) {
    let spec = plugin.spec;
    if (spec && spec.domEventHandlers)
      for (let type in spec.domEventHandlers) {
        let f = spec.domEventHandlers[type];
        if (f)
          record(type).handlers.push(bindHandler(plugin.value, f));
      }
    if (spec && spec.domEventObservers)
      for (let type in spec.domEventObservers) {
        let f = spec.domEventObservers[type];
        if (f)
          record(type).observers.push(bindHandler(plugin.value, f));
      }
  }
  for (let type in handlers)
    record(type).handlers.push(handlers[type]);
  for (let type in observers)
    record(type).observers.push(observers[type]);
  return result;
}
var PendingKeys = [
  { key: "Backspace", keyCode: 8, inputType: "deleteContentBackward" },
  { key: "Enter", keyCode: 13, inputType: "insertParagraph" },
  { key: "Enter", keyCode: 13, inputType: "insertLineBreak" },
  { key: "Delete", keyCode: 46, inputType: "deleteContentForward" }
];
var EmacsyPendingKeys = "dthko";
var modifierCodes = [16, 17, 18, 20, 91, 92, 224, 225];
var dragScrollMargin = 6;
function dragScrollSpeed(dist2) {
  return Math.max(0, dist2) * 0.7 + 8;
}
function dist(a, b) {
  return Math.max(Math.abs(a.clientX - b.clientX), Math.abs(a.clientY - b.clientY));
}
var MouseSelection = class {
  constructor(view, startEvent, style, mustSelect) {
    this.view = view;
    this.startEvent = startEvent;
    this.style = style;
    this.mustSelect = mustSelect;
    this.scrollSpeed = { x: 0, y: 0 };
    this.scrolling = -1;
    this.lastEvent = startEvent;
    this.scrollParent = scrollableParent(view.contentDOM);
    this.atoms = view.state.facet(atomicRanges).map((f) => f(view));
    let doc2 = view.contentDOM.ownerDocument;
    doc2.addEventListener("mousemove", this.move = this.move.bind(this));
    doc2.addEventListener("mouseup", this.up = this.up.bind(this));
    this.extend = startEvent.shiftKey;
    this.multiple = view.state.facet(EditorState.allowMultipleSelections) && addsSelectionRange(view, startEvent);
    this.dragging = isInPrimarySelection(view, startEvent) && getClickType(startEvent) == 1 ? null : false;
  }
  start(event) {
    if (this.dragging === false)
      this.select(event);
  }
  move(event) {
    var _a2;
    if (event.buttons == 0)
      return this.destroy();
    if (this.dragging || this.dragging == null && dist(this.startEvent, event) < 10)
      return;
    this.select(this.lastEvent = event);
    let sx = 0, sy = 0;
    let rect = ((_a2 = this.scrollParent) === null || _a2 === void 0 ? void 0 : _a2.getBoundingClientRect()) || { left: 0, top: 0, right: this.view.win.innerWidth, bottom: this.view.win.innerHeight };
    let margins = getScrollMargins(this.view);
    if (event.clientX - margins.left <= rect.left + dragScrollMargin)
      sx = -dragScrollSpeed(rect.left - event.clientX);
    else if (event.clientX + margins.right >= rect.right - dragScrollMargin)
      sx = dragScrollSpeed(event.clientX - rect.right);
    if (event.clientY - margins.top <= rect.top + dragScrollMargin)
      sy = -dragScrollSpeed(rect.top - event.clientY);
    else if (event.clientY + margins.bottom >= rect.bottom - dragScrollMargin)
      sy = dragScrollSpeed(event.clientY - rect.bottom);
    this.setScrollSpeed(sx, sy);
  }
  up(event) {
    if (this.dragging == null)
      this.select(this.lastEvent);
    if (!this.dragging)
      event.preventDefault();
    this.destroy();
  }
  destroy() {
    this.setScrollSpeed(0, 0);
    let doc2 = this.view.contentDOM.ownerDocument;
    doc2.removeEventListener("mousemove", this.move);
    doc2.removeEventListener("mouseup", this.up);
    this.view.inputState.mouseSelection = this.view.inputState.draggedContent = null;
  }
  setScrollSpeed(sx, sy) {
    this.scrollSpeed = { x: sx, y: sy };
    if (sx || sy) {
      if (this.scrolling < 0)
        this.scrolling = setInterval(() => this.scroll(), 50);
    } else if (this.scrolling > -1) {
      clearInterval(this.scrolling);
      this.scrolling = -1;
    }
  }
  scroll() {
    if (this.scrollParent) {
      this.scrollParent.scrollLeft += this.scrollSpeed.x;
      this.scrollParent.scrollTop += this.scrollSpeed.y;
    } else {
      this.view.win.scrollBy(this.scrollSpeed.x, this.scrollSpeed.y);
    }
    if (this.dragging === false)
      this.select(this.lastEvent);
  }
  skipAtoms(sel) {
    let ranges = null;
    for (let i = 0; i < sel.ranges.length; i++) {
      let range = sel.ranges[i], updated = null;
      if (range.empty) {
        let pos = skipAtomicRanges(this.atoms, range.from, 0);
        if (pos != range.from)
          updated = EditorSelection.cursor(pos, -1);
      } else {
        let from = skipAtomicRanges(this.atoms, range.from, -1);
        let to = skipAtomicRanges(this.atoms, range.to, 1);
        if (from != range.from || to != range.to)
          updated = EditorSelection.range(range.from == range.anchor ? from : to, range.from == range.head ? from : to);
      }
      if (updated) {
        if (!ranges)
          ranges = sel.ranges.slice();
        ranges[i] = updated;
      }
    }
    return ranges ? EditorSelection.create(ranges, sel.mainIndex) : sel;
  }
  select(event) {
    let { view } = this, selection = this.skipAtoms(this.style.get(event, this.extend, this.multiple));
    if (this.mustSelect || !selection.eq(view.state.selection, this.dragging === false))
      this.view.dispatch({
        selection,
        userEvent: "select.pointer"
      });
    this.mustSelect = false;
  }
  update(update) {
    if (this.style.update(update))
      setTimeout(() => this.select(this.lastEvent), 20);
  }
};
function addsSelectionRange(view, event) {
  let facet = view.state.facet(clickAddsSelectionRange);
  return facet.length ? facet[0](event) : browser.mac ? event.metaKey : event.ctrlKey;
}
function dragMovesSelection(view, event) {
  let facet = view.state.facet(dragMovesSelection$1);
  return facet.length ? facet[0](event) : browser.mac ? !event.altKey : !event.ctrlKey;
}
function isInPrimarySelection(view, event) {
  let { main } = view.state.selection;
  if (main.empty)
    return false;
  let sel = getSelection(view.root);
  if (!sel || sel.rangeCount == 0)
    return true;
  let rects = sel.getRangeAt(0).getClientRects();
  for (let i = 0; i < rects.length; i++) {
    let rect = rects[i];
    if (rect.left <= event.clientX && rect.right >= event.clientX && rect.top <= event.clientY && rect.bottom >= event.clientY)
      return true;
  }
  return false;
}
function eventBelongsToEditor(view, event) {
  if (!event.bubbles)
    return true;
  if (event.defaultPrevented)
    return false;
  for (let node = event.target, cView; node != view.contentDOM; node = node.parentNode)
    if (!node || node.nodeType == 11 || (cView = ContentView.get(node)) && cView.ignoreEvent(event))
      return false;
  return true;
}
var handlers = /* @__PURE__ */ Object.create(null);
var observers = /* @__PURE__ */ Object.create(null);
var brokenClipboardAPI = browser.ie && browser.ie_version < 15 || browser.ios && browser.webkit_version < 604;
function capturePaste(view) {
  let parent = view.dom.parentNode;
  if (!parent)
    return;
  let target = parent.appendChild(document.createElement("textarea"));
  target.style.cssText = "position: fixed; left: -10000px; top: 10px";
  target.focus();
  setTimeout(() => {
    view.focus();
    target.remove();
    doPaste(view, target.value);
  }, 50);
}
function doPaste(view, input) {
  let { state } = view, changes, i = 1, text = state.toText(input);
  let byLine = text.lines == state.selection.ranges.length;
  let linewise = lastLinewiseCopy != null && state.selection.ranges.every((r) => r.empty) && lastLinewiseCopy == text.toString();
  if (linewise) {
    let lastLine = -1;
    changes = state.changeByRange((range) => {
      let line = state.doc.lineAt(range.from);
      if (line.from == lastLine)
        return { range };
      lastLine = line.from;
      let insert2 = state.toText((byLine ? text.line(i++).text : input) + state.lineBreak);
      return {
        changes: { from: line.from, insert: insert2 },
        range: EditorSelection.cursor(range.from + insert2.length)
      };
    });
  } else if (byLine) {
    changes = state.changeByRange((range) => {
      let line = text.line(i++);
      return {
        changes: { from: range.from, to: range.to, insert: line.text },
        range: EditorSelection.cursor(range.from + line.length)
      };
    });
  } else {
    changes = state.replaceSelection(text);
  }
  view.dispatch(changes, {
    userEvent: "input.paste",
    scrollIntoView: true
  });
}
observers.scroll = (view) => {
  view.inputState.lastScrollTop = view.scrollDOM.scrollTop;
  view.inputState.lastScrollLeft = view.scrollDOM.scrollLeft;
};
handlers.keydown = (view, event) => {
  view.inputState.setSelectionOrigin("select");
  if (event.keyCode == 27)
    view.inputState.lastEscPress = Date.now();
  return false;
};
observers.touchstart = (view, e) => {
  view.inputState.lastTouchTime = Date.now();
  view.inputState.setSelectionOrigin("select.pointer");
};
observers.touchmove = (view) => {
  view.inputState.setSelectionOrigin("select.pointer");
};
handlers.mousedown = (view, event) => {
  view.observer.flush();
  if (view.inputState.lastTouchTime > Date.now() - 2e3)
    return false;
  let style = null;
  for (let makeStyle of view.state.facet(mouseSelectionStyle)) {
    style = makeStyle(view, event);
    if (style)
      break;
  }
  if (!style && event.button == 0)
    style = basicMouseSelection(view, event);
  if (style) {
    let mustFocus = !view.hasFocus;
    view.inputState.startMouseSelection(new MouseSelection(view, event, style, mustFocus));
    if (mustFocus)
      view.observer.ignore(() => focusPreventScroll(view.contentDOM));
    let mouseSel = view.inputState.mouseSelection;
    if (mouseSel) {
      mouseSel.start(event);
      return mouseSel.dragging === false;
    }
  }
  return false;
};
function rangeForClick(view, pos, bias, type) {
  if (type == 1) {
    return EditorSelection.cursor(pos, bias);
  } else if (type == 2) {
    return groupAt(view.state, pos, bias);
  } else {
    let visual = LineView.find(view.docView, pos), line = view.state.doc.lineAt(visual ? visual.posAtEnd : pos);
    let from = visual ? visual.posAtStart : line.from, to = visual ? visual.posAtEnd : line.to;
    if (to < view.state.doc.length && to == line.to)
      to++;
    return EditorSelection.range(from, to);
  }
}
var insideY = (y, rect) => y >= rect.top && y <= rect.bottom;
var inside = (x, y, rect) => insideY(y, rect) && x >= rect.left && x <= rect.right;
function findPositionSide(view, pos, x, y) {
  let line = LineView.find(view.docView, pos);
  if (!line)
    return 1;
  let off = pos - line.posAtStart;
  if (off == 0)
    return 1;
  if (off == line.length)
    return -1;
  let before = line.coordsAt(off, -1);
  if (before && inside(x, y, before))
    return -1;
  let after = line.coordsAt(off, 1);
  if (after && inside(x, y, after))
    return 1;
  return before && insideY(y, before) ? -1 : 1;
}
function queryPos(view, event) {
  let pos = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
  return { pos, bias: findPositionSide(view, pos, event.clientX, event.clientY) };
}
var BadMouseDetail = browser.ie && browser.ie_version <= 11;
var lastMouseDown = null;
var lastMouseDownCount = 0;
var lastMouseDownTime = 0;
function getClickType(event) {
  if (!BadMouseDetail)
    return event.detail;
  let last = lastMouseDown, lastTime = lastMouseDownTime;
  lastMouseDown = event;
  lastMouseDownTime = Date.now();
  return lastMouseDownCount = !last || lastTime > Date.now() - 400 && Math.abs(last.clientX - event.clientX) < 2 && Math.abs(last.clientY - event.clientY) < 2 ? (lastMouseDownCount + 1) % 3 : 1;
}
function basicMouseSelection(view, event) {
  let start = queryPos(view, event), type = getClickType(event);
  let startSel = view.state.selection;
  return {
    update(update) {
      if (update.docChanged) {
        start.pos = update.changes.mapPos(start.pos);
        startSel = startSel.map(update.changes);
      }
    },
    get(event2, extend2, multiple) {
      let cur = queryPos(view, event2), removed;
      let range = rangeForClick(view, cur.pos, cur.bias, type);
      if (start.pos != cur.pos && !extend2) {
        let startRange = rangeForClick(view, start.pos, start.bias, type);
        let from = Math.min(startRange.from, range.from), to = Math.max(startRange.to, range.to);
        range = from < range.from ? EditorSelection.range(from, to) : EditorSelection.range(to, from);
      }
      if (extend2)
        return startSel.replaceRange(startSel.main.extend(range.from, range.to));
      else if (multiple && type == 1 && startSel.ranges.length > 1 && (removed = removeRangeAround(startSel, cur.pos)))
        return removed;
      else if (multiple)
        return startSel.addRange(range);
      else
        return EditorSelection.create([range]);
    }
  };
}
function removeRangeAround(sel, pos) {
  for (let i = 0; i < sel.ranges.length; i++) {
    let { from, to } = sel.ranges[i];
    if (from <= pos && to >= pos)
      return EditorSelection.create(sel.ranges.slice(0, i).concat(sel.ranges.slice(i + 1)), sel.mainIndex == i ? 0 : sel.mainIndex - (sel.mainIndex > i ? 1 : 0));
  }
  return null;
}
handlers.dragstart = (view, event) => {
  let { selection: { main: range } } = view.state;
  if (event.target.draggable) {
    let cView = view.docView.nearest(event.target);
    if (cView && cView.isWidget) {
      let from = cView.posAtStart, to = from + cView.length;
      if (from >= range.to || to <= range.from)
        range = EditorSelection.range(from, to);
    }
  }
  let { inputState } = view;
  if (inputState.mouseSelection)
    inputState.mouseSelection.dragging = true;
  inputState.draggedContent = range;
  if (event.dataTransfer) {
    event.dataTransfer.setData("Text", view.state.sliceDoc(range.from, range.to));
    event.dataTransfer.effectAllowed = "copyMove";
  }
  return false;
};
handlers.dragend = (view) => {
  view.inputState.draggedContent = null;
  return false;
};
function dropText(view, event, text, direct) {
  if (!text)
    return;
  let dropPos = view.posAtCoords({ x: event.clientX, y: event.clientY }, false);
  let { draggedContent } = view.inputState;
  let del = direct && draggedContent && dragMovesSelection(view, event) ? { from: draggedContent.from, to: draggedContent.to } : null;
  let ins = { from: dropPos, insert: text };
  let changes = view.state.changes(del ? [del, ins] : ins);
  view.focus();
  view.dispatch({
    changes,
    selection: { anchor: changes.mapPos(dropPos, -1), head: changes.mapPos(dropPos, 1) },
    userEvent: del ? "move.drop" : "input.drop"
  });
  view.inputState.draggedContent = null;
}
handlers.drop = (view, event) => {
  if (!event.dataTransfer)
    return false;
  if (view.state.readOnly)
    return true;
  let files = event.dataTransfer.files;
  if (files && files.length) {
    let text = Array(files.length), read = 0;
    let finishFile = () => {
      if (++read == files.length)
        dropText(view, event, text.filter((s2) => s2 != null).join(view.state.lineBreak), false);
    };
    for (let i = 0; i < files.length; i++) {
      let reader = new FileReader();
      reader.onerror = finishFile;
      reader.onload = () => {
        if (!/[\x00-\x08\x0e-\x1f]{2}/.test(reader.result))
          text[i] = reader.result;
        finishFile();
      };
      reader.readAsText(files[i]);
    }
    return true;
  } else {
    let text = event.dataTransfer.getData("Text");
    if (text) {
      dropText(view, event, text, true);
      return true;
    }
  }
  return false;
};
handlers.paste = (view, event) => {
  if (view.state.readOnly)
    return true;
  view.observer.flush();
  let data = brokenClipboardAPI ? null : event.clipboardData;
  if (data) {
    doPaste(view, data.getData("text/plain") || data.getData("text/uri-list"));
    return true;
  } else {
    capturePaste(view);
    return false;
  }
};
function captureCopy(view, text) {
  let parent = view.dom.parentNode;
  if (!parent)
    return;
  let target = parent.appendChild(document.createElement("textarea"));
  target.style.cssText = "position: fixed; left: -10000px; top: 10px";
  target.value = text;
  target.focus();
  target.selectionEnd = text.length;
  target.selectionStart = 0;
  setTimeout(() => {
    target.remove();
    view.focus();
  }, 50);
}
function copiedRange(state) {
  let content2 = [], ranges = [], linewise = false;
  for (let range of state.selection.ranges)
    if (!range.empty) {
      content2.push(state.sliceDoc(range.from, range.to));
      ranges.push(range);
    }
  if (!content2.length) {
    let upto = -1;
    for (let { from } of state.selection.ranges) {
      let line = state.doc.lineAt(from);
      if (line.number > upto) {
        content2.push(line.text);
        ranges.push({ from: line.from, to: Math.min(state.doc.length, line.to + 1) });
      }
      upto = line.number;
    }
    linewise = true;
  }
  return { text: content2.join(state.lineBreak), ranges, linewise };
}
var lastLinewiseCopy = null;
handlers.copy = handlers.cut = (view, event) => {
  let { text, ranges, linewise } = copiedRange(view.state);
  if (!text && !linewise)
    return false;
  lastLinewiseCopy = linewise ? text : null;
  if (event.type == "cut" && !view.state.readOnly)
    view.dispatch({
      changes: ranges,
      scrollIntoView: true,
      userEvent: "delete.cut"
    });
  let data = brokenClipboardAPI ? null : event.clipboardData;
  if (data) {
    data.clearData();
    data.setData("text/plain", text);
    return true;
  } else {
    captureCopy(view, text);
    return false;
  }
};
var isFocusChange = /* @__PURE__ */ Annotation.define();
function focusChangeTransaction(state, focus) {
  let effects = [];
  for (let getEffect of state.facet(focusChangeEffect)) {
    let effect = getEffect(state, focus);
    if (effect)
      effects.push(effect);
  }
  return effects ? state.update({ effects, annotations: isFocusChange.of(true) }) : null;
}
function updateForFocusChange(view) {
  setTimeout(() => {
    let focus = view.hasFocus;
    if (focus != view.inputState.notifiedFocused) {
      let tr = focusChangeTransaction(view.state, focus);
      if (tr)
        view.dispatch(tr);
      else
        view.update([]);
    }
  }, 10);
}
observers.focus = (view) => {
  view.inputState.lastFocusTime = Date.now();
  if (!view.scrollDOM.scrollTop && (view.inputState.lastScrollTop || view.inputState.lastScrollLeft)) {
    view.scrollDOM.scrollTop = view.inputState.lastScrollTop;
    view.scrollDOM.scrollLeft = view.inputState.lastScrollLeft;
  }
  updateForFocusChange(view);
};
observers.blur = (view) => {
  view.observer.clearSelectionRange();
  updateForFocusChange(view);
};
observers.compositionstart = observers.compositionupdate = (view) => {
  if (view.inputState.compositionFirstChange == null)
    view.inputState.compositionFirstChange = true;
  if (view.inputState.composing < 0) {
    view.inputState.composing = 0;
  }
};
observers.compositionend = (view) => {
  view.inputState.composing = -1;
  view.inputState.compositionEndedAt = Date.now();
  view.inputState.compositionPendingKey = true;
  view.inputState.compositionPendingChange = view.observer.pendingRecords().length > 0;
  view.inputState.compositionFirstChange = null;
  if (browser.chrome && browser.android) {
    view.observer.flushSoon();
  } else if (view.inputState.compositionPendingChange) {
    Promise.resolve().then(() => view.observer.flush());
  } else {
    setTimeout(() => {
      if (view.inputState.composing < 0 && view.docView.hasComposition)
        view.update([]);
    }, 50);
  }
};
observers.contextmenu = (view) => {
  view.inputState.lastContextMenu = Date.now();
};
handlers.beforeinput = (view, event) => {
  var _a2;
  let pending;
  if (browser.chrome && browser.android && (pending = PendingKeys.find((key) => key.inputType == event.inputType))) {
    view.observer.delayAndroidKey(pending.key, pending.keyCode);
    if (pending.key == "Backspace" || pending.key == "Delete") {
      let startViewHeight = ((_a2 = window.visualViewport) === null || _a2 === void 0 ? void 0 : _a2.height) || 0;
      setTimeout(() => {
        var _a3;
        if ((((_a3 = window.visualViewport) === null || _a3 === void 0 ? void 0 : _a3.height) || 0) > startViewHeight + 10 && view.hasFocus) {
          view.contentDOM.blur();
          view.focus();
        }
      }, 100);
    }
  }
  if (browser.ios && event.inputType == "deleteContentForward") {
    view.observer.flushSoon();
  }
  if (browser.safari && event.inputType == "insertText" && view.inputState.composing >= 0) {
    setTimeout(() => observers.compositionend(view, event), 20);
  }
  return false;
};
var appliedFirefoxHack = /* @__PURE__ */ new Set();
function firefoxCopyCutHack(doc2) {
  if (!appliedFirefoxHack.has(doc2)) {
    appliedFirefoxHack.add(doc2);
    doc2.addEventListener("copy", () => {
    });
    doc2.addEventListener("cut", () => {
    });
  }
}
var wrappingWhiteSpace = ["pre-wrap", "normal", "pre-line", "break-spaces"];
var HeightOracle = class {
  constructor(lineWrapping) {
    this.lineWrapping = lineWrapping;
    this.doc = Text.empty;
    this.heightSamples = {};
    this.lineHeight = 14;
    this.charWidth = 7;
    this.textHeight = 14;
    this.lineLength = 30;
    this.heightChanged = false;
  }
  heightForGap(from, to) {
    let lines = this.doc.lineAt(to).number - this.doc.lineAt(from).number + 1;
    if (this.lineWrapping)
      lines += Math.max(0, Math.ceil((to - from - lines * this.lineLength * 0.5) / this.lineLength));
    return this.lineHeight * lines;
  }
  heightForLine(length) {
    if (!this.lineWrapping)
      return this.lineHeight;
    let lines = 1 + Math.max(0, Math.ceil((length - this.lineLength) / (this.lineLength - 5)));
    return lines * this.lineHeight;
  }
  setDoc(doc2) {
    this.doc = doc2;
    return this;
  }
  mustRefreshForWrapping(whiteSpace) {
    return wrappingWhiteSpace.indexOf(whiteSpace) > -1 != this.lineWrapping;
  }
  mustRefreshForHeights(lineHeights) {
    let newHeight = false;
    for (let i = 0; i < lineHeights.length; i++) {
      let h2 = lineHeights[i];
      if (h2 < 0) {
        i++;
      } else if (!this.heightSamples[Math.floor(h2 * 10)]) {
        newHeight = true;
        this.heightSamples[Math.floor(h2 * 10)] = true;
      }
    }
    return newHeight;
  }
  refresh(whiteSpace, lineHeight, charWidth, textHeight, lineLength, knownHeights) {
    let lineWrapping = wrappingWhiteSpace.indexOf(whiteSpace) > -1;
    let changed = Math.round(lineHeight) != Math.round(this.lineHeight) || this.lineWrapping != lineWrapping;
    this.lineWrapping = lineWrapping;
    this.lineHeight = lineHeight;
    this.charWidth = charWidth;
    this.textHeight = textHeight;
    this.lineLength = lineLength;
    if (changed) {
      this.heightSamples = {};
      for (let i = 0; i < knownHeights.length; i++) {
        let h2 = knownHeights[i];
        if (h2 < 0)
          i++;
        else
          this.heightSamples[Math.floor(h2 * 10)] = true;
      }
    }
    return changed;
  }
};
var MeasuredHeights = class {
  constructor(from, heights) {
    this.from = from;
    this.heights = heights;
    this.index = 0;
  }
  get more() {
    return this.index < this.heights.length;
  }
};
var BlockInfo = class _BlockInfo {
  /**
  @internal
  */
  constructor(from, length, top2, height, _content) {
    this.from = from;
    this.length = length;
    this.top = top2;
    this.height = height;
    this._content = _content;
  }
  /**
  The type of element this is. When querying lines, this may be
  an array of all the blocks that make up the line.
  */
  get type() {
    return typeof this._content == "number" ? BlockType.Text : Array.isArray(this._content) ? this._content : this._content.type;
  }
  /**
  The end of the element as a document position.
  */
  get to() {
    return this.from + this.length;
  }
  /**
  The bottom position of the element.
  */
  get bottom() {
    return this.top + this.height;
  }
  /**
  If this is a widget block, this will return the widget
  associated with it.
  */
  get widget() {
    return this._content instanceof PointDecoration ? this._content.widget : null;
  }
  /**
  If this is a textblock, this holds the number of line breaks
  that appear in widgets inside the block.
  */
  get widgetLineBreaks() {
    return typeof this._content == "number" ? this._content : 0;
  }
  /**
  @internal
  */
  join(other) {
    let content2 = (Array.isArray(this._content) ? this._content : [this]).concat(Array.isArray(other._content) ? other._content : [other]);
    return new _BlockInfo(this.from, this.length + other.length, this.top, this.height + other.height, content2);
  }
};
var QueryType = /* @__PURE__ */ function(QueryType2) {
  QueryType2[QueryType2["ByPos"] = 0] = "ByPos";
  QueryType2[QueryType2["ByHeight"] = 1] = "ByHeight";
  QueryType2[QueryType2["ByPosNoHeight"] = 2] = "ByPosNoHeight";
  return QueryType2;
}(QueryType || (QueryType = {}));
var Epsilon = 1e-3;
var HeightMap = class _HeightMap {
  constructor(length, height, flags = 2) {
    this.length = length;
    this.height = height;
    this.flags = flags;
  }
  get outdated() {
    return (this.flags & 2) > 0;
  }
  set outdated(value) {
    this.flags = (value ? 2 : 0) | this.flags & ~2;
  }
  setHeight(oracle, height) {
    if (this.height != height) {
      if (Math.abs(this.height - height) > Epsilon)
        oracle.heightChanged = true;
      this.height = height;
    }
  }
  // Base case is to replace a leaf node, which simply builds a tree
  // from the new nodes and returns that (HeightMapBranch and
  // HeightMapGap override this to actually use from/to)
  replace(_from, _to, nodes) {
    return _HeightMap.of(nodes);
  }
  // Again, these are base cases, and are overridden for branch and gap nodes.
  decomposeLeft(_to, result) {
    result.push(this);
  }
  decomposeRight(_from, result) {
    result.push(this);
  }
  applyChanges(decorations2, oldDoc, oracle, changes) {
    let me = this, doc2 = oracle.doc;
    for (let i = changes.length - 1; i >= 0; i--) {
      let { fromA, toA, fromB, toB } = changes[i];
      let start = me.lineAt(fromA, QueryType.ByPosNoHeight, oracle.setDoc(oldDoc), 0, 0);
      let end = start.to >= toA ? start : me.lineAt(toA, QueryType.ByPosNoHeight, oracle, 0, 0);
      toB += end.to - toA;
      toA = end.to;
      while (i > 0 && start.from <= changes[i - 1].toA) {
        fromA = changes[i - 1].fromA;
        fromB = changes[i - 1].fromB;
        i--;
        if (fromA < start.from)
          start = me.lineAt(fromA, QueryType.ByPosNoHeight, oracle, 0, 0);
      }
      fromB += start.from - fromA;
      fromA = start.from;
      let nodes = NodeBuilder.build(oracle.setDoc(doc2), decorations2, fromB, toB);
      me = me.replace(fromA, toA, nodes);
    }
    return me.updateHeight(oracle, 0);
  }
  static empty() {
    return new HeightMapText(0, 0);
  }
  // nodes uses null values to indicate the position of line breaks.
  // There are never line breaks at the start or end of the array, or
  // two line breaks next to each other, and the array isn't allowed
  // to be empty (same restrictions as return value from the builder).
  static of(nodes) {
    if (nodes.length == 1)
      return nodes[0];
    let i = 0, j = nodes.length, before = 0, after = 0;
    for (; ; ) {
      if (i == j) {
        if (before > after * 2) {
          let split = nodes[i - 1];
          if (split.break)
            nodes.splice(--i, 1, split.left, null, split.right);
          else
            nodes.splice(--i, 1, split.left, split.right);
          j += 1 + split.break;
          before -= split.size;
        } else if (after > before * 2) {
          let split = nodes[j];
          if (split.break)
            nodes.splice(j, 1, split.left, null, split.right);
          else
            nodes.splice(j, 1, split.left, split.right);
          j += 2 + split.break;
          after -= split.size;
        } else {
          break;
        }
      } else if (before < after) {
        let next = nodes[i++];
        if (next)
          before += next.size;
      } else {
        let next = nodes[--j];
        if (next)
          after += next.size;
      }
    }
    let brk = 0;
    if (nodes[i - 1] == null) {
      brk = 1;
      i--;
    } else if (nodes[i] == null) {
      brk = 1;
      j++;
    }
    return new HeightMapBranch(_HeightMap.of(nodes.slice(0, i)), brk, _HeightMap.of(nodes.slice(j)));
  }
};
HeightMap.prototype.size = 1;
var HeightMapBlock = class extends HeightMap {
  constructor(length, height, deco) {
    super(length, height);
    this.deco = deco;
  }
  blockAt(_height, _oracle, top2, offset) {
    return new BlockInfo(offset, this.length, top2, this.height, this.deco || 0);
  }
  lineAt(_value, _type, oracle, top2, offset) {
    return this.blockAt(0, oracle, top2, offset);
  }
  forEachLine(from, to, oracle, top2, offset, f) {
    if (from <= offset + this.length && to >= offset)
      f(this.blockAt(0, oracle, top2, offset));
  }
  updateHeight(oracle, offset = 0, _force = false, measured) {
    if (measured && measured.from <= offset && measured.more)
      this.setHeight(oracle, measured.heights[measured.index++]);
    this.outdated = false;
    return this;
  }
  toString() {
    return `block(${this.length})`;
  }
};
var HeightMapText = class _HeightMapText extends HeightMapBlock {
  constructor(length, height) {
    super(length, height, null);
    this.collapsed = 0;
    this.widgetHeight = 0;
    this.breaks = 0;
  }
  blockAt(_height, _oracle, top2, offset) {
    return new BlockInfo(offset, this.length, top2, this.height, this.breaks);
  }
  replace(_from, _to, nodes) {
    let node = nodes[0];
    if (nodes.length == 1 && (node instanceof _HeightMapText || node instanceof HeightMapGap && node.flags & 4) && Math.abs(this.length - node.length) < 10) {
      if (node instanceof HeightMapGap)
        node = new _HeightMapText(node.length, this.height);
      else
        node.height = this.height;
      if (!this.outdated)
        node.outdated = false;
      return node;
    } else {
      return HeightMap.of(nodes);
    }
  }
  updateHeight(oracle, offset = 0, force = false, measured) {
    if (measured && measured.from <= offset && measured.more)
      this.setHeight(oracle, measured.heights[measured.index++]);
    else if (force || this.outdated)
      this.setHeight(oracle, Math.max(this.widgetHeight, oracle.heightForLine(this.length - this.collapsed)) + this.breaks * oracle.lineHeight);
    this.outdated = false;
    return this;
  }
  toString() {
    return `line(${this.length}${this.collapsed ? -this.collapsed : ""}${this.widgetHeight ? ":" + this.widgetHeight : ""})`;
  }
};
var HeightMapGap = class _HeightMapGap extends HeightMap {
  constructor(length) {
    super(length, 0);
  }
  heightMetrics(oracle, offset) {
    let firstLine = oracle.doc.lineAt(offset).number, lastLine = oracle.doc.lineAt(offset + this.length).number;
    let lines = lastLine - firstLine + 1;
    let perLine, perChar = 0;
    if (oracle.lineWrapping) {
      let totalPerLine = Math.min(this.height, oracle.lineHeight * lines);
      perLine = totalPerLine / lines;
      if (this.length > lines + 1)
        perChar = (this.height - totalPerLine) / (this.length - lines - 1);
    } else {
      perLine = this.height / lines;
    }
    return { firstLine, lastLine, perLine, perChar };
  }
  blockAt(height, oracle, top2, offset) {
    let { firstLine, lastLine, perLine, perChar } = this.heightMetrics(oracle, offset);
    if (oracle.lineWrapping) {
      let guess = offset + (height < oracle.lineHeight ? 0 : Math.round(Math.max(0, Math.min(1, (height - top2) / this.height)) * this.length));
      let line = oracle.doc.lineAt(guess), lineHeight = perLine + line.length * perChar;
      let lineTop = Math.max(top2, height - lineHeight / 2);
      return new BlockInfo(line.from, line.length, lineTop, lineHeight, 0);
    } else {
      let line = Math.max(0, Math.min(lastLine - firstLine, Math.floor((height - top2) / perLine)));
      let { from, length } = oracle.doc.line(firstLine + line);
      return new BlockInfo(from, length, top2 + perLine * line, perLine, 0);
    }
  }
  lineAt(value, type, oracle, top2, offset) {
    if (type == QueryType.ByHeight)
      return this.blockAt(value, oracle, top2, offset);
    if (type == QueryType.ByPosNoHeight) {
      let { from, to } = oracle.doc.lineAt(value);
      return new BlockInfo(from, to - from, 0, 0, 0);
    }
    let { firstLine, perLine, perChar } = this.heightMetrics(oracle, offset);
    let line = oracle.doc.lineAt(value), lineHeight = perLine + line.length * perChar;
    let linesAbove = line.number - firstLine;
    let lineTop = top2 + perLine * linesAbove + perChar * (line.from - offset - linesAbove);
    return new BlockInfo(line.from, line.length, Math.max(top2, Math.min(lineTop, top2 + this.height - lineHeight)), lineHeight, 0);
  }
  forEachLine(from, to, oracle, top2, offset, f) {
    from = Math.max(from, offset);
    to = Math.min(to, offset + this.length);
    let { firstLine, perLine, perChar } = this.heightMetrics(oracle, offset);
    for (let pos = from, lineTop = top2; pos <= to; ) {
      let line = oracle.doc.lineAt(pos);
      if (pos == from) {
        let linesAbove = line.number - firstLine;
        lineTop += perLine * linesAbove + perChar * (from - offset - linesAbove);
      }
      let lineHeight = perLine + perChar * line.length;
      f(new BlockInfo(line.from, line.length, lineTop, lineHeight, 0));
      lineTop += lineHeight;
      pos = line.to + 1;
    }
  }
  replace(from, to, nodes) {
    let after = this.length - to;
    if (after > 0) {
      let last = nodes[nodes.length - 1];
      if (last instanceof _HeightMapGap)
        nodes[nodes.length - 1] = new _HeightMapGap(last.length + after);
      else
        nodes.push(null, new _HeightMapGap(after - 1));
    }
    if (from > 0) {
      let first = nodes[0];
      if (first instanceof _HeightMapGap)
        nodes[0] = new _HeightMapGap(from + first.length);
      else
        nodes.unshift(new _HeightMapGap(from - 1), null);
    }
    return HeightMap.of(nodes);
  }
  decomposeLeft(to, result) {
    result.push(new _HeightMapGap(to - 1), null);
  }
  decomposeRight(from, result) {
    result.push(null, new _HeightMapGap(this.length - from - 1));
  }
  updateHeight(oracle, offset = 0, force = false, measured) {
    let end = offset + this.length;
    if (measured && measured.from <= offset + this.length && measured.more) {
      let nodes = [], pos = Math.max(offset, measured.from), singleHeight = -1;
      if (measured.from > offset)
        nodes.push(new _HeightMapGap(measured.from - offset - 1).updateHeight(oracle, offset));
      while (pos <= end && measured.more) {
        let len = oracle.doc.lineAt(pos).length;
        if (nodes.length)
          nodes.push(null);
        let height = measured.heights[measured.index++];
        if (singleHeight == -1)
          singleHeight = height;
        else if (Math.abs(height - singleHeight) >= Epsilon)
          singleHeight = -2;
        let line = new HeightMapText(len, height);
        line.outdated = false;
        nodes.push(line);
        pos += len + 1;
      }
      if (pos <= end)
        nodes.push(null, new _HeightMapGap(end - pos).updateHeight(oracle, pos));
      let result = HeightMap.of(nodes);
      if (singleHeight < 0 || Math.abs(result.height - this.height) >= Epsilon || Math.abs(singleHeight - this.heightMetrics(oracle, offset).perLine) >= Epsilon)
        oracle.heightChanged = true;
      return result;
    } else if (force || this.outdated) {
      this.setHeight(oracle, oracle.heightForGap(offset, offset + this.length));
      this.outdated = false;
    }
    return this;
  }
  toString() {
    return `gap(${this.length})`;
  }
};
var HeightMapBranch = class extends HeightMap {
  constructor(left, brk, right) {
    super(left.length + brk + right.length, left.height + right.height, brk | (left.outdated || right.outdated ? 2 : 0));
    this.left = left;
    this.right = right;
    this.size = left.size + right.size;
  }
  get break() {
    return this.flags & 1;
  }
  blockAt(height, oracle, top2, offset) {
    let mid = top2 + this.left.height;
    return height < mid ? this.left.blockAt(height, oracle, top2, offset) : this.right.blockAt(height, oracle, mid, offset + this.left.length + this.break);
  }
  lineAt(value, type, oracle, top2, offset) {
    let rightTop = top2 + this.left.height, rightOffset = offset + this.left.length + this.break;
    let left = type == QueryType.ByHeight ? value < rightTop : value < rightOffset;
    let base2 = left ? this.left.lineAt(value, type, oracle, top2, offset) : this.right.lineAt(value, type, oracle, rightTop, rightOffset);
    if (this.break || (left ? base2.to < rightOffset : base2.from > rightOffset))
      return base2;
    let subQuery = type == QueryType.ByPosNoHeight ? QueryType.ByPosNoHeight : QueryType.ByPos;
    if (left)
      return base2.join(this.right.lineAt(rightOffset, subQuery, oracle, rightTop, rightOffset));
    else
      return this.left.lineAt(rightOffset, subQuery, oracle, top2, offset).join(base2);
  }
  forEachLine(from, to, oracle, top2, offset, f) {
    let rightTop = top2 + this.left.height, rightOffset = offset + this.left.length + this.break;
    if (this.break) {
      if (from < rightOffset)
        this.left.forEachLine(from, to, oracle, top2, offset, f);
      if (to >= rightOffset)
        this.right.forEachLine(from, to, oracle, rightTop, rightOffset, f);
    } else {
      let mid = this.lineAt(rightOffset, QueryType.ByPos, oracle, top2, offset);
      if (from < mid.from)
        this.left.forEachLine(from, mid.from - 1, oracle, top2, offset, f);
      if (mid.to >= from && mid.from <= to)
        f(mid);
      if (to > mid.to)
        this.right.forEachLine(mid.to + 1, to, oracle, rightTop, rightOffset, f);
    }
  }
  replace(from, to, nodes) {
    let rightStart = this.left.length + this.break;
    if (to < rightStart)
      return this.balanced(this.left.replace(from, to, nodes), this.right);
    if (from > this.left.length)
      return this.balanced(this.left, this.right.replace(from - rightStart, to - rightStart, nodes));
    let result = [];
    if (from > 0)
      this.decomposeLeft(from, result);
    let left = result.length;
    for (let node of nodes)
      result.push(node);
    if (from > 0)
      mergeGaps(result, left - 1);
    if (to < this.length) {
      let right = result.length;
      this.decomposeRight(to, result);
      mergeGaps(result, right);
    }
    return HeightMap.of(result);
  }
  decomposeLeft(to, result) {
    let left = this.left.length;
    if (to <= left)
      return this.left.decomposeLeft(to, result);
    result.push(this.left);
    if (this.break) {
      left++;
      if (to >= left)
        result.push(null);
    }
    if (to > left)
      this.right.decomposeLeft(to - left, result);
  }
  decomposeRight(from, result) {
    let left = this.left.length, right = left + this.break;
    if (from >= right)
      return this.right.decomposeRight(from - right, result);
    if (from < left)
      this.left.decomposeRight(from, result);
    if (this.break && from < right)
      result.push(null);
    result.push(this.right);
  }
  balanced(left, right) {
    if (left.size > 2 * right.size || right.size > 2 * left.size)
      return HeightMap.of(this.break ? [left, null, right] : [left, right]);
    this.left = left;
    this.right = right;
    this.height = left.height + right.height;
    this.outdated = left.outdated || right.outdated;
    this.size = left.size + right.size;
    this.length = left.length + this.break + right.length;
    return this;
  }
  updateHeight(oracle, offset = 0, force = false, measured) {
    let { left, right } = this, rightStart = offset + left.length + this.break, rebalance = null;
    if (measured && measured.from <= offset + left.length && measured.more)
      rebalance = left = left.updateHeight(oracle, offset, force, measured);
    else
      left.updateHeight(oracle, offset, force);
    if (measured && measured.from <= rightStart + right.length && measured.more)
      rebalance = right = right.updateHeight(oracle, rightStart, force, measured);
    else
      right.updateHeight(oracle, rightStart, force);
    if (rebalance)
      return this.balanced(left, right);
    this.height = this.left.height + this.right.height;
    this.outdated = false;
    return this;
  }
  toString() {
    return this.left + (this.break ? " " : "-") + this.right;
  }
};
function mergeGaps(nodes, around) {
  let before, after;
  if (nodes[around] == null && (before = nodes[around - 1]) instanceof HeightMapGap && (after = nodes[around + 1]) instanceof HeightMapGap)
    nodes.splice(around - 1, 3, new HeightMapGap(before.length + 1 + after.length));
}
var relevantWidgetHeight = 5;
var NodeBuilder = class _NodeBuilder {
  constructor(pos, oracle) {
    this.pos = pos;
    this.oracle = oracle;
    this.nodes = [];
    this.lineStart = -1;
    this.lineEnd = -1;
    this.covering = null;
    this.writtenTo = pos;
  }
  get isCovered() {
    return this.covering && this.nodes[this.nodes.length - 1] == this.covering;
  }
  span(_from, to) {
    if (this.lineStart > -1) {
      let end = Math.min(to, this.lineEnd), last = this.nodes[this.nodes.length - 1];
      if (last instanceof HeightMapText)
        last.length += end - this.pos;
      else if (end > this.pos || !this.isCovered)
        this.nodes.push(new HeightMapText(end - this.pos, -1));
      this.writtenTo = end;
      if (to > end) {
        this.nodes.push(null);
        this.writtenTo++;
        this.lineStart = -1;
      }
    }
    this.pos = to;
  }
  point(from, to, deco) {
    if (from < to || deco.heightRelevant) {
      let height = deco.widget ? deco.widget.estimatedHeight : 0;
      let breaks = deco.widget ? deco.widget.lineBreaks : 0;
      if (height < 0)
        height = this.oracle.lineHeight;
      let len = to - from;
      if (deco.block) {
        this.addBlock(new HeightMapBlock(len, height, deco));
      } else if (len || breaks || height >= relevantWidgetHeight) {
        this.addLineDeco(height, breaks, len);
      }
    } else if (to > from) {
      this.span(from, to);
    }
    if (this.lineEnd > -1 && this.lineEnd < this.pos)
      this.lineEnd = this.oracle.doc.lineAt(this.pos).to;
  }
  enterLine() {
    if (this.lineStart > -1)
      return;
    let { from, to } = this.oracle.doc.lineAt(this.pos);
    this.lineStart = from;
    this.lineEnd = to;
    if (this.writtenTo < from) {
      if (this.writtenTo < from - 1 || this.nodes[this.nodes.length - 1] == null)
        this.nodes.push(this.blankContent(this.writtenTo, from - 1));
      this.nodes.push(null);
    }
    if (this.pos > from)
      this.nodes.push(new HeightMapText(this.pos - from, -1));
    this.writtenTo = this.pos;
  }
  blankContent(from, to) {
    let gap = new HeightMapGap(to - from);
    if (this.oracle.doc.lineAt(from).to == to)
      gap.flags |= 4;
    return gap;
  }
  ensureLine() {
    this.enterLine();
    let last = this.nodes.length ? this.nodes[this.nodes.length - 1] : null;
    if (last instanceof HeightMapText)
      return last;
    let line = new HeightMapText(0, -1);
    this.nodes.push(line);
    return line;
  }
  addBlock(block) {
    this.enterLine();
    let deco = block.deco;
    if (deco && deco.startSide > 0 && !this.isCovered)
      this.ensureLine();
    this.nodes.push(block);
    this.writtenTo = this.pos = this.pos + block.length;
    if (deco && deco.endSide > 0)
      this.covering = block;
  }
  addLineDeco(height, breaks, length) {
    let line = this.ensureLine();
    line.length += length;
    line.collapsed += length;
    line.widgetHeight = Math.max(line.widgetHeight, height);
    line.breaks += breaks;
    this.writtenTo = this.pos = this.pos + length;
  }
  finish(from) {
    let last = this.nodes.length == 0 ? null : this.nodes[this.nodes.length - 1];
    if (this.lineStart > -1 && !(last instanceof HeightMapText) && !this.isCovered)
      this.nodes.push(new HeightMapText(0, -1));
    else if (this.writtenTo < this.pos || last == null)
      this.nodes.push(this.blankContent(this.writtenTo, this.pos));
    let pos = from;
    for (let node of this.nodes) {
      if (node instanceof HeightMapText)
        node.updateHeight(this.oracle, pos);
      pos += node ? node.length : 1;
    }
    return this.nodes;
  }
  // Always called with a region that on both sides either stretches
  // to a line break or the end of the document.
  // The returned array uses null to indicate line breaks, but never
  // starts or ends in a line break, or has multiple line breaks next
  // to each other.
  static build(oracle, decorations2, from, to) {
    let builder = new _NodeBuilder(from, oracle);
    RangeSet.spans(decorations2, from, to, builder, 0);
    return builder.finish(from);
  }
};
function heightRelevantDecoChanges(a, b, diff) {
  let comp = new DecorationComparator2();
  RangeSet.compare(a, b, diff, comp, 0);
  return comp.changes;
}
var DecorationComparator2 = class {
  constructor() {
    this.changes = [];
  }
  compareRange() {
  }
  comparePoint(from, to, a, b) {
    if (from < to || a && a.heightRelevant || b && b.heightRelevant)
      addRange(from, to, this.changes, 5);
  }
};
function visiblePixelRange(dom, paddingTop) {
  let rect = dom.getBoundingClientRect();
  let doc2 = dom.ownerDocument, win = doc2.defaultView || window;
  let left = Math.max(0, rect.left), right = Math.min(win.innerWidth, rect.right);
  let top2 = Math.max(0, rect.top), bottom = Math.min(win.innerHeight, rect.bottom);
  for (let parent = dom.parentNode; parent && parent != doc2.body; ) {
    if (parent.nodeType == 1) {
      let elt = parent;
      let style = window.getComputedStyle(elt);
      if ((elt.scrollHeight > elt.clientHeight || elt.scrollWidth > elt.clientWidth) && style.overflow != "visible") {
        let parentRect = elt.getBoundingClientRect();
        left = Math.max(left, parentRect.left);
        right = Math.min(right, parentRect.right);
        top2 = Math.max(top2, parentRect.top);
        bottom = parent == dom.parentNode ? parentRect.bottom : Math.min(bottom, parentRect.bottom);
      }
      parent = style.position == "absolute" || style.position == "fixed" ? elt.offsetParent : elt.parentNode;
    } else if (parent.nodeType == 11) {
      parent = parent.host;
    } else {
      break;
    }
  }
  return {
    left: left - rect.left,
    right: Math.max(left, right) - rect.left,
    top: top2 - (rect.top + paddingTop),
    bottom: Math.max(top2, bottom) - (rect.top + paddingTop)
  };
}
function fullPixelRange(dom, paddingTop) {
  let rect = dom.getBoundingClientRect();
  return {
    left: 0,
    right: rect.right - rect.left,
    top: paddingTop,
    bottom: rect.bottom - (rect.top + paddingTop)
  };
}
var LineGap = class {
  constructor(from, to, size) {
    this.from = from;
    this.to = to;
    this.size = size;
  }
  static same(a, b) {
    if (a.length != b.length)
      return false;
    for (let i = 0; i < a.length; i++) {
      let gA = a[i], gB = b[i];
      if (gA.from != gB.from || gA.to != gB.to || gA.size != gB.size)
        return false;
    }
    return true;
  }
  draw(viewState, wrapping) {
    return Decoration.replace({
      widget: new LineGapWidget(this.size * (wrapping ? viewState.scaleY : viewState.scaleX), wrapping)
    }).range(this.from, this.to);
  }
};
var LineGapWidget = class extends WidgetType {
  constructor(size, vertical) {
    super();
    this.size = size;
    this.vertical = vertical;
  }
  eq(other) {
    return other.size == this.size && other.vertical == this.vertical;
  }
  toDOM() {
    let elt = document.createElement("div");
    if (this.vertical) {
      elt.style.height = this.size + "px";
    } else {
      elt.style.width = this.size + "px";
      elt.style.height = "2px";
      elt.style.display = "inline-block";
    }
    return elt;
  }
  get estimatedHeight() {
    return this.vertical ? this.size : -1;
  }
};
var ViewState = class {
  constructor(state) {
    this.state = state;
    this.pixelViewport = { left: 0, right: window.innerWidth, top: 0, bottom: 0 };
    this.inView = true;
    this.paddingTop = 0;
    this.paddingBottom = 0;
    this.contentDOMWidth = 0;
    this.contentDOMHeight = 0;
    this.editorHeight = 0;
    this.editorWidth = 0;
    this.scrollTop = 0;
    this.scrolledToBottom = false;
    this.scaleX = 1;
    this.scaleY = 1;
    this.scrollAnchorPos = 0;
    this.scrollAnchorHeight = -1;
    this.scaler = IdScaler;
    this.scrollTarget = null;
    this.printing = false;
    this.mustMeasureContent = true;
    this.defaultTextDirection = Direction.LTR;
    this.visibleRanges = [];
    this.mustEnforceCursorAssoc = false;
    let guessWrapping = state.facet(contentAttributes).some((v) => typeof v != "function" && v.class == "cm-lineWrapping");
    this.heightOracle = new HeightOracle(guessWrapping);
    this.stateDeco = state.facet(decorations).filter((d) => typeof d != "function");
    this.heightMap = HeightMap.empty().applyChanges(this.stateDeco, Text.empty, this.heightOracle.setDoc(state.doc), [new ChangedRange(0, 0, 0, state.doc.length)]);
    this.viewport = this.getViewport(0, null);
    this.updateViewportLines();
    this.updateForViewport();
    this.lineGaps = this.ensureLineGaps([]);
    this.lineGapDeco = Decoration.set(this.lineGaps.map((gap) => gap.draw(this, false)));
    this.computeVisibleRanges();
  }
  updateForViewport() {
    let viewports = [this.viewport], { main } = this.state.selection;
    for (let i = 0; i <= 1; i++) {
      let pos = i ? main.head : main.anchor;
      if (!viewports.some(({ from, to }) => pos >= from && pos <= to)) {
        let { from, to } = this.lineBlockAt(pos);
        viewports.push(new Viewport(from, to));
      }
    }
    this.viewports = viewports.sort((a, b) => a.from - b.from);
    this.scaler = this.heightMap.height <= 7e6 ? IdScaler : new BigScaler(this.heightOracle, this.heightMap, this.viewports);
  }
  updateViewportLines() {
    this.viewportLines = [];
    this.heightMap.forEachLine(this.viewport.from, this.viewport.to, this.heightOracle.setDoc(this.state.doc), 0, 0, (block) => {
      this.viewportLines.push(this.scaler.scale == 1 ? block : scaleBlock(block, this.scaler));
    });
  }
  update(update, scrollTarget = null) {
    this.state = update.state;
    let prevDeco = this.stateDeco;
    this.stateDeco = this.state.facet(decorations).filter((d) => typeof d != "function");
    let contentChanges = update.changedRanges;
    let heightChanges = ChangedRange.extendWithRanges(contentChanges, heightRelevantDecoChanges(prevDeco, this.stateDeco, update ? update.changes : ChangeSet.empty(this.state.doc.length)));
    let prevHeight = this.heightMap.height;
    let scrollAnchor = this.scrolledToBottom ? null : this.scrollAnchorAt(this.scrollTop);
    this.heightMap = this.heightMap.applyChanges(this.stateDeco, update.startState.doc, this.heightOracle.setDoc(this.state.doc), heightChanges);
    if (this.heightMap.height != prevHeight)
      update.flags |= 2;
    if (scrollAnchor) {
      this.scrollAnchorPos = update.changes.mapPos(scrollAnchor.from, -1);
      this.scrollAnchorHeight = scrollAnchor.top;
    } else {
      this.scrollAnchorPos = -1;
      this.scrollAnchorHeight = this.heightMap.height;
    }
    let viewport = heightChanges.length ? this.mapViewport(this.viewport, update.changes) : this.viewport;
    if (scrollTarget && (scrollTarget.range.head < viewport.from || scrollTarget.range.head > viewport.to) || !this.viewportIsAppropriate(viewport))
      viewport = this.getViewport(0, scrollTarget);
    let updateLines = !update.changes.empty || update.flags & 2 || viewport.from != this.viewport.from || viewport.to != this.viewport.to;
    this.viewport = viewport;
    this.updateForViewport();
    if (updateLines)
      this.updateViewportLines();
    if (this.lineGaps.length || this.viewport.to - this.viewport.from > 2e3 << 1)
      this.updateLineGaps(this.ensureLineGaps(this.mapLineGaps(this.lineGaps, update.changes)));
    update.flags |= this.computeVisibleRanges();
    if (scrollTarget)
      this.scrollTarget = scrollTarget;
    if (!this.mustEnforceCursorAssoc && update.selectionSet && update.view.lineWrapping && update.state.selection.main.empty && update.state.selection.main.assoc && !update.state.facet(nativeSelectionHidden))
      this.mustEnforceCursorAssoc = true;
  }
  measure(view) {
    let dom = view.contentDOM, style = window.getComputedStyle(dom);
    let oracle = this.heightOracle;
    let whiteSpace = style.whiteSpace;
    this.defaultTextDirection = style.direction == "rtl" ? Direction.RTL : Direction.LTR;
    let refresh = this.heightOracle.mustRefreshForWrapping(whiteSpace);
    let domRect = dom.getBoundingClientRect();
    let measureContent = refresh || this.mustMeasureContent || this.contentDOMHeight != domRect.height;
    this.contentDOMHeight = domRect.height;
    this.mustMeasureContent = false;
    let result = 0, bias = 0;
    if (domRect.width && domRect.height) {
      let { scaleX, scaleY } = getScale(dom, domRect);
      if (scaleX > 5e-3 && Math.abs(this.scaleX - scaleX) > 5e-3 || scaleY > 5e-3 && Math.abs(this.scaleY - scaleY) > 5e-3) {
        this.scaleX = scaleX;
        this.scaleY = scaleY;
        result |= 8;
        refresh = measureContent = true;
      }
    }
    let paddingTop = (parseInt(style.paddingTop) || 0) * this.scaleY;
    let paddingBottom = (parseInt(style.paddingBottom) || 0) * this.scaleY;
    if (this.paddingTop != paddingTop || this.paddingBottom != paddingBottom) {
      this.paddingTop = paddingTop;
      this.paddingBottom = paddingBottom;
      result |= 8 | 2;
    }
    if (this.editorWidth != view.scrollDOM.clientWidth) {
      if (oracle.lineWrapping)
        measureContent = true;
      this.editorWidth = view.scrollDOM.clientWidth;
      result |= 8;
    }
    let scrollTop = view.scrollDOM.scrollTop * this.scaleY;
    if (this.scrollTop != scrollTop) {
      this.scrollAnchorHeight = -1;
      this.scrollTop = scrollTop;
    }
    this.scrolledToBottom = isScrolledToBottom(view.scrollDOM);
    let pixelViewport = (this.printing ? fullPixelRange : visiblePixelRange)(dom, this.paddingTop);
    let dTop = pixelViewport.top - this.pixelViewport.top, dBottom = pixelViewport.bottom - this.pixelViewport.bottom;
    this.pixelViewport = pixelViewport;
    let inView = this.pixelViewport.bottom > this.pixelViewport.top && this.pixelViewport.right > this.pixelViewport.left;
    if (inView != this.inView) {
      this.inView = inView;
      if (inView)
        measureContent = true;
    }
    if (!this.inView && !this.scrollTarget)
      return 0;
    let contentWidth = domRect.width;
    if (this.contentDOMWidth != contentWidth || this.editorHeight != view.scrollDOM.clientHeight) {
      this.contentDOMWidth = domRect.width;
      this.editorHeight = view.scrollDOM.clientHeight;
      result |= 8;
    }
    if (measureContent) {
      let lineHeights = view.docView.measureVisibleLineHeights(this.viewport);
      if (oracle.mustRefreshForHeights(lineHeights))
        refresh = true;
      if (refresh || oracle.lineWrapping && Math.abs(contentWidth - this.contentDOMWidth) > oracle.charWidth) {
        let { lineHeight, charWidth, textHeight } = view.docView.measureTextSize();
        refresh = lineHeight > 0 && oracle.refresh(whiteSpace, lineHeight, charWidth, textHeight, contentWidth / charWidth, lineHeights);
        if (refresh) {
          view.docView.minWidth = 0;
          result |= 8;
        }
      }
      if (dTop > 0 && dBottom > 0)
        bias = Math.max(dTop, dBottom);
      else if (dTop < 0 && dBottom < 0)
        bias = Math.min(dTop, dBottom);
      oracle.heightChanged = false;
      for (let vp of this.viewports) {
        let heights = vp.from == this.viewport.from ? lineHeights : view.docView.measureVisibleLineHeights(vp);
        this.heightMap = (refresh ? HeightMap.empty().applyChanges(this.stateDeco, Text.empty, this.heightOracle, [new ChangedRange(0, 0, 0, view.state.doc.length)]) : this.heightMap).updateHeight(oracle, 0, refresh, new MeasuredHeights(vp.from, heights));
      }
      if (oracle.heightChanged)
        result |= 2;
    }
    let viewportChange = !this.viewportIsAppropriate(this.viewport, bias) || this.scrollTarget && (this.scrollTarget.range.head < this.viewport.from || this.scrollTarget.range.head > this.viewport.to);
    if (viewportChange)
      this.viewport = this.getViewport(bias, this.scrollTarget);
    this.updateForViewport();
    if (result & 2 || viewportChange)
      this.updateViewportLines();
    if (this.lineGaps.length || this.viewport.to - this.viewport.from > 2e3 << 1)
      this.updateLineGaps(this.ensureLineGaps(refresh ? [] : this.lineGaps, view));
    result |= this.computeVisibleRanges();
    if (this.mustEnforceCursorAssoc) {
      this.mustEnforceCursorAssoc = false;
      view.docView.enforceCursorAssoc();
    }
    return result;
  }
  get visibleTop() {
    return this.scaler.fromDOM(this.pixelViewport.top);
  }
  get visibleBottom() {
    return this.scaler.fromDOM(this.pixelViewport.bottom);
  }
  getViewport(bias, scrollTarget) {
    let marginTop = 0.5 - Math.max(-0.5, Math.min(0.5, bias / 1e3 / 2));
    let map = this.heightMap, oracle = this.heightOracle;
    let { visibleTop, visibleBottom } = this;
    let viewport = new Viewport(map.lineAt(visibleTop - marginTop * 1e3, QueryType.ByHeight, oracle, 0, 0).from, map.lineAt(visibleBottom + (1 - marginTop) * 1e3, QueryType.ByHeight, oracle, 0, 0).to);
    if (scrollTarget) {
      let { head } = scrollTarget.range;
      if (head < viewport.from || head > viewport.to) {
        let viewHeight = Math.min(this.editorHeight, this.pixelViewport.bottom - this.pixelViewport.top);
        let block = map.lineAt(head, QueryType.ByPos, oracle, 0, 0), topPos;
        if (scrollTarget.y == "center")
          topPos = (block.top + block.bottom) / 2 - viewHeight / 2;
        else if (scrollTarget.y == "start" || scrollTarget.y == "nearest" && head < viewport.from)
          topPos = block.top;
        else
          topPos = block.bottom - viewHeight;
        viewport = new Viewport(map.lineAt(topPos - 1e3 / 2, QueryType.ByHeight, oracle, 0, 0).from, map.lineAt(topPos + viewHeight + 1e3 / 2, QueryType.ByHeight, oracle, 0, 0).to);
      }
    }
    return viewport;
  }
  mapViewport(viewport, changes) {
    let from = changes.mapPos(viewport.from, -1), to = changes.mapPos(viewport.to, 1);
    return new Viewport(this.heightMap.lineAt(from, QueryType.ByPos, this.heightOracle, 0, 0).from, this.heightMap.lineAt(to, QueryType.ByPos, this.heightOracle, 0, 0).to);
  }
  // Checks if a given viewport covers the visible part of the
  // document and not too much beyond that.
  viewportIsAppropriate({ from, to }, bias = 0) {
    if (!this.inView)
      return true;
    let { top: top2 } = this.heightMap.lineAt(from, QueryType.ByPos, this.heightOracle, 0, 0);
    let { bottom } = this.heightMap.lineAt(to, QueryType.ByPos, this.heightOracle, 0, 0);
    let { visibleTop, visibleBottom } = this;
    return (from == 0 || top2 <= visibleTop - Math.max(10, Math.min(
      -bias,
      250
      /* VP.MaxCoverMargin */
    ))) && (to == this.state.doc.length || bottom >= visibleBottom + Math.max(10, Math.min(
      bias,
      250
      /* VP.MaxCoverMargin */
    ))) && (top2 > visibleTop - 2 * 1e3 && bottom < visibleBottom + 2 * 1e3);
  }
  mapLineGaps(gaps, changes) {
    if (!gaps.length || changes.empty)
      return gaps;
    let mapped = [];
    for (let gap of gaps)
      if (!changes.touchesRange(gap.from, gap.to))
        mapped.push(new LineGap(changes.mapPos(gap.from), changes.mapPos(gap.to), gap.size));
    return mapped;
  }
  // Computes positions in the viewport where the start or end of a
  // line should be hidden, trying to reuse existing line gaps when
  // appropriate to avoid unneccesary redraws.
  // Uses crude character-counting for the positioning and sizing,
  // since actual DOM coordinates aren't always available and
  // predictable. Relies on generous margins (see LG.Margin) to hide
  // the artifacts this might produce from the user.
  ensureLineGaps(current, mayMeasure) {
    let wrapping = this.heightOracle.lineWrapping;
    let margin = wrapping ? 1e4 : 2e3, halfMargin = margin >> 1, doubleMargin = margin << 1;
    if (this.defaultTextDirection != Direction.LTR && !wrapping)
      return [];
    let gaps = [];
    let addGap = (from, to, line, structure) => {
      if (to - from < halfMargin)
        return;
      let sel = this.state.selection.main, avoid = [sel.from];
      if (!sel.empty)
        avoid.push(sel.to);
      for (let pos of avoid) {
        if (pos > from && pos < to) {
          addGap(from, pos - 10, line, structure);
          addGap(pos + 10, to, line, structure);
          return;
        }
      }
      let gap = find(current, (gap2) => gap2.from >= line.from && gap2.to <= line.to && Math.abs(gap2.from - from) < halfMargin && Math.abs(gap2.to - to) < halfMargin && !avoid.some((pos) => gap2.from < pos && gap2.to > pos));
      if (!gap) {
        if (to < line.to && mayMeasure && wrapping && mayMeasure.visibleRanges.some((r) => r.from <= to && r.to >= to)) {
          let lineStart = mayMeasure.moveToLineBoundary(EditorSelection.cursor(to), false, true).head;
          if (lineStart > from)
            to = lineStart;
        }
        gap = new LineGap(from, to, this.gapSize(line, from, to, structure));
      }
      gaps.push(gap);
    };
    for (let line of this.viewportLines) {
      if (line.length < doubleMargin)
        continue;
      let structure = lineStructure(line.from, line.to, this.stateDeco);
      if (structure.total < doubleMargin)
        continue;
      let target = this.scrollTarget ? this.scrollTarget.range.head : null;
      let viewFrom, viewTo;
      if (wrapping) {
        let marginHeight = margin / this.heightOracle.lineLength * this.heightOracle.lineHeight;
        let top2, bot;
        if (target != null) {
          let targetFrac = findFraction(structure, target);
          let spaceFrac = ((this.visibleBottom - this.visibleTop) / 2 + marginHeight) / line.height;
          top2 = targetFrac - spaceFrac;
          bot = targetFrac + spaceFrac;
        } else {
          top2 = (this.visibleTop - line.top - marginHeight) / line.height;
          bot = (this.visibleBottom - line.top + marginHeight) / line.height;
        }
        viewFrom = findPosition(structure, top2);
        viewTo = findPosition(structure, bot);
      } else {
        let totalWidth = structure.total * this.heightOracle.charWidth;
        let marginWidth = margin * this.heightOracle.charWidth;
        let left, right;
        if (target != null) {
          let targetFrac = findFraction(structure, target);
          let spaceFrac = ((this.pixelViewport.right - this.pixelViewport.left) / 2 + marginWidth) / totalWidth;
          left = targetFrac - spaceFrac;
          right = targetFrac + spaceFrac;
        } else {
          left = (this.pixelViewport.left - marginWidth) / totalWidth;
          right = (this.pixelViewport.right + marginWidth) / totalWidth;
        }
        viewFrom = findPosition(structure, left);
        viewTo = findPosition(structure, right);
      }
      if (viewFrom > line.from)
        addGap(line.from, viewFrom, line, structure);
      if (viewTo < line.to)
        addGap(viewTo, line.to, line, structure);
    }
    return gaps;
  }
  gapSize(line, from, to, structure) {
    let fraction = findFraction(structure, to) - findFraction(structure, from);
    if (this.heightOracle.lineWrapping) {
      return line.height * fraction;
    } else {
      return structure.total * this.heightOracle.charWidth * fraction;
    }
  }
  updateLineGaps(gaps) {
    if (!LineGap.same(gaps, this.lineGaps)) {
      this.lineGaps = gaps;
      this.lineGapDeco = Decoration.set(gaps.map((gap) => gap.draw(this, this.heightOracle.lineWrapping)));
    }
  }
  computeVisibleRanges() {
    let deco = this.stateDeco;
    if (this.lineGaps.length)
      deco = deco.concat(this.lineGapDeco);
    let ranges = [];
    RangeSet.spans(deco, this.viewport.from, this.viewport.to, {
      span(from, to) {
        ranges.push({ from, to });
      },
      point() {
      }
    }, 20);
    let changed = ranges.length != this.visibleRanges.length || this.visibleRanges.some((r, i) => r.from != ranges[i].from || r.to != ranges[i].to);
    this.visibleRanges = ranges;
    return changed ? 4 : 0;
  }
  lineBlockAt(pos) {
    return pos >= this.viewport.from && pos <= this.viewport.to && this.viewportLines.find((b) => b.from <= pos && b.to >= pos) || scaleBlock(this.heightMap.lineAt(pos, QueryType.ByPos, this.heightOracle, 0, 0), this.scaler);
  }
  lineBlockAtHeight(height) {
    return scaleBlock(this.heightMap.lineAt(this.scaler.fromDOM(height), QueryType.ByHeight, this.heightOracle, 0, 0), this.scaler);
  }
  scrollAnchorAt(scrollTop) {
    let block = this.lineBlockAtHeight(scrollTop + 8);
    return block.from >= this.viewport.from || this.viewportLines[0].top - scrollTop > 200 ? block : this.viewportLines[0];
  }
  elementAtHeight(height) {
    return scaleBlock(this.heightMap.blockAt(this.scaler.fromDOM(height), this.heightOracle, 0, 0), this.scaler);
  }
  get docHeight() {
    return this.scaler.toDOM(this.heightMap.height);
  }
  get contentHeight() {
    return this.docHeight + this.paddingTop + this.paddingBottom;
  }
};
var Viewport = class {
  constructor(from, to) {
    this.from = from;
    this.to = to;
  }
};
function lineStructure(from, to, stateDeco) {
  let ranges = [], pos = from, total = 0;
  RangeSet.spans(stateDeco, from, to, {
    span() {
    },
    point(from2, to2) {
      if (from2 > pos) {
        ranges.push({ from: pos, to: from2 });
        total += from2 - pos;
      }
      pos = to2;
    }
  }, 20);
  if (pos < to) {
    ranges.push({ from: pos, to });
    total += to - pos;
  }
  return { total, ranges };
}
function findPosition({ total, ranges }, ratio) {
  if (ratio <= 0)
    return ranges[0].from;
  if (ratio >= 1)
    return ranges[ranges.length - 1].to;
  let dist2 = Math.floor(total * ratio);
  for (let i = 0; ; i++) {
    let { from, to } = ranges[i], size = to - from;
    if (dist2 <= size)
      return from + dist2;
    dist2 -= size;
  }
}
function findFraction(structure, pos) {
  let counted = 0;
  for (let { from, to } of structure.ranges) {
    if (pos <= to) {
      counted += pos - from;
      break;
    }
    counted += to - from;
  }
  return counted / structure.total;
}
function find(array, f) {
  for (let val of array)
    if (f(val))
      return val;
  return void 0;
}
var IdScaler = {
  toDOM(n) {
    return n;
  },
  fromDOM(n) {
    return n;
  },
  scale: 1
};
var BigScaler = class {
  constructor(oracle, heightMap, viewports) {
    let vpHeight = 0, base2 = 0, domBase = 0;
    this.viewports = viewports.map(({ from, to }) => {
      let top2 = heightMap.lineAt(from, QueryType.ByPos, oracle, 0, 0).top;
      let bottom = heightMap.lineAt(to, QueryType.ByPos, oracle, 0, 0).bottom;
      vpHeight += bottom - top2;
      return { from, to, top: top2, bottom, domTop: 0, domBottom: 0 };
    });
    this.scale = (7e6 - vpHeight) / (heightMap.height - vpHeight);
    for (let obj2 of this.viewports) {
      obj2.domTop = domBase + (obj2.top - base2) * this.scale;
      domBase = obj2.domBottom = obj2.domTop + (obj2.bottom - obj2.top);
      base2 = obj2.bottom;
    }
  }
  toDOM(n) {
    for (let i = 0, base2 = 0, domBase = 0; ; i++) {
      let vp = i < this.viewports.length ? this.viewports[i] : null;
      if (!vp || n < vp.top)
        return domBase + (n - base2) * this.scale;
      if (n <= vp.bottom)
        return vp.domTop + (n - vp.top);
      base2 = vp.bottom;
      domBase = vp.domBottom;
    }
  }
  fromDOM(n) {
    for (let i = 0, base2 = 0, domBase = 0; ; i++) {
      let vp = i < this.viewports.length ? this.viewports[i] : null;
      if (!vp || n < vp.domTop)
        return base2 + (n - domBase) / this.scale;
      if (n <= vp.domBottom)
        return vp.top + (n - vp.domTop);
      base2 = vp.bottom;
      domBase = vp.domBottom;
    }
  }
};
function scaleBlock(block, scaler) {
  if (scaler.scale == 1)
    return block;
  let bTop = scaler.toDOM(block.top), bBottom = scaler.toDOM(block.bottom);
  return new BlockInfo(block.from, block.length, bTop, bBottom - bTop, Array.isArray(block._content) ? block._content.map((b) => scaleBlock(b, scaler)) : block._content);
}
var theme = /* @__PURE__ */ Facet.define({ combine: (strs) => strs.join(" ") });
var darkTheme = /* @__PURE__ */ Facet.define({ combine: (values) => values.indexOf(true) > -1 });
var baseThemeID = /* @__PURE__ */ StyleModule.newName();
var baseLightID = /* @__PURE__ */ StyleModule.newName();
var baseDarkID = /* @__PURE__ */ StyleModule.newName();
var lightDarkIDs = { "&light": "." + baseLightID, "&dark": "." + baseDarkID };
function buildTheme(main, spec, scopes) {
  return new StyleModule(spec, {
    finish(sel) {
      return /&/.test(sel) ? sel.replace(/&\w*/, (m) => {
        if (m == "&")
          return main;
        if (!scopes || !scopes[m])
          throw new RangeError(`Unsupported selector: ${m}`);
        return scopes[m];
      }) : main + " " + sel;
    }
  });
}
var baseTheme$1 = /* @__PURE__ */ buildTheme("." + baseThemeID, {
  "&": {
    position: "relative !important",
    boxSizing: "border-box",
    "&.cm-focused": {
      // Provide a simple default outline to make sure a focused
      // editor is visually distinct. Can't leave the default behavior
      // because that will apply to the content element, which is
      // inside the scrollable container and doesn't include the
      // gutters. We also can't use an 'auto' outline, since those
      // are, for some reason, drawn behind the element content, which
      // will cause things like the active line background to cover
      // the outline (#297).
      outline: "1px dotted #212121"
    },
    display: "flex !important",
    flexDirection: "column"
  },
  ".cm-scroller": {
    display: "flex !important",
    alignItems: "flex-start !important",
    fontFamily: "monospace",
    lineHeight: 1.4,
    height: "100%",
    overflowX: "auto",
    position: "relative",
    zIndex: 0
  },
  ".cm-content": {
    margin: 0,
    flexGrow: 2,
    flexShrink: 0,
    display: "block",
    whiteSpace: "pre",
    wordWrap: "normal",
    // https://github.com/codemirror/dev/issues/456
    boxSizing: "border-box",
    minHeight: "100%",
    padding: "4px 0",
    outline: "none",
    "&[contenteditable=true]": {
      WebkitUserModify: "read-write-plaintext-only"
    }
  },
  ".cm-lineWrapping": {
    whiteSpace_fallback: "pre-wrap",
    // For IE
    whiteSpace: "break-spaces",
    wordBreak: "break-word",
    // For Safari, which doesn't support overflow-wrap: anywhere
    overflowWrap: "anywhere",
    flexShrink: 1
  },
  "&light .cm-content": { caretColor: "black" },
  "&dark .cm-content": { caretColor: "white" },
  ".cm-line": {
    display: "block",
    padding: "0 2px 0 6px"
  },
  ".cm-layer": {
    position: "absolute",
    left: 0,
    top: 0,
    contain: "size style",
    "& > *": {
      position: "absolute"
    }
  },
  "&light .cm-selectionBackground": {
    background: "#d9d9d9"
  },
  "&dark .cm-selectionBackground": {
    background: "#222"
  },
  "&light.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
    background: "#d7d4f0"
  },
  "&dark.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
    background: "#233"
  },
  ".cm-cursorLayer": {
    pointerEvents: "none"
  },
  "&.cm-focused > .cm-scroller > .cm-cursorLayer": {
    animation: "steps(1) cm-blink 1.2s infinite"
  },
  // Two animations defined so that we can switch between them to
  // restart the animation without forcing another style
  // recomputation.
  "@keyframes cm-blink": { "0%": {}, "50%": { opacity: 0 }, "100%": {} },
  "@keyframes cm-blink2": { "0%": {}, "50%": { opacity: 0 }, "100%": {} },
  ".cm-cursor, .cm-dropCursor": {
    borderLeft: "1.2px solid black",
    marginLeft: "-0.6px",
    pointerEvents: "none"
  },
  ".cm-cursor": {
    display: "none"
  },
  "&dark .cm-cursor": {
    borderLeftColor: "#444"
  },
  ".cm-dropCursor": {
    position: "absolute"
  },
  "&.cm-focused > .cm-scroller > .cm-cursorLayer .cm-cursor": {
    display: "block"
  },
  ".cm-iso": {
    unicodeBidi: "isolate"
  },
  ".cm-announced": {
    position: "fixed",
    top: "-10000px"
  },
  "@media print": {
    ".cm-announced": { display: "none" }
  },
  "&light .cm-activeLine": { backgroundColor: "#cceeff44" },
  "&dark .cm-activeLine": { backgroundColor: "#99eeff33" },
  "&light .cm-specialChar": { color: "red" },
  "&dark .cm-specialChar": { color: "#f78" },
  ".cm-gutters": {
    flexShrink: 0,
    display: "flex",
    height: "100%",
    boxSizing: "border-box",
    insetInlineStart: 0,
    zIndex: 200
  },
  "&light .cm-gutters": {
    backgroundColor: "#f5f5f5",
    color: "#6c6c6c",
    borderRight: "1px solid #ddd"
  },
  "&dark .cm-gutters": {
    backgroundColor: "#333338",
    color: "#ccc"
  },
  ".cm-gutter": {
    display: "flex !important",
    // Necessary -- prevents margin collapsing
    flexDirection: "column",
    flexShrink: 0,
    boxSizing: "border-box",
    minHeight: "100%",
    overflow: "hidden"
  },
  ".cm-gutterElement": {
    boxSizing: "border-box"
  },
  ".cm-lineNumbers .cm-gutterElement": {
    padding: "0 3px 0 5px",
    minWidth: "20px",
    textAlign: "right",
    whiteSpace: "nowrap"
  },
  "&light .cm-activeLineGutter": {
    backgroundColor: "#e2f2ff"
  },
  "&dark .cm-activeLineGutter": {
    backgroundColor: "#222227"
  },
  ".cm-panels": {
    boxSizing: "border-box",
    position: "sticky",
    left: 0,
    right: 0
  },
  "&light .cm-panels": {
    backgroundColor: "#f5f5f5",
    color: "black"
  },
  "&light .cm-panels-top": {
    borderBottom: "1px solid #ddd"
  },
  "&light .cm-panels-bottom": {
    borderTop: "1px solid #ddd"
  },
  "&dark .cm-panels": {
    backgroundColor: "#333338",
    color: "white"
  },
  ".cm-tab": {
    display: "inline-block",
    overflow: "hidden",
    verticalAlign: "bottom"
  },
  ".cm-widgetBuffer": {
    verticalAlign: "text-top",
    height: "1em",
    width: 0,
    display: "inline"
  },
  ".cm-placeholder": {
    color: "#888",
    display: "inline-block",
    verticalAlign: "top"
  },
  ".cm-highlightSpace:before": {
    content: "attr(data-display)",
    position: "absolute",
    pointerEvents: "none",
    color: "#888"
  },
  ".cm-highlightTab": {
    backgroundImage: `url('data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="200" height="20"><path stroke="%23888" stroke-width="1" fill="none" d="M1 10H196L190 5M190 15L196 10M197 4L197 16"/></svg>')`,
    backgroundSize: "auto 100%",
    backgroundPosition: "right 90%",
    backgroundRepeat: "no-repeat"
  },
  ".cm-trailingSpace": {
    backgroundColor: "#ff332255"
  },
  ".cm-button": {
    verticalAlign: "middle",
    color: "inherit",
    fontSize: "70%",
    padding: ".2em 1em",
    borderRadius: "1px"
  },
  "&light .cm-button": {
    backgroundImage: "linear-gradient(#eff1f5, #d9d9df)",
    border: "1px solid #888",
    "&:active": {
      backgroundImage: "linear-gradient(#b4b4b4, #d0d3d6)"
    }
  },
  "&dark .cm-button": {
    backgroundImage: "linear-gradient(#393939, #111)",
    border: "1px solid #888",
    "&:active": {
      backgroundImage: "linear-gradient(#111, #333)"
    }
  },
  ".cm-textfield": {
    verticalAlign: "middle",
    color: "inherit",
    fontSize: "70%",
    border: "1px solid silver",
    padding: ".2em .5em"
  },
  "&light .cm-textfield": {
    backgroundColor: "white"
  },
  "&dark .cm-textfield": {
    border: "1px solid #555",
    backgroundColor: "inherit"
  }
}, lightDarkIDs);
var LineBreakPlaceholder = "\uFFFF";
var DOMReader = class {
  constructor(points, state) {
    this.points = points;
    this.text = "";
    this.lineSeparator = state.facet(EditorState.lineSeparator);
  }
  append(text) {
    this.text += text;
  }
  lineBreak() {
    this.text += LineBreakPlaceholder;
  }
  readRange(start, end) {
    if (!start)
      return this;
    let parent = start.parentNode;
    for (let cur = start; ; ) {
      this.findPointBefore(parent, cur);
      let oldLen = this.text.length;
      this.readNode(cur);
      let next = cur.nextSibling;
      if (next == end)
        break;
      let view = ContentView.get(cur), nextView = ContentView.get(next);
      if (view && nextView ? view.breakAfter : (view ? view.breakAfter : isBlockElement(cur)) || isBlockElement(next) && (cur.nodeName != "BR" || cur.cmIgnore) && this.text.length > oldLen)
        this.lineBreak();
      cur = next;
    }
    this.findPointBefore(parent, end);
    return this;
  }
  readTextNode(node) {
    let text = node.nodeValue;
    for (let point of this.points)
      if (point.node == node)
        point.pos = this.text.length + Math.min(point.offset, text.length);
    for (let off = 0, re = this.lineSeparator ? null : /\r\n?|\n/g; ; ) {
      let nextBreak = -1, breakSize = 1, m;
      if (this.lineSeparator) {
        nextBreak = text.indexOf(this.lineSeparator, off);
        breakSize = this.lineSeparator.length;
      } else if (m = re.exec(text)) {
        nextBreak = m.index;
        breakSize = m[0].length;
      }
      this.append(text.slice(off, nextBreak < 0 ? text.length : nextBreak));
      if (nextBreak < 0)
        break;
      this.lineBreak();
      if (breakSize > 1) {
        for (let point of this.points)
          if (point.node == node && point.pos > this.text.length)
            point.pos -= breakSize - 1;
      }
      off = nextBreak + breakSize;
    }
  }
  readNode(node) {
    if (node.cmIgnore)
      return;
    let view = ContentView.get(node);
    let fromView = view && view.overrideDOMText;
    if (fromView != null) {
      this.findPointInside(node, fromView.length);
      for (let i = fromView.iter(); !i.next().done; ) {
        if (i.lineBreak)
          this.lineBreak();
        else
          this.append(i.value);
      }
    } else if (node.nodeType == 3) {
      this.readTextNode(node);
    } else if (node.nodeName == "BR") {
      if (node.nextSibling)
        this.lineBreak();
    } else if (node.nodeType == 1) {
      this.readRange(node.firstChild, null);
    }
  }
  findPointBefore(node, next) {
    for (let point of this.points)
      if (point.node == node && node.childNodes[point.offset] == next)
        point.pos = this.text.length;
  }
  findPointInside(node, length) {
    for (let point of this.points)
      if (node.nodeType == 3 ? point.node == node : node.contains(point.node))
        point.pos = this.text.length + (isAtEnd(node, point.node, point.offset) ? length : 0);
  }
};
function isAtEnd(parent, node, offset) {
  for (; ; ) {
    if (!node || offset < maxOffset(node))
      return false;
    if (node == parent)
      return true;
    offset = domIndex(node) + 1;
    node = node.parentNode;
  }
}
var DOMPoint = class {
  constructor(node, offset) {
    this.node = node;
    this.offset = offset;
    this.pos = -1;
  }
};
var DOMChange = class {
  constructor(view, start, end, typeOver) {
    this.typeOver = typeOver;
    this.bounds = null;
    this.text = "";
    let { impreciseHead: iHead, impreciseAnchor: iAnchor } = view.docView;
    if (view.state.readOnly && start > -1) {
      this.newSel = null;
    } else if (start > -1 && (this.bounds = view.docView.domBoundsAround(start, end, 0))) {
      let selPoints = iHead || iAnchor ? [] : selectionPoints(view);
      let reader = new DOMReader(selPoints, view.state);
      reader.readRange(this.bounds.startDOM, this.bounds.endDOM);
      this.text = reader.text;
      this.newSel = selectionFromPoints(selPoints, this.bounds.from);
    } else {
      let domSel = view.observer.selectionRange;
      let head = iHead && iHead.node == domSel.focusNode && iHead.offset == domSel.focusOffset || !contains(view.contentDOM, domSel.focusNode) ? view.state.selection.main.head : view.docView.posFromDOM(domSel.focusNode, domSel.focusOffset);
      let anchor = iAnchor && iAnchor.node == domSel.anchorNode && iAnchor.offset == domSel.anchorOffset || !contains(view.contentDOM, domSel.anchorNode) ? view.state.selection.main.anchor : view.docView.posFromDOM(domSel.anchorNode, domSel.anchorOffset);
      let vp = view.viewport;
      if ((browser.ios || browser.chrome) && view.state.selection.main.empty && head != anchor && (vp.from > 0 || vp.to < view.state.doc.length)) {
        let from = Math.min(head, anchor), to = Math.max(head, anchor);
        let offFrom = vp.from - from, offTo = vp.to - to;
        if ((offFrom == 0 || offFrom == 1 || from == 0) && (offTo == 0 || offTo == -1 || to == view.state.doc.length)) {
          head = 0;
          anchor = view.state.doc.length;
        }
      }
      this.newSel = EditorSelection.single(anchor, head);
    }
  }
};
function applyDOMChange(view, domChange) {
  let change;
  let { newSel } = domChange, sel = view.state.selection.main;
  let lastKey = view.inputState.lastKeyTime > Date.now() - 100 ? view.inputState.lastKeyCode : -1;
  if (domChange.bounds) {
    let { from, to } = domChange.bounds;
    let preferredPos = sel.from, preferredSide = null;
    if (lastKey === 8 || browser.android && domChange.text.length < to - from) {
      preferredPos = sel.to;
      preferredSide = "end";
    }
    let diff = findDiff(view.state.doc.sliceString(from, to, LineBreakPlaceholder), domChange.text, preferredPos - from, preferredSide);
    if (diff) {
      if (browser.chrome && lastKey == 13 && diff.toB == diff.from + 2 && domChange.text.slice(diff.from, diff.toB) == LineBreakPlaceholder + LineBreakPlaceholder)
        diff.toB--;
      change = {
        from: from + diff.from,
        to: from + diff.toA,
        insert: Text.of(domChange.text.slice(diff.from, diff.toB).split(LineBreakPlaceholder))
      };
    }
  } else if (newSel && (!view.hasFocus && view.state.facet(editable) || newSel.main.eq(sel))) {
    newSel = null;
  }
  if (!change && !newSel)
    return false;
  if (!change && domChange.typeOver && !sel.empty && newSel && newSel.main.empty) {
    change = { from: sel.from, to: sel.to, insert: view.state.doc.slice(sel.from, sel.to) };
  } else if (change && change.from >= sel.from && change.to <= sel.to && (change.from != sel.from || change.to != sel.to) && sel.to - sel.from - (change.to - change.from) <= 4) {
    change = {
      from: sel.from,
      to: sel.to,
      insert: view.state.doc.slice(sel.from, change.from).append(change.insert).append(view.state.doc.slice(change.to, sel.to))
    };
  } else if ((browser.mac || browser.android) && change && change.from == change.to && change.from == sel.head - 1 && /^\. ?$/.test(change.insert.toString()) && view.contentDOM.getAttribute("autocorrect") == "off") {
    if (newSel && change.insert.length == 2)
      newSel = EditorSelection.single(newSel.main.anchor - 1, newSel.main.head - 1);
    change = { from: sel.from, to: sel.to, insert: Text.of([" "]) };
  } else if (browser.chrome && change && change.from == change.to && change.from == sel.head && change.insert.toString() == "\n " && view.lineWrapping) {
    if (newSel)
      newSel = EditorSelection.single(newSel.main.anchor - 1, newSel.main.head - 1);
    change = { from: sel.from, to: sel.to, insert: Text.of([" "]) };
  }
  if (change) {
    if (browser.ios && view.inputState.flushIOSKey(change))
      return true;
    if (browser.android && (change.to == sel.to && // GBoard will sometimes remove a space it just inserted
    // after a completion when you press enter
    (change.from == sel.from || change.from == sel.from - 1 && view.state.sliceDoc(change.from, sel.from) == " ") && change.insert.length == 1 && change.insert.lines == 2 && dispatchKey(view.contentDOM, "Enter", 13) || (change.from == sel.from - 1 && change.to == sel.to && change.insert.length == 0 || lastKey == 8 && change.insert.length < change.to - change.from && change.to > sel.head) && dispatchKey(view.contentDOM, "Backspace", 8) || change.from == sel.from && change.to == sel.to + 1 && change.insert.length == 0 && dispatchKey(view.contentDOM, "Delete", 46)))
      return true;
    let text = change.insert.toString();
    if (view.inputState.composing >= 0)
      view.inputState.composing++;
    let defaultTr;
    let defaultInsert = () => defaultTr || (defaultTr = applyDefaultInsert(view, change, newSel));
    if (!view.state.facet(inputHandler).some((h2) => h2(view, change.from, change.to, text, defaultInsert)))
      view.dispatch(defaultInsert());
    return true;
  } else if (newSel && !newSel.main.eq(sel)) {
    let scrollIntoView2 = false, userEvent = "select";
    if (view.inputState.lastSelectionTime > Date.now() - 50) {
      if (view.inputState.lastSelectionOrigin == "select")
        scrollIntoView2 = true;
      userEvent = view.inputState.lastSelectionOrigin;
    }
    view.dispatch({ selection: newSel, scrollIntoView: scrollIntoView2, userEvent });
    return true;
  } else {
    return false;
  }
}
function applyDefaultInsert(view, change, newSel) {
  let tr, startState = view.state, sel = startState.selection.main;
  if (change.from >= sel.from && change.to <= sel.to && change.to - change.from >= (sel.to - sel.from) / 3 && (!newSel || newSel.main.empty && newSel.main.from == change.from + change.insert.length) && view.inputState.composing < 0) {
    let before = sel.from < change.from ? startState.sliceDoc(sel.from, change.from) : "";
    let after = sel.to > change.to ? startState.sliceDoc(change.to, sel.to) : "";
    tr = startState.replaceSelection(view.state.toText(before + change.insert.sliceString(0, void 0, view.state.lineBreak) + after));
  } else {
    let changes = startState.changes(change);
    let mainSel = newSel && newSel.main.to <= changes.newLength ? newSel.main : void 0;
    if (startState.selection.ranges.length > 1 && view.inputState.composing >= 0 && change.to <= sel.to && change.to >= sel.to - 10) {
      let replaced = view.state.sliceDoc(change.from, change.to);
      let compositionRange, composition = newSel && findCompositionNode(view, newSel.main.head);
      if (composition) {
        let dLen = change.insert.length - (change.to - change.from);
        compositionRange = { from: composition.from, to: composition.to - dLen };
      } else {
        compositionRange = view.state.doc.lineAt(sel.head);
      }
      let offset = sel.to - change.to, size = sel.to - sel.from;
      tr = startState.changeByRange((range) => {
        if (range.from == sel.from && range.to == sel.to)
          return { changes, range: mainSel || range.map(changes) };
        let to = range.to - offset, from = to - replaced.length;
        if (range.to - range.from != size || view.state.sliceDoc(from, to) != replaced || // Unfortunately, there's no way to make multiple
        // changes in the same node work without aborting
        // composition, so cursors in the composition range are
        // ignored.
        range.to >= compositionRange.from && range.from <= compositionRange.to)
          return { range };
        let rangeChanges = startState.changes({ from, to, insert: change.insert }), selOff = range.to - sel.to;
        return {
          changes: rangeChanges,
          range: !mainSel ? range.map(rangeChanges) : EditorSelection.range(Math.max(0, mainSel.anchor + selOff), Math.max(0, mainSel.head + selOff))
        };
      });
    } else {
      tr = {
        changes,
        selection: mainSel && startState.selection.replaceRange(mainSel)
      };
    }
  }
  let userEvent = "input.type";
  if (view.composing || view.inputState.compositionPendingChange && view.inputState.compositionEndedAt > Date.now() - 50) {
    view.inputState.compositionPendingChange = false;
    userEvent += ".compose";
    if (view.inputState.compositionFirstChange) {
      userEvent += ".start";
      view.inputState.compositionFirstChange = false;
    }
  }
  return startState.update(tr, { userEvent, scrollIntoView: true });
}
function findDiff(a, b, preferredPos, preferredSide) {
  let minLen = Math.min(a.length, b.length);
  let from = 0;
  while (from < minLen && a.charCodeAt(from) == b.charCodeAt(from))
    from++;
  if (from == minLen && a.length == b.length)
    return null;
  let toA = a.length, toB = b.length;
  while (toA > 0 && toB > 0 && a.charCodeAt(toA - 1) == b.charCodeAt(toB - 1)) {
    toA--;
    toB--;
  }
  if (preferredSide == "end") {
    let adjust = Math.max(0, from - Math.min(toA, toB));
    preferredPos -= toA + adjust - from;
  }
  if (toA < from && a.length < b.length) {
    let move = preferredPos <= from && preferredPos >= toA ? from - preferredPos : 0;
    from -= move;
    toB = from + (toB - toA);
    toA = from;
  } else if (toB < from) {
    let move = preferredPos <= from && preferredPos >= toB ? from - preferredPos : 0;
    from -= move;
    toA = from + (toA - toB);
    toB = from;
  }
  return { from, toA, toB };
}
function selectionPoints(view) {
  let result = [];
  if (view.root.activeElement != view.contentDOM)
    return result;
  let { anchorNode, anchorOffset, focusNode, focusOffset } = view.observer.selectionRange;
  if (anchorNode) {
    result.push(new DOMPoint(anchorNode, anchorOffset));
    if (focusNode != anchorNode || focusOffset != anchorOffset)
      result.push(new DOMPoint(focusNode, focusOffset));
  }
  return result;
}
function selectionFromPoints(points, base2) {
  if (points.length == 0)
    return null;
  let anchor = points[0].pos, head = points.length == 2 ? points[1].pos : anchor;
  return anchor > -1 && head > -1 ? EditorSelection.single(anchor + base2, head + base2) : null;
}
var observeOptions = {
  childList: true,
  characterData: true,
  subtree: true,
  attributes: true,
  characterDataOldValue: true
};
var useCharData = browser.ie && browser.ie_version <= 11;
var DOMObserver = class {
  constructor(view) {
    this.view = view;
    this.active = false;
    this.selectionRange = new DOMSelectionState();
    this.selectionChanged = false;
    this.delayedFlush = -1;
    this.resizeTimeout = -1;
    this.queue = [];
    this.delayedAndroidKey = null;
    this.flushingAndroidKey = -1;
    this.lastChange = 0;
    this.scrollTargets = [];
    this.intersection = null;
    this.resizeScroll = null;
    this.intersecting = false;
    this.gapIntersection = null;
    this.gaps = [];
    this.printQuery = null;
    this.parentCheck = -1;
    this.dom = view.contentDOM;
    this.observer = new MutationObserver((mutations) => {
      for (let mut of mutations)
        this.queue.push(mut);
      if ((browser.ie && browser.ie_version <= 11 || browser.ios && view.composing) && mutations.some((m) => m.type == "childList" && m.removedNodes.length || m.type == "characterData" && m.oldValue.length > m.target.nodeValue.length))
        this.flushSoon();
      else
        this.flush();
    });
    if (useCharData)
      this.onCharData = (event) => {
        this.queue.push({
          target: event.target,
          type: "characterData",
          oldValue: event.prevValue
        });
        this.flushSoon();
      };
    this.onSelectionChange = this.onSelectionChange.bind(this);
    this.onResize = this.onResize.bind(this);
    this.onPrint = this.onPrint.bind(this);
    this.onScroll = this.onScroll.bind(this);
    if (window.matchMedia)
      this.printQuery = window.matchMedia("print");
    if (typeof ResizeObserver == "function") {
      this.resizeScroll = new ResizeObserver(() => {
        var _a2;
        if (((_a2 = this.view.docView) === null || _a2 === void 0 ? void 0 : _a2.lastUpdate) < Date.now() - 75)
          this.onResize();
      });
      this.resizeScroll.observe(view.scrollDOM);
    }
    this.addWindowListeners(this.win = view.win);
    this.start();
    if (typeof IntersectionObserver == "function") {
      this.intersection = new IntersectionObserver((entries) => {
        if (this.parentCheck < 0)
          this.parentCheck = setTimeout(this.listenForScroll.bind(this), 1e3);
        if (entries.length > 0 && entries[entries.length - 1].intersectionRatio > 0 != this.intersecting) {
          this.intersecting = !this.intersecting;
          if (this.intersecting != this.view.inView)
            this.onScrollChanged(document.createEvent("Event"));
        }
      }, { threshold: [0, 1e-3] });
      this.intersection.observe(this.dom);
      this.gapIntersection = new IntersectionObserver((entries) => {
        if (entries.length > 0 && entries[entries.length - 1].intersectionRatio > 0)
          this.onScrollChanged(document.createEvent("Event"));
      }, {});
    }
    this.listenForScroll();
    this.readSelectionRange();
  }
  onScrollChanged(e) {
    this.view.inputState.runHandlers("scroll", e);
    if (this.intersecting)
      this.view.measure();
  }
  onScroll(e) {
    if (this.intersecting)
      this.flush(false);
    this.onScrollChanged(e);
  }
  onResize() {
    if (this.resizeTimeout < 0)
      this.resizeTimeout = setTimeout(() => {
        this.resizeTimeout = -1;
        this.view.requestMeasure();
      }, 50);
  }
  onPrint(event) {
    if (event.type == "change" && !event.matches)
      return;
    this.view.viewState.printing = true;
    this.view.measure();
    setTimeout(() => {
      this.view.viewState.printing = false;
      this.view.requestMeasure();
    }, 500);
  }
  updateGaps(gaps) {
    if (this.gapIntersection && (gaps.length != this.gaps.length || this.gaps.some((g, i) => g != gaps[i]))) {
      this.gapIntersection.disconnect();
      for (let gap of gaps)
        this.gapIntersection.observe(gap);
      this.gaps = gaps;
    }
  }
  onSelectionChange(event) {
    let wasChanged = this.selectionChanged;
    if (!this.readSelectionRange() || this.delayedAndroidKey)
      return;
    let { view } = this, sel = this.selectionRange;
    if (view.state.facet(editable) ? view.root.activeElement != this.dom : !hasSelection(view.dom, sel))
      return;
    let context = sel.anchorNode && view.docView.nearest(sel.anchorNode);
    if (context && context.ignoreEvent(event)) {
      if (!wasChanged)
        this.selectionChanged = false;
      return;
    }
    if ((browser.ie && browser.ie_version <= 11 || browser.android && browser.chrome) && !view.state.selection.main.empty && // (Selection.isCollapsed isn't reliable on IE)
    sel.focusNode && isEquivalentPosition(sel.focusNode, sel.focusOffset, sel.anchorNode, sel.anchorOffset))
      this.flushSoon();
    else
      this.flush(false);
  }
  readSelectionRange() {
    let { view } = this;
    let selection = getSelection(view.root);
    if (!selection)
      return false;
    let range = browser.safari && view.root.nodeType == 11 && deepActiveElement(this.dom.ownerDocument) == this.dom && safariSelectionRangeHack(this.view, selection) || selection;
    if (!range || this.selectionRange.eq(range))
      return false;
    let local = hasSelection(this.dom, range);
    if (local && !this.selectionChanged && view.inputState.lastFocusTime > Date.now() - 200 && view.inputState.lastTouchTime < Date.now() - 300 && atElementStart(this.dom, range)) {
      this.view.inputState.lastFocusTime = 0;
      view.docView.updateSelection();
      return false;
    }
    this.selectionRange.setRange(range);
    if (local)
      this.selectionChanged = true;
    return true;
  }
  setSelectionRange(anchor, head) {
    this.selectionRange.set(anchor.node, anchor.offset, head.node, head.offset);
    this.selectionChanged = false;
  }
  clearSelectionRange() {
    this.selectionRange.set(null, 0, null, 0);
  }
  listenForScroll() {
    this.parentCheck = -1;
    let i = 0, changed = null;
    for (let dom = this.dom; dom; ) {
      if (dom.nodeType == 1) {
        if (!changed && i < this.scrollTargets.length && this.scrollTargets[i] == dom)
          i++;
        else if (!changed)
          changed = this.scrollTargets.slice(0, i);
        if (changed)
          changed.push(dom);
        dom = dom.assignedSlot || dom.parentNode;
      } else if (dom.nodeType == 11) {
        dom = dom.host;
      } else {
        break;
      }
    }
    if (i < this.scrollTargets.length && !changed)
      changed = this.scrollTargets.slice(0, i);
    if (changed) {
      for (let dom of this.scrollTargets)
        dom.removeEventListener("scroll", this.onScroll);
      for (let dom of this.scrollTargets = changed)
        dom.addEventListener("scroll", this.onScroll);
    }
  }
  ignore(f) {
    if (!this.active)
      return f();
    try {
      this.stop();
      return f();
    } finally {
      this.start();
      this.clear();
    }
  }
  start() {
    if (this.active)
      return;
    this.observer.observe(this.dom, observeOptions);
    if (useCharData)
      this.dom.addEventListener("DOMCharacterDataModified", this.onCharData);
    this.active = true;
  }
  stop() {
    if (!this.active)
      return;
    this.active = false;
    this.observer.disconnect();
    if (useCharData)
      this.dom.removeEventListener("DOMCharacterDataModified", this.onCharData);
  }
  // Throw away any pending changes
  clear() {
    this.processRecords();
    this.queue.length = 0;
    this.selectionChanged = false;
  }
  // Chrome Android, especially in combination with GBoard, not only
  // doesn't reliably fire regular key events, but also often
  // surrounds the effect of enter or backspace with a bunch of
  // composition events that, when interrupted, cause text duplication
  // or other kinds of corruption. This hack makes the editor back off
  // from handling DOM changes for a moment when such a key is
  // detected (via beforeinput or keydown), and then tries to flush
  // them or, if that has no effect, dispatches the given key.
  delayAndroidKey(key, keyCode) {
    var _a2;
    if (!this.delayedAndroidKey) {
      let flush = () => {
        let key2 = this.delayedAndroidKey;
        if (key2) {
          this.clearDelayedAndroidKey();
          this.view.inputState.lastKeyCode = key2.keyCode;
          this.view.inputState.lastKeyTime = Date.now();
          let flushed = this.flush();
          if (!flushed && key2.force)
            dispatchKey(this.dom, key2.key, key2.keyCode);
        }
      };
      this.flushingAndroidKey = this.view.win.requestAnimationFrame(flush);
    }
    if (!this.delayedAndroidKey || key == "Enter")
      this.delayedAndroidKey = {
        key,
        keyCode,
        // Only run the key handler when no changes are detected if
        // this isn't coming right after another change, in which case
        // it is probably part of a weird chain of updates, and should
        // be ignored if it returns the DOM to its previous state.
        force: this.lastChange < Date.now() - 50 || !!((_a2 = this.delayedAndroidKey) === null || _a2 === void 0 ? void 0 : _a2.force)
      };
  }
  clearDelayedAndroidKey() {
    this.win.cancelAnimationFrame(this.flushingAndroidKey);
    this.delayedAndroidKey = null;
    this.flushingAndroidKey = -1;
  }
  flushSoon() {
    if (this.delayedFlush < 0)
      this.delayedFlush = this.view.win.requestAnimationFrame(() => {
        this.delayedFlush = -1;
        this.flush();
      });
  }
  forceFlush() {
    if (this.delayedFlush >= 0) {
      this.view.win.cancelAnimationFrame(this.delayedFlush);
      this.delayedFlush = -1;
    }
    this.flush();
  }
  pendingRecords() {
    for (let mut of this.observer.takeRecords())
      this.queue.push(mut);
    return this.queue;
  }
  processRecords() {
    let records = this.pendingRecords();
    if (records.length)
      this.queue = [];
    let from = -1, to = -1, typeOver = false;
    for (let record of records) {
      let range = this.readMutation(record);
      if (!range)
        continue;
      if (range.typeOver)
        typeOver = true;
      if (from == -1) {
        ({ from, to } = range);
      } else {
        from = Math.min(range.from, from);
        to = Math.max(range.to, to);
      }
    }
    return { from, to, typeOver };
  }
  readChange() {
    let { from, to, typeOver } = this.processRecords();
    let newSel = this.selectionChanged && hasSelection(this.dom, this.selectionRange);
    if (from < 0 && !newSel)
      return null;
    if (from > -1)
      this.lastChange = Date.now();
    this.view.inputState.lastFocusTime = 0;
    this.selectionChanged = false;
    let change = new DOMChange(this.view, from, to, typeOver);
    this.view.docView.domChanged = { newSel: change.newSel ? change.newSel.main : null };
    return change;
  }
  // Apply pending changes, if any
  flush(readSelection = true) {
    if (this.delayedFlush >= 0 || this.delayedAndroidKey)
      return false;
    if (readSelection)
      this.readSelectionRange();
    let domChange = this.readChange();
    if (!domChange) {
      this.view.requestMeasure();
      return false;
    }
    let startState = this.view.state;
    let handled = applyDOMChange(this.view, domChange);
    if (this.view.state == startState)
      this.view.update([]);
    return handled;
  }
  readMutation(rec) {
    let cView = this.view.docView.nearest(rec.target);
    if (!cView || cView.ignoreMutation(rec))
      return null;
    cView.markDirty(rec.type == "attributes");
    if (rec.type == "attributes")
      cView.flags |= 4;
    if (rec.type == "childList") {
      let childBefore = findChild(cView, rec.previousSibling || rec.target.previousSibling, -1);
      let childAfter = findChild(cView, rec.nextSibling || rec.target.nextSibling, 1);
      return {
        from: childBefore ? cView.posAfter(childBefore) : cView.posAtStart,
        to: childAfter ? cView.posBefore(childAfter) : cView.posAtEnd,
        typeOver: false
      };
    } else if (rec.type == "characterData") {
      return { from: cView.posAtStart, to: cView.posAtEnd, typeOver: rec.target.nodeValue == rec.oldValue };
    } else {
      return null;
    }
  }
  setWindow(win) {
    if (win != this.win) {
      this.removeWindowListeners(this.win);
      this.win = win;
      this.addWindowListeners(this.win);
    }
  }
  addWindowListeners(win) {
    win.addEventListener("resize", this.onResize);
    if (this.printQuery)
      this.printQuery.addEventListener("change", this.onPrint);
    else
      win.addEventListener("beforeprint", this.onPrint);
    win.addEventListener("scroll", this.onScroll);
    win.document.addEventListener("selectionchange", this.onSelectionChange);
  }
  removeWindowListeners(win) {
    win.removeEventListener("scroll", this.onScroll);
    win.removeEventListener("resize", this.onResize);
    if (this.printQuery)
      this.printQuery.removeEventListener("change", this.onPrint);
    else
      win.removeEventListener("beforeprint", this.onPrint);
    win.document.removeEventListener("selectionchange", this.onSelectionChange);
  }
  destroy() {
    var _a2, _b, _c;
    this.stop();
    (_a2 = this.intersection) === null || _a2 === void 0 ? void 0 : _a2.disconnect();
    (_b = this.gapIntersection) === null || _b === void 0 ? void 0 : _b.disconnect();
    (_c = this.resizeScroll) === null || _c === void 0 ? void 0 : _c.disconnect();
    for (let dom of this.scrollTargets)
      dom.removeEventListener("scroll", this.onScroll);
    this.removeWindowListeners(this.win);
    clearTimeout(this.parentCheck);
    clearTimeout(this.resizeTimeout);
    this.win.cancelAnimationFrame(this.delayedFlush);
    this.win.cancelAnimationFrame(this.flushingAndroidKey);
  }
};
function findChild(cView, dom, dir) {
  while (dom) {
    let curView = ContentView.get(dom);
    if (curView && curView.parent == cView)
      return curView;
    let parent = dom.parentNode;
    dom = parent != cView.dom ? parent : dir > 0 ? dom.nextSibling : dom.previousSibling;
  }
  return null;
}
function buildSelectionRangeFromRange(view, range) {
  let anchorNode = range.startContainer, anchorOffset = range.startOffset;
  let focusNode = range.endContainer, focusOffset = range.endOffset;
  let curAnchor = view.docView.domAtPos(view.state.selection.main.anchor);
  if (isEquivalentPosition(curAnchor.node, curAnchor.offset, focusNode, focusOffset))
    [anchorNode, anchorOffset, focusNode, focusOffset] = [focusNode, focusOffset, anchorNode, anchorOffset];
  return { anchorNode, anchorOffset, focusNode, focusOffset };
}
function safariSelectionRangeHack(view, selection) {
  if (selection.getComposedRanges) {
    let range = selection.getComposedRanges(view.root)[0];
    if (range)
      return buildSelectionRangeFromRange(view, range);
  }
  let found = null;
  function read(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
    found = event.getTargetRanges()[0];
  }
  view.contentDOM.addEventListener("beforeinput", read, true);
  view.dom.ownerDocument.execCommand("indent");
  view.contentDOM.removeEventListener("beforeinput", read, true);
  return found ? buildSelectionRangeFromRange(view, found) : null;
}
var EditorView = class _EditorView {
  /**
  The current editor state.
  */
  get state() {
    return this.viewState.state;
  }
  /**
  To be able to display large documents without consuming too much
  memory or overloading the browser, CodeMirror only draws the
  code that is visible (plus a margin around it) to the DOM. This
  property tells you the extent of the current drawn viewport, in
  document positions.
  */
  get viewport() {
    return this.viewState.viewport;
  }
  /**
  When there are, for example, large collapsed ranges in the
  viewport, its size can be a lot bigger than the actual visible
  content. Thus, if you are doing something like styling the
  content in the viewport, it is preferable to only do so for
  these ranges, which are the subset of the viewport that is
  actually drawn.
  */
  get visibleRanges() {
    return this.viewState.visibleRanges;
  }
  /**
  Returns false when the editor is entirely scrolled out of view
  or otherwise hidden.
  */
  get inView() {
    return this.viewState.inView;
  }
  /**
  Indicates whether the user is currently composing text via
  [IME](https://en.wikipedia.org/wiki/Input_method), and at least
  one change has been made in the current composition.
  */
  get composing() {
    return this.inputState.composing > 0;
  }
  /**
  Indicates whether the user is currently in composing state. Note
  that on some platforms, like Android, this will be the case a
  lot, since just putting the cursor on a word starts a
  composition there.
  */
  get compositionStarted() {
    return this.inputState.composing >= 0;
  }
  /**
  The document or shadow root that the view lives in.
  */
  get root() {
    return this._root;
  }
  /**
  @internal
  */
  get win() {
    return this.dom.ownerDocument.defaultView || window;
  }
  /**
  Construct a new view. You'll want to either provide a `parent`
  option, or put `view.dom` into your document after creating a
  view, so that the user can see the editor.
  */
  constructor(config = {}) {
    this.plugins = [];
    this.pluginMap = /* @__PURE__ */ new Map();
    this.editorAttrs = {};
    this.contentAttrs = {};
    this.bidiCache = [];
    this.destroyed = false;
    this.updateState = 2;
    this.measureScheduled = -1;
    this.measureRequests = [];
    this.contentDOM = document.createElement("div");
    this.scrollDOM = document.createElement("div");
    this.scrollDOM.tabIndex = -1;
    this.scrollDOM.className = "cm-scroller";
    this.scrollDOM.appendChild(this.contentDOM);
    this.announceDOM = document.createElement("div");
    this.announceDOM.className = "cm-announced";
    this.announceDOM.setAttribute("aria-live", "polite");
    this.dom = document.createElement("div");
    this.dom.appendChild(this.announceDOM);
    this.dom.appendChild(this.scrollDOM);
    if (config.parent)
      config.parent.appendChild(this.dom);
    let { dispatch } = config;
    this.dispatchTransactions = config.dispatchTransactions || dispatch && ((trs) => trs.forEach((tr) => dispatch(tr, this))) || ((trs) => this.update(trs));
    this.dispatch = this.dispatch.bind(this);
    this._root = config.root || getRoot(config.parent) || document;
    this.viewState = new ViewState(config.state || EditorState.create(config));
    if (config.scrollTo && config.scrollTo.is(scrollIntoView))
      this.viewState.scrollTarget = config.scrollTo.value.clip(this.viewState.state);
    this.plugins = this.state.facet(viewPlugin).map((spec) => new PluginInstance(spec));
    for (let plugin of this.plugins)
      plugin.update(this);
    this.observer = new DOMObserver(this);
    this.inputState = new InputState(this);
    this.inputState.ensureHandlers(this.plugins);
    this.docView = new DocView(this);
    this.mountStyles();
    this.updateAttrs();
    this.updateState = 0;
    this.requestMeasure();
  }
  dispatch(...input) {
    let trs = input.length == 1 && input[0] instanceof Transaction ? input : input.length == 1 && Array.isArray(input[0]) ? input[0] : [this.state.update(...input)];
    this.dispatchTransactions(trs, this);
  }
  /**
  Update the view for the given array of transactions. This will
  update the visible document and selection to match the state
  produced by the transactions, and notify view plugins of the
  change. You should usually call
  [`dispatch`](https://codemirror.net/6/docs/ref/#view.EditorView.dispatch) instead, which uses this
  as a primitive.
  */
  update(transactions) {
    if (this.updateState != 0)
      throw new Error("Calls to EditorView.update are not allowed while an update is in progress");
    let redrawn = false, attrsChanged = false, update;
    let state = this.state;
    for (let tr of transactions) {
      if (tr.startState != state)
        throw new RangeError("Trying to update state with a transaction that doesn't start from the previous state.");
      state = tr.state;
    }
    if (this.destroyed) {
      this.viewState.state = state;
      return;
    }
    let focus = this.hasFocus, focusFlag = 0, dispatchFocus = null;
    if (transactions.some((tr) => tr.annotation(isFocusChange))) {
      this.inputState.notifiedFocused = focus;
      focusFlag = 1;
    } else if (focus != this.inputState.notifiedFocused) {
      this.inputState.notifiedFocused = focus;
      dispatchFocus = focusChangeTransaction(state, focus);
      if (!dispatchFocus)
        focusFlag = 1;
    }
    let pendingKey = this.observer.delayedAndroidKey, domChange = null;
    if (pendingKey) {
      this.observer.clearDelayedAndroidKey();
      domChange = this.observer.readChange();
      if (domChange && !this.state.doc.eq(state.doc) || !this.state.selection.eq(state.selection))
        domChange = null;
    } else {
      this.observer.clear();
    }
    if (state.facet(EditorState.phrases) != this.state.facet(EditorState.phrases))
      return this.setState(state);
    update = ViewUpdate.create(this, state, transactions);
    update.flags |= focusFlag;
    let scrollTarget = this.viewState.scrollTarget;
    try {
      this.updateState = 2;
      for (let tr of transactions) {
        if (scrollTarget)
          scrollTarget = scrollTarget.map(tr.changes);
        if (tr.scrollIntoView) {
          let { main } = tr.state.selection;
          scrollTarget = new ScrollTarget(main.empty ? main : EditorSelection.cursor(main.head, main.head > main.anchor ? -1 : 1));
        }
        for (let e of tr.effects)
          if (e.is(scrollIntoView))
            scrollTarget = e.value.clip(this.state);
      }
      this.viewState.update(update, scrollTarget);
      this.bidiCache = CachedOrder.update(this.bidiCache, update.changes);
      if (!update.empty) {
        this.updatePlugins(update);
        this.inputState.update(update);
      }
      redrawn = this.docView.update(update);
      if (this.state.facet(styleModule) != this.styleModules)
        this.mountStyles();
      attrsChanged = this.updateAttrs();
      this.showAnnouncements(transactions);
      this.docView.updateSelection(redrawn, transactions.some((tr) => tr.isUserEvent("select.pointer")));
    } finally {
      this.updateState = 0;
    }
    if (update.startState.facet(theme) != update.state.facet(theme))
      this.viewState.mustMeasureContent = true;
    if (redrawn || attrsChanged || scrollTarget || this.viewState.mustEnforceCursorAssoc || this.viewState.mustMeasureContent)
      this.requestMeasure();
    if (redrawn)
      this.docViewUpdate();
    if (!update.empty)
      for (let listener of this.state.facet(updateListener)) {
        try {
          listener(update);
        } catch (e) {
          logException(this.state, e, "update listener");
        }
      }
    if (dispatchFocus || domChange)
      Promise.resolve().then(() => {
        if (dispatchFocus && this.state == dispatchFocus.startState)
          this.dispatch(dispatchFocus);
        if (domChange) {
          if (!applyDOMChange(this, domChange) && pendingKey.force)
            dispatchKey(this.contentDOM, pendingKey.key, pendingKey.keyCode);
        }
      });
  }
  /**
  Reset the view to the given state. (This will cause the entire
  document to be redrawn and all view plugins to be reinitialized,
  so you should probably only use it when the new state isn't
  derived from the old state. Otherwise, use
  [`dispatch`](https://codemirror.net/6/docs/ref/#view.EditorView.dispatch) instead.)
  */
  setState(newState) {
    if (this.updateState != 0)
      throw new Error("Calls to EditorView.setState are not allowed while an update is in progress");
    if (this.destroyed) {
      this.viewState.state = newState;
      return;
    }
    this.updateState = 2;
    let hadFocus = this.hasFocus;
    try {
      for (let plugin of this.plugins)
        plugin.destroy(this);
      this.viewState = new ViewState(newState);
      this.plugins = newState.facet(viewPlugin).map((spec) => new PluginInstance(spec));
      this.pluginMap.clear();
      for (let plugin of this.plugins)
        plugin.update(this);
      this.docView.destroy();
      this.docView = new DocView(this);
      this.inputState.ensureHandlers(this.plugins);
      this.mountStyles();
      this.updateAttrs();
      this.bidiCache = [];
    } finally {
      this.updateState = 0;
    }
    if (hadFocus)
      this.focus();
    this.requestMeasure();
  }
  updatePlugins(update) {
    let prevSpecs = update.startState.facet(viewPlugin), specs = update.state.facet(viewPlugin);
    if (prevSpecs != specs) {
      let newPlugins = [];
      for (let spec of specs) {
        let found = prevSpecs.indexOf(spec);
        if (found < 0) {
          newPlugins.push(new PluginInstance(spec));
        } else {
          let plugin = this.plugins[found];
          plugin.mustUpdate = update;
          newPlugins.push(plugin);
        }
      }
      for (let plugin of this.plugins)
        if (plugin.mustUpdate != update)
          plugin.destroy(this);
      this.plugins = newPlugins;
      this.pluginMap.clear();
    } else {
      for (let p of this.plugins)
        p.mustUpdate = update;
    }
    for (let i = 0; i < this.plugins.length; i++)
      this.plugins[i].update(this);
    if (prevSpecs != specs)
      this.inputState.ensureHandlers(this.plugins);
  }
  docViewUpdate() {
    for (let plugin of this.plugins) {
      let val = plugin.value;
      if (val && val.docViewUpdate) {
        try {
          val.docViewUpdate(this);
        } catch (e) {
          logException(this.state, e, "doc view update listener");
        }
      }
    }
  }
  /**
  @internal
  */
  measure(flush = true) {
    if (this.destroyed)
      return;
    if (this.measureScheduled > -1)
      this.win.cancelAnimationFrame(this.measureScheduled);
    if (this.observer.delayedAndroidKey) {
      this.measureScheduled = -1;
      this.requestMeasure();
      return;
    }
    this.measureScheduled = 0;
    if (flush)
      this.observer.forceFlush();
    let updated = null;
    let sDOM = this.scrollDOM, scrollTop = sDOM.scrollTop * this.scaleY;
    let { scrollAnchorPos, scrollAnchorHeight } = this.viewState;
    if (Math.abs(scrollTop - this.viewState.scrollTop) > 1)
      scrollAnchorHeight = -1;
    this.viewState.scrollAnchorHeight = -1;
    try {
      for (let i = 0; ; i++) {
        if (scrollAnchorHeight < 0) {
          if (isScrolledToBottom(sDOM)) {
            scrollAnchorPos = -1;
            scrollAnchorHeight = this.viewState.heightMap.height;
          } else {
            let block = this.viewState.scrollAnchorAt(scrollTop);
            scrollAnchorPos = block.from;
            scrollAnchorHeight = block.top;
          }
        }
        this.updateState = 1;
        let changed = this.viewState.measure(this);
        if (!changed && !this.measureRequests.length && this.viewState.scrollTarget == null)
          break;
        if (i > 5) {
          console.warn(this.measureRequests.length ? "Measure loop restarted more than 5 times" : "Viewport failed to stabilize");
          break;
        }
        let measuring = [];
        if (!(changed & 4))
          [this.measureRequests, measuring] = [measuring, this.measureRequests];
        let measured = measuring.map((m) => {
          try {
            return m.read(this);
          } catch (e) {
            logException(this.state, e);
            return BadMeasure;
          }
        });
        let update = ViewUpdate.create(this, this.state, []), redrawn = false;
        update.flags |= changed;
        if (!updated)
          updated = update;
        else
          updated.flags |= changed;
        this.updateState = 2;
        if (!update.empty) {
          this.updatePlugins(update);
          this.inputState.update(update);
          this.updateAttrs();
          redrawn = this.docView.update(update);
          if (redrawn)
            this.docViewUpdate();
        }
        for (let i2 = 0; i2 < measuring.length; i2++)
          if (measured[i2] != BadMeasure) {
            try {
              let m = measuring[i2];
              if (m.write)
                m.write(measured[i2], this);
            } catch (e) {
              logException(this.state, e);
            }
          }
        if (redrawn)
          this.docView.updateSelection(true);
        if (!update.viewportChanged && this.measureRequests.length == 0) {
          if (this.viewState.editorHeight) {
            if (this.viewState.scrollTarget) {
              this.docView.scrollIntoView(this.viewState.scrollTarget);
              this.viewState.scrollTarget = null;
              scrollAnchorHeight = -1;
              continue;
            } else {
              let newAnchorHeight = scrollAnchorPos < 0 ? this.viewState.heightMap.height : this.viewState.lineBlockAt(scrollAnchorPos).top;
              let diff = newAnchorHeight - scrollAnchorHeight;
              if (diff > 1 || diff < -1) {
                scrollTop = scrollTop + diff;
                sDOM.scrollTop = scrollTop / this.scaleY;
                scrollAnchorHeight = -1;
                continue;
              }
            }
          }
          break;
        }
      }
    } finally {
      this.updateState = 0;
      this.measureScheduled = -1;
    }
    if (updated && !updated.empty)
      for (let listener of this.state.facet(updateListener))
        listener(updated);
  }
  /**
  Get the CSS classes for the currently active editor themes.
  */
  get themeClasses() {
    return baseThemeID + " " + (this.state.facet(darkTheme) ? baseDarkID : baseLightID) + " " + this.state.facet(theme);
  }
  updateAttrs() {
    let editorAttrs = attrsFromFacet(this, editorAttributes, {
      class: "cm-editor" + (this.hasFocus ? " cm-focused " : " ") + this.themeClasses
    });
    let contentAttrs = {
      spellcheck: "false",
      autocorrect: "off",
      autocapitalize: "off",
      translate: "no",
      contenteditable: !this.state.facet(editable) ? "false" : "true",
      class: "cm-content",
      style: `${browser.tabSize}: ${this.state.tabSize}`,
      role: "textbox",
      "aria-multiline": "true"
    };
    if (this.state.readOnly)
      contentAttrs["aria-readonly"] = "true";
    attrsFromFacet(this, contentAttributes, contentAttrs);
    let changed = this.observer.ignore(() => {
      let changedContent = updateAttrs(this.contentDOM, this.contentAttrs, contentAttrs);
      let changedEditor = updateAttrs(this.dom, this.editorAttrs, editorAttrs);
      return changedContent || changedEditor;
    });
    this.editorAttrs = editorAttrs;
    this.contentAttrs = contentAttrs;
    return changed;
  }
  showAnnouncements(trs) {
    let first = true;
    for (let tr of trs)
      for (let effect of tr.effects)
        if (effect.is(_EditorView.announce)) {
          if (first)
            this.announceDOM.textContent = "";
          first = false;
          let div = this.announceDOM.appendChild(document.createElement("div"));
          div.textContent = effect.value;
        }
  }
  mountStyles() {
    this.styleModules = this.state.facet(styleModule);
    let nonce = this.state.facet(_EditorView.cspNonce);
    StyleModule.mount(this.root, this.styleModules.concat(baseTheme$1).reverse(), nonce ? { nonce } : void 0);
  }
  readMeasured() {
    if (this.updateState == 2)
      throw new Error("Reading the editor layout isn't allowed during an update");
    if (this.updateState == 0 && this.measureScheduled > -1)
      this.measure(false);
  }
  /**
  Schedule a layout measurement, optionally providing callbacks to
  do custom DOM measuring followed by a DOM write phase. Using
  this is preferable reading DOM layout directly from, for
  example, an event handler, because it'll make sure measuring and
  drawing done by other components is synchronized, avoiding
  unnecessary DOM layout computations.
  */
  requestMeasure(request) {
    if (this.measureScheduled < 0)
      this.measureScheduled = this.win.requestAnimationFrame(() => this.measure());
    if (request) {
      if (this.measureRequests.indexOf(request) > -1)
        return;
      if (request.key != null)
        for (let i = 0; i < this.measureRequests.length; i++) {
          if (this.measureRequests[i].key === request.key) {
            this.measureRequests[i] = request;
            return;
          }
        }
      this.measureRequests.push(request);
    }
  }
  /**
  Get the value of a specific plugin, if present. Note that
  plugins that crash can be dropped from a view, so even when you
  know you registered a given plugin, it is recommended to check
  the return value of this method.
  */
  plugin(plugin) {
    let known = this.pluginMap.get(plugin);
    if (known === void 0 || known && known.spec != plugin)
      this.pluginMap.set(plugin, known = this.plugins.find((p) => p.spec == plugin) || null);
    return known && known.update(this).value;
  }
  /**
  The top position of the document, in screen coordinates. This
  may be negative when the editor is scrolled down. Points
  directly to the top of the first line, not above the padding.
  */
  get documentTop() {
    return this.contentDOM.getBoundingClientRect().top + this.viewState.paddingTop;
  }
  /**
  Reports the padding above and below the document.
  */
  get documentPadding() {
    return { top: this.viewState.paddingTop, bottom: this.viewState.paddingBottom };
  }
  /**
  If the editor is transformed with CSS, this provides the scale
  along the X axis. Otherwise, it will just be 1. Note that
  transforms other than translation and scaling are not supported.
  */
  get scaleX() {
    return this.viewState.scaleX;
  }
  /**
  Provide the CSS transformed scale along the Y axis.
  */
  get scaleY() {
    return this.viewState.scaleY;
  }
  /**
  Find the text line or block widget at the given vertical
  position (which is interpreted as relative to the [top of the
  document](https://codemirror.net/6/docs/ref/#view.EditorView.documentTop)).
  */
  elementAtHeight(height) {
    this.readMeasured();
    return this.viewState.elementAtHeight(height);
  }
  /**
  Find the line block (see
  [`lineBlockAt`](https://codemirror.net/6/docs/ref/#view.EditorView.lineBlockAt) at the given
  height, again interpreted relative to the [top of the
  document](https://codemirror.net/6/docs/ref/#view.EditorView.documentTop).
  */
  lineBlockAtHeight(height) {
    this.readMeasured();
    return this.viewState.lineBlockAtHeight(height);
  }
  /**
  Get the extent and vertical position of all [line
  blocks](https://codemirror.net/6/docs/ref/#view.EditorView.lineBlockAt) in the viewport. Positions
  are relative to the [top of the
  document](https://codemirror.net/6/docs/ref/#view.EditorView.documentTop);
  */
  get viewportLineBlocks() {
    return this.viewState.viewportLines;
  }
  /**
  Find the line block around the given document position. A line
  block is a range delimited on both sides by either a
  non-[hidden](https://codemirror.net/6/docs/ref/#view.Decoration^replace) line breaks, or the
  start/end of the document. It will usually just hold a line of
  text, but may be broken into multiple textblocks by block
  widgets.
  */
  lineBlockAt(pos) {
    return this.viewState.lineBlockAt(pos);
  }
  /**
  The editor's total content height.
  */
  get contentHeight() {
    return this.viewState.contentHeight;
  }
  /**
  Move a cursor position by [grapheme
  cluster](https://codemirror.net/6/docs/ref/#state.findClusterBreak). `forward` determines whether
  the motion is away from the line start, or towards it. In
  bidirectional text, the line is traversed in visual order, using
  the editor's [text direction](https://codemirror.net/6/docs/ref/#view.EditorView.textDirection).
  When the start position was the last one on the line, the
  returned position will be across the line break. If there is no
  further line, the original position is returned.
  
  By default, this method moves over a single cluster. The
  optional `by` argument can be used to move across more. It will
  be called with the first cluster as argument, and should return
  a predicate that determines, for each subsequent cluster,
  whether it should also be moved over.
  */
  moveByChar(start, forward, by) {
    return skipAtoms(this, start, moveByChar(this, start, forward, by));
  }
  /**
  Move a cursor position across the next group of either
  [letters](https://codemirror.net/6/docs/ref/#state.EditorState.charCategorizer) or non-letter
  non-whitespace characters.
  */
  moveByGroup(start, forward) {
    return skipAtoms(this, start, moveByChar(this, start, forward, (initial) => byGroup(this, start.head, initial)));
  }
  /**
  Get the cursor position visually at the start or end of a line.
  Note that this may differ from the _logical_ position at its
  start or end (which is simply at `line.from`/`line.to`) if text
  at the start or end goes against the line's base text direction.
  */
  visualLineSide(line, end) {
    let order = this.bidiSpans(line), dir = this.textDirectionAt(line.from);
    let span = order[end ? order.length - 1 : 0];
    return EditorSelection.cursor(span.side(end, dir) + line.from, span.forward(!end, dir) ? 1 : -1);
  }
  /**
  Move to the next line boundary in the given direction. If
  `includeWrap` is true, line wrapping is on, and there is a
  further wrap point on the current line, the wrap point will be
  returned. Otherwise this function will return the start or end
  of the line.
  */
  moveToLineBoundary(start, forward, includeWrap = true) {
    return moveToLineBoundary(this, start, forward, includeWrap);
  }
  /**
  Move a cursor position vertically. When `distance` isn't given,
  it defaults to moving to the next line (including wrapped
  lines). Otherwise, `distance` should provide a positive distance
  in pixels.
  
  When `start` has a
  [`goalColumn`](https://codemirror.net/6/docs/ref/#state.SelectionRange.goalColumn), the vertical
  motion will use that as a target horizontal position. Otherwise,
  the cursor's own horizontal position is used. The returned
  cursor will have its goal column set to whichever column was
  used.
  */
  moveVertically(start, forward, distance) {
    return skipAtoms(this, start, moveVertically(this, start, forward, distance));
  }
  /**
  Find the DOM parent node and offset (child offset if `node` is
  an element, character offset when it is a text node) at the
  given document position.
  
  Note that for positions that aren't currently in
  `visibleRanges`, the resulting DOM position isn't necessarily
  meaningful (it may just point before or after a placeholder
  element).
  */
  domAtPos(pos) {
    return this.docView.domAtPos(pos);
  }
  /**
  Find the document position at the given DOM node. Can be useful
  for associating positions with DOM events. Will raise an error
  when `node` isn't part of the editor content.
  */
  posAtDOM(node, offset = 0) {
    return this.docView.posFromDOM(node, offset);
  }
  posAtCoords(coords, precise = true) {
    this.readMeasured();
    return posAtCoords(this, coords, precise);
  }
  /**
  Get the screen coordinates at the given document position.
  `side` determines whether the coordinates are based on the
  element before (-1) or after (1) the position (if no element is
  available on the given side, the method will transparently use
  another strategy to get reasonable coordinates).
  */
  coordsAtPos(pos, side = 1) {
    this.readMeasured();
    let rect = this.docView.coordsAt(pos, side);
    if (!rect || rect.left == rect.right)
      return rect;
    let line = this.state.doc.lineAt(pos), order = this.bidiSpans(line);
    let span = order[BidiSpan.find(order, pos - line.from, -1, side)];
    return flattenRect(rect, span.dir == Direction.LTR == side > 0);
  }
  /**
  Return the rectangle around a given character. If `pos` does not
  point in front of a character that is in the viewport and
  rendered (i.e. not replaced, not a line break), this will return
  null. For space characters that are a line wrap point, this will
  return the position before the line break.
  */
  coordsForChar(pos) {
    this.readMeasured();
    return this.docView.coordsForChar(pos);
  }
  /**
  The default width of a character in the editor. May not
  accurately reflect the width of all characters (given variable
  width fonts or styling of invididual ranges).
  */
  get defaultCharacterWidth() {
    return this.viewState.heightOracle.charWidth;
  }
  /**
  The default height of a line in the editor. May not be accurate
  for all lines.
  */
  get defaultLineHeight() {
    return this.viewState.heightOracle.lineHeight;
  }
  /**
  The text direction
  ([`direction`](https://developer.mozilla.org/en-US/docs/Web/CSS/direction)
  CSS property) of the editor's content element.
  */
  get textDirection() {
    return this.viewState.defaultTextDirection;
  }
  /**
  Find the text direction of the block at the given position, as
  assigned by CSS. If
  [`perLineTextDirection`](https://codemirror.net/6/docs/ref/#view.EditorView^perLineTextDirection)
  isn't enabled, or the given position is outside of the viewport,
  this will always return the same as
  [`textDirection`](https://codemirror.net/6/docs/ref/#view.EditorView.textDirection). Note that
  this may trigger a DOM layout.
  */
  textDirectionAt(pos) {
    let perLine = this.state.facet(perLineTextDirection);
    if (!perLine || pos < this.viewport.from || pos > this.viewport.to)
      return this.textDirection;
    this.readMeasured();
    return this.docView.textDirectionAt(pos);
  }
  /**
  Whether this editor [wraps lines](https://codemirror.net/6/docs/ref/#view.EditorView.lineWrapping)
  (as determined by the
  [`white-space`](https://developer.mozilla.org/en-US/docs/Web/CSS/white-space)
  CSS property of its content element).
  */
  get lineWrapping() {
    return this.viewState.heightOracle.lineWrapping;
  }
  /**
  Returns the bidirectional text structure of the given line
  (which should be in the current document) as an array of span
  objects. The order of these spans matches the [text
  direction](https://codemirror.net/6/docs/ref/#view.EditorView.textDirection)—if that is
  left-to-right, the leftmost spans come first, otherwise the
  rightmost spans come first.
  */
  bidiSpans(line) {
    if (line.length > MaxBidiLine)
      return trivialOrder(line.length);
    let dir = this.textDirectionAt(line.from), isolates;
    for (let entry of this.bidiCache) {
      if (entry.from == line.from && entry.dir == dir && (entry.fresh || isolatesEq(entry.isolates, isolates = getIsolatedRanges(this, line))))
        return entry.order;
    }
    if (!isolates)
      isolates = getIsolatedRanges(this, line);
    let order = computeOrder(line.text, dir, isolates);
    this.bidiCache.push(new CachedOrder(line.from, line.to, dir, isolates, true, order));
    return order;
  }
  /**
  Check whether the editor has focus.
  */
  get hasFocus() {
    var _a2;
    return (this.dom.ownerDocument.hasFocus() || browser.safari && ((_a2 = this.inputState) === null || _a2 === void 0 ? void 0 : _a2.lastContextMenu) > Date.now() - 3e4) && this.root.activeElement == this.contentDOM;
  }
  /**
  Put focus on the editor.
  */
  focus() {
    this.observer.ignore(() => {
      focusPreventScroll(this.contentDOM);
      this.docView.updateSelection();
    });
  }
  /**
  Update the [root](https://codemirror.net/6/docs/ref/##view.EditorViewConfig.root) in which the editor lives. This is only
  necessary when moving the editor's existing DOM to a new window or shadow root.
  */
  setRoot(root2) {
    if (this._root != root2) {
      this._root = root2;
      this.observer.setWindow((root2.nodeType == 9 ? root2 : root2.ownerDocument).defaultView || window);
      this.mountStyles();
    }
  }
  /**
  Clean up this editor view, removing its element from the
  document, unregistering event handlers, and notifying
  plugins. The view instance can no longer be used after
  calling this.
  */
  destroy() {
    for (let plugin of this.plugins)
      plugin.destroy(this);
    this.plugins = [];
    this.inputState.destroy();
    this.docView.destroy();
    this.dom.remove();
    this.observer.destroy();
    if (this.measureScheduled > -1)
      this.win.cancelAnimationFrame(this.measureScheduled);
    this.destroyed = true;
  }
  /**
  Returns an effect that can be
  [added](https://codemirror.net/6/docs/ref/#state.TransactionSpec.effects) to a transaction to
  cause it to scroll the given position or range into view.
  */
  static scrollIntoView(pos, options = {}) {
    return scrollIntoView.of(new ScrollTarget(typeof pos == "number" ? EditorSelection.cursor(pos) : pos, options.y, options.x, options.yMargin, options.xMargin));
  }
  /**
  Return an effect that resets the editor to its current (at the
  time this method was called) scroll position. Note that this
  only affects the editor's own scrollable element, not parents.
  See also
  [`EditorViewConfig.scrollTo`](https://codemirror.net/6/docs/ref/#view.EditorViewConfig.scrollTo).
  
  The effect should be used with a document identical to the one
  it was created for. Failing to do so is not an error, but may
  not scroll to the expected position. You can
  [map](https://codemirror.net/6/docs/ref/#state.StateEffect.map) the effect to account for changes.
  */
  scrollSnapshot() {
    let { scrollTop, scrollLeft } = this.scrollDOM;
    let ref = this.viewState.scrollAnchorAt(scrollTop);
    return scrollIntoView.of(new ScrollTarget(EditorSelection.cursor(ref.from), "start", "start", ref.top - scrollTop, scrollLeft, true));
  }
  /**
  Returns an extension that can be used to add DOM event handlers.
  The value should be an object mapping event names to handler
  functions. For any given event, such functions are ordered by
  extension precedence, and the first handler to return true will
  be assumed to have handled that event, and no other handlers or
  built-in behavior will be activated for it. These are registered
  on the [content element](https://codemirror.net/6/docs/ref/#view.EditorView.contentDOM), except
  for `scroll` handlers, which will be called any time the
  editor's [scroll element](https://codemirror.net/6/docs/ref/#view.EditorView.scrollDOM) or one of
  its parent nodes is scrolled.
  */
  static domEventHandlers(handlers2) {
    return ViewPlugin.define(() => ({}), { eventHandlers: handlers2 });
  }
  /**
  Create an extension that registers DOM event observers. Contrary
  to event [handlers](https://codemirror.net/6/docs/ref/#view.EditorView^domEventHandlers),
  observers can't be prevented from running by a higher-precedence
  handler returning true. They also don't prevent other handlers
  and observers from running when they return true, and should not
  call `preventDefault`.
  */
  static domEventObservers(observers2) {
    return ViewPlugin.define(() => ({}), { eventObservers: observers2 });
  }
  /**
  Create a theme extension. The first argument can be a
  [`style-mod`](https://github.com/marijnh/style-mod#documentation)
  style spec providing the styles for the theme. These will be
  prefixed with a generated class for the style.
  
  Because the selectors will be prefixed with a scope class, rule
  that directly match the editor's [wrapper
  element](https://codemirror.net/6/docs/ref/#view.EditorView.dom)—to which the scope class will be
  added—need to be explicitly differentiated by adding an `&` to
  the selector for that element—for example
  `&.cm-focused`.
  
  When `dark` is set to true, the theme will be marked as dark,
  which will cause the `&dark` rules from [base
  themes](https://codemirror.net/6/docs/ref/#view.EditorView^baseTheme) to be used (as opposed to
  `&light` when a light theme is active).
  */
  static theme(spec, options) {
    let prefix = StyleModule.newName();
    let result = [theme.of(prefix), styleModule.of(buildTheme(`.${prefix}`, spec))];
    if (options && options.dark)
      result.push(darkTheme.of(true));
    return result;
  }
  /**
  Create an extension that adds styles to the base theme. Like
  with [`theme`](https://codemirror.net/6/docs/ref/#view.EditorView^theme), use `&` to indicate the
  place of the editor wrapper element when directly targeting
  that. You can also use `&dark` or `&light` instead to only
  target editors with a dark or light theme.
  */
  static baseTheme(spec) {
    return Prec.lowest(styleModule.of(buildTheme("." + baseThemeID, spec, lightDarkIDs)));
  }
  /**
  Retrieve an editor view instance from the view's DOM
  representation.
  */
  static findFromDOM(dom) {
    var _a2;
    let content2 = dom.querySelector(".cm-content");
    let cView = content2 && ContentView.get(content2) || ContentView.get(dom);
    return ((_a2 = cView === null || cView === void 0 ? void 0 : cView.rootView) === null || _a2 === void 0 ? void 0 : _a2.view) || null;
  }
};
EditorView.styleModule = styleModule;
EditorView.inputHandler = inputHandler;
EditorView.scrollHandler = scrollHandler;
EditorView.focusChangeEffect = focusChangeEffect;
EditorView.perLineTextDirection = perLineTextDirection;
EditorView.exceptionSink = exceptionSink;
EditorView.updateListener = updateListener;
EditorView.editable = editable;
EditorView.mouseSelectionStyle = mouseSelectionStyle;
EditorView.dragMovesSelection = dragMovesSelection$1;
EditorView.clickAddsSelectionRange = clickAddsSelectionRange;
EditorView.decorations = decorations;
EditorView.outerDecorations = outerDecorations;
EditorView.atomicRanges = atomicRanges;
EditorView.bidiIsolatedRanges = bidiIsolatedRanges;
EditorView.scrollMargins = scrollMargins;
EditorView.darkTheme = darkTheme;
EditorView.cspNonce = /* @__PURE__ */ Facet.define({ combine: (values) => values.length ? values[0] : "" });
EditorView.contentAttributes = contentAttributes;
EditorView.editorAttributes = editorAttributes;
EditorView.lineWrapping = /* @__PURE__ */ EditorView.contentAttributes.of({ "class": "cm-lineWrapping" });
EditorView.announce = /* @__PURE__ */ StateEffect.define();
var MaxBidiLine = 4096;
var BadMeasure = {};
var CachedOrder = class _CachedOrder {
  constructor(from, to, dir, isolates, fresh, order) {
    this.from = from;
    this.to = to;
    this.dir = dir;
    this.isolates = isolates;
    this.fresh = fresh;
    this.order = order;
  }
  static update(cache, changes) {
    if (changes.empty && !cache.some((c) => c.fresh))
      return cache;
    let result = [], lastDir = cache.length ? cache[cache.length - 1].dir : Direction.LTR;
    for (let i = Math.max(0, cache.length - 10); i < cache.length; i++) {
      let entry = cache[i];
      if (entry.dir == lastDir && !changes.touchesRange(entry.from, entry.to))
        result.push(new _CachedOrder(changes.mapPos(entry.from, 1), changes.mapPos(entry.to, -1), entry.dir, entry.isolates, false, entry.order));
    }
    return result;
  }
};
function attrsFromFacet(view, facet, base2) {
  for (let sources = view.state.facet(facet), i = sources.length - 1; i >= 0; i--) {
    let source = sources[i], value = typeof source == "function" ? source(view) : source;
    if (value)
      combineAttrs(value, base2);
  }
  return base2;
}
var currentPlatform = browser.mac ? "mac" : browser.windows ? "win" : browser.linux ? "linux" : "key";
function normalizeKeyName(name2, platform) {
  const parts = name2.split(/-(?!$)/);
  let result = parts[parts.length - 1];
  if (result == "Space")
    result = " ";
  let alt, ctrl, shift2, meta2;
  for (let i = 0; i < parts.length - 1; ++i) {
    const mod = parts[i];
    if (/^(cmd|meta|m)$/i.test(mod))
      meta2 = true;
    else if (/^a(lt)?$/i.test(mod))
      alt = true;
    else if (/^(c|ctrl|control)$/i.test(mod))
      ctrl = true;
    else if (/^s(hift)?$/i.test(mod))
      shift2 = true;
    else if (/^mod$/i.test(mod)) {
      if (platform == "mac")
        meta2 = true;
      else
        ctrl = true;
    } else
      throw new Error("Unrecognized modifier name: " + mod);
  }
  if (alt)
    result = "Alt-" + result;
  if (ctrl)
    result = "Ctrl-" + result;
  if (meta2)
    result = "Meta-" + result;
  if (shift2)
    result = "Shift-" + result;
  return result;
}
function modifiers(name2, event, shift2) {
  if (event.altKey)
    name2 = "Alt-" + name2;
  if (event.ctrlKey)
    name2 = "Ctrl-" + name2;
  if (event.metaKey)
    name2 = "Meta-" + name2;
  if (shift2 !== false && event.shiftKey)
    name2 = "Shift-" + name2;
  return name2;
}
var handleKeyEvents = /* @__PURE__ */ Prec.default(/* @__PURE__ */ EditorView.domEventHandlers({
  keydown(event, view) {
    return runHandlers(getKeymap(view.state), event, view, "editor");
  }
}));
var keymap = /* @__PURE__ */ Facet.define({ enables: handleKeyEvents });
var Keymaps = /* @__PURE__ */ new WeakMap();
function getKeymap(state) {
  let bindings = state.facet(keymap);
  let map = Keymaps.get(bindings);
  if (!map)
    Keymaps.set(bindings, map = buildKeymap(bindings.reduce((a, b) => a.concat(b), [])));
  return map;
}
var storedPrefix = null;
var PrefixTimeout = 4e3;
function buildKeymap(bindings, platform = currentPlatform) {
  let bound = /* @__PURE__ */ Object.create(null);
  let isPrefix = /* @__PURE__ */ Object.create(null);
  let checkPrefix = (name2, is) => {
    let current = isPrefix[name2];
    if (current == null)
      isPrefix[name2] = is;
    else if (current != is)
      throw new Error("Key binding " + name2 + " is used both as a regular binding and as a multi-stroke prefix");
  };
  let add = (scope, key, command2, preventDefault, stopPropagation) => {
    var _a2, _b;
    let scopeObj = bound[scope] || (bound[scope] = /* @__PURE__ */ Object.create(null));
    let parts = key.split(/ (?!$)/).map((k) => normalizeKeyName(k, platform));
    for (let i = 1; i < parts.length; i++) {
      let prefix = parts.slice(0, i).join(" ");
      checkPrefix(prefix, true);
      if (!scopeObj[prefix])
        scopeObj[prefix] = {
          preventDefault: true,
          stopPropagation: false,
          run: [(view) => {
            let ourObj = storedPrefix = { view, prefix, scope };
            setTimeout(() => {
              if (storedPrefix == ourObj)
                storedPrefix = null;
            }, PrefixTimeout);
            return true;
          }]
        };
    }
    let full = parts.join(" ");
    checkPrefix(full, false);
    let binding = scopeObj[full] || (scopeObj[full] = {
      preventDefault: false,
      stopPropagation: false,
      run: ((_b = (_a2 = scopeObj._any) === null || _a2 === void 0 ? void 0 : _a2.run) === null || _b === void 0 ? void 0 : _b.slice()) || []
    });
    if (command2)
      binding.run.push(command2);
    if (preventDefault)
      binding.preventDefault = true;
    if (stopPropagation)
      binding.stopPropagation = true;
  };
  for (let b of bindings) {
    let scopes = b.scope ? b.scope.split(" ") : ["editor"];
    if (b.any)
      for (let scope of scopes) {
        let scopeObj = bound[scope] || (bound[scope] = /* @__PURE__ */ Object.create(null));
        if (!scopeObj._any)
          scopeObj._any = { preventDefault: false, stopPropagation: false, run: [] };
        for (let key in scopeObj)
          scopeObj[key].run.push(b.any);
      }
    let name2 = b[platform] || b.key;
    if (!name2)
      continue;
    for (let scope of scopes) {
      add(scope, name2, b.run, b.preventDefault, b.stopPropagation);
      if (b.shift)
        add(scope, "Shift-" + name2, b.shift, b.preventDefault, b.stopPropagation);
    }
  }
  return bound;
}
function runHandlers(map, event, view, scope) {
  let name2 = keyName(event);
  let charCode = codePointAt(name2, 0), isChar = codePointSize(charCode) == name2.length && name2 != " ";
  let prefix = "", handled = false, prevented = false, stopPropagation = false;
  if (storedPrefix && storedPrefix.view == view && storedPrefix.scope == scope) {
    prefix = storedPrefix.prefix + " ";
    if (modifierCodes.indexOf(event.keyCode) < 0) {
      prevented = true;
      storedPrefix = null;
    }
  }
  let ran = /* @__PURE__ */ new Set();
  let runFor = (binding) => {
    if (binding) {
      for (let cmd2 of binding.run)
        if (!ran.has(cmd2)) {
          ran.add(cmd2);
          if (cmd2(view, event)) {
            if (binding.stopPropagation)
              stopPropagation = true;
            return true;
          }
        }
      if (binding.preventDefault) {
        if (binding.stopPropagation)
          stopPropagation = true;
        prevented = true;
      }
    }
    return false;
  };
  let scopeObj = map[scope], baseName, shiftName;
  if (scopeObj) {
    if (runFor(scopeObj[prefix + modifiers(name2, event, !isChar)])) {
      handled = true;
    } else if (isChar && (event.altKey || event.metaKey || event.ctrlKey) && // Ctrl-Alt may be used for AltGr on Windows
    !(browser.windows && event.ctrlKey && event.altKey) && (baseName = base[event.keyCode]) && baseName != name2) {
      if (runFor(scopeObj[prefix + modifiers(baseName, event, true)])) {
        handled = true;
      } else if (event.shiftKey && (shiftName = shift[event.keyCode]) != name2 && shiftName != baseName && runFor(scopeObj[prefix + modifiers(shiftName, event, false)])) {
        handled = true;
      }
    } else if (isChar && event.shiftKey && runFor(scopeObj[prefix + modifiers(name2, event, true)])) {
      handled = true;
    }
    if (!handled && runFor(scopeObj._any))
      handled = true;
  }
  if (prevented)
    handled = true;
  if (handled && stopPropagation)
    event.stopPropagation();
  return handled;
}
var CanHidePrimary = !browser.ios;
var themeSpec = {
  ".cm-line": {
    "& ::selection": { backgroundColor: "transparent !important" },
    "&::selection": { backgroundColor: "transparent !important" }
  }
};
if (CanHidePrimary) {
  themeSpec[".cm-line"].caretColor = "transparent !important";
  themeSpec[".cm-content"] = { caretColor: "transparent !important" };
}
var UnicodeRegexpSupport = /x/.unicode != null ? "gu" : "g";
var baseTheme = /* @__PURE__ */ EditorView.baseTheme({
  ".cm-tooltip": {
    zIndex: 100,
    boxSizing: "border-box"
  },
  "&light .cm-tooltip": {
    border: "1px solid #bbb",
    backgroundColor: "#f5f5f5"
  },
  "&light .cm-tooltip-section:not(:first-child)": {
    borderTop: "1px solid #bbb"
  },
  "&dark .cm-tooltip": {
    backgroundColor: "#333338",
    color: "white"
  },
  ".cm-tooltip-arrow": {
    height: `${7}px`,
    width: `${7 * 2}px`,
    position: "absolute",
    zIndex: -1,
    overflow: "hidden",
    "&:before, &:after": {
      content: "''",
      position: "absolute",
      width: 0,
      height: 0,
      borderLeft: `${7}px solid transparent`,
      borderRight: `${7}px solid transparent`
    },
    ".cm-tooltip-above &": {
      bottom: `-${7}px`,
      "&:before": {
        borderTop: `${7}px solid #bbb`
      },
      "&:after": {
        borderTop: `${7}px solid #f5f5f5`,
        bottom: "1px"
      }
    },
    ".cm-tooltip-below &": {
      top: `-${7}px`,
      "&:before": {
        borderBottom: `${7}px solid #bbb`
      },
      "&:after": {
        borderBottom: `${7}px solid #f5f5f5`,
        top: "1px"
      }
    }
  },
  "&dark .cm-tooltip .cm-tooltip-arrow": {
    "&:before": {
      borderTopColor: "#333338",
      borderBottomColor: "#333338"
    },
    "&:after": {
      borderTopColor: "transparent",
      borderBottomColor: "transparent"
    }
  }
});
var GutterMarker = class extends RangeValue {
  /**
  @internal
  */
  compare(other) {
    return this == other || this.constructor == other.constructor && this.eq(other);
  }
  /**
  Compare this marker to another marker of the same type.
  */
  eq(other) {
    return false;
  }
  /**
  Called if the marker has a `toDOM` method and its representation
  was removed from a gutter.
  */
  destroy(dom) {
  }
};
GutterMarker.prototype.elementClass = "";
GutterMarker.prototype.toDOM = void 0;
GutterMarker.prototype.mapMode = MapMode.TrackBefore;
GutterMarker.prototype.startSide = GutterMarker.prototype.endSide = -1;
GutterMarker.prototype.point = true;
var gutterLineClass = /* @__PURE__ */ Facet.define();
var defaults = {
  class: "",
  renderEmptyElements: false,
  elementStyle: "",
  markers: () => RangeSet.empty,
  lineMarker: () => null,
  widgetMarker: () => null,
  lineMarkerChange: null,
  initialSpacer: null,
  updateSpacer: null,
  domEventHandlers: {}
};
var activeGutters = /* @__PURE__ */ Facet.define();
function gutter(config) {
  return [gutters(), activeGutters.of(Object.assign(Object.assign({}, defaults), config))];
}
var unfixGutters = /* @__PURE__ */ Facet.define({
  combine: (values) => values.some((x) => x)
});
function gutters(config) {
  let result = [
    gutterView
  ];
  if (config && config.fixed === false)
    result.push(unfixGutters.of(true));
  return result;
}
var gutterView = /* @__PURE__ */ ViewPlugin.fromClass(class {
  constructor(view) {
    this.view = view;
    this.prevViewport = view.viewport;
    this.dom = document.createElement("div");
    this.dom.className = "cm-gutters";
    this.dom.setAttribute("aria-hidden", "true");
    this.dom.style.minHeight = this.view.contentHeight / this.view.scaleY + "px";
    this.gutters = view.state.facet(activeGutters).map((conf) => new SingleGutterView(view, conf));
    for (let gutter2 of this.gutters)
      this.dom.appendChild(gutter2.dom);
    this.fixed = !view.state.facet(unfixGutters);
    if (this.fixed) {
      this.dom.style.position = "sticky";
    }
    this.syncGutters(false);
    view.scrollDOM.insertBefore(this.dom, view.contentDOM);
  }
  update(update) {
    if (this.updateGutters(update)) {
      let vpA = this.prevViewport, vpB = update.view.viewport;
      let vpOverlap = Math.min(vpA.to, vpB.to) - Math.max(vpA.from, vpB.from);
      this.syncGutters(vpOverlap < (vpB.to - vpB.from) * 0.8);
    }
    if (update.geometryChanged) {
      this.dom.style.minHeight = this.view.contentHeight / this.view.scaleY + "px";
    }
    if (this.view.state.facet(unfixGutters) != !this.fixed) {
      this.fixed = !this.fixed;
      this.dom.style.position = this.fixed ? "sticky" : "";
    }
    this.prevViewport = update.view.viewport;
  }
  syncGutters(detach) {
    let after = this.dom.nextSibling;
    if (detach)
      this.dom.remove();
    let lineClasses = RangeSet.iter(this.view.state.facet(gutterLineClass), this.view.viewport.from);
    let classSet = [];
    let contexts = this.gutters.map((gutter2) => new UpdateContext(gutter2, this.view.viewport, -this.view.documentPadding.top));
    for (let line of this.view.viewportLineBlocks) {
      if (classSet.length)
        classSet = [];
      if (Array.isArray(line.type)) {
        let first = true;
        for (let b of line.type) {
          if (b.type == BlockType.Text && first) {
            advanceCursor(lineClasses, classSet, b.from);
            for (let cx of contexts)
              cx.line(this.view, b, classSet);
            first = false;
          } else if (b.widget) {
            for (let cx of contexts)
              cx.widget(this.view, b);
          }
        }
      } else if (line.type == BlockType.Text) {
        advanceCursor(lineClasses, classSet, line.from);
        for (let cx of contexts)
          cx.line(this.view, line, classSet);
      } else if (line.widget) {
        for (let cx of contexts)
          cx.widget(this.view, line);
      }
    }
    for (let cx of contexts)
      cx.finish();
    if (detach)
      this.view.scrollDOM.insertBefore(this.dom, after);
  }
  updateGutters(update) {
    let prev = update.startState.facet(activeGutters), cur = update.state.facet(activeGutters);
    let change = update.docChanged || update.heightChanged || update.viewportChanged || !RangeSet.eq(update.startState.facet(gutterLineClass), update.state.facet(gutterLineClass), update.view.viewport.from, update.view.viewport.to);
    if (prev == cur) {
      for (let gutter2 of this.gutters)
        if (gutter2.update(update))
          change = true;
    } else {
      change = true;
      let gutters2 = [];
      for (let conf of cur) {
        let known = prev.indexOf(conf);
        if (known < 0) {
          gutters2.push(new SingleGutterView(this.view, conf));
        } else {
          this.gutters[known].update(update);
          gutters2.push(this.gutters[known]);
        }
      }
      for (let g of this.gutters) {
        g.dom.remove();
        if (gutters2.indexOf(g) < 0)
          g.destroy();
      }
      for (let g of gutters2)
        this.dom.appendChild(g.dom);
      this.gutters = gutters2;
    }
    return change;
  }
  destroy() {
    for (let view of this.gutters)
      view.destroy();
    this.dom.remove();
  }
}, {
  provide: (plugin) => EditorView.scrollMargins.of((view) => {
    let value = view.plugin(plugin);
    if (!value || value.gutters.length == 0 || !value.fixed)
      return null;
    return view.textDirection == Direction.LTR ? { left: value.dom.offsetWidth * view.scaleX } : { right: value.dom.offsetWidth * view.scaleX };
  })
});
function asArray2(val) {
  return Array.isArray(val) ? val : [val];
}
function advanceCursor(cursor, collect, pos) {
  while (cursor.value && cursor.from <= pos) {
    if (cursor.from == pos)
      collect.push(cursor.value);
    cursor.next();
  }
}
var UpdateContext = class {
  constructor(gutter2, viewport, height) {
    this.gutter = gutter2;
    this.height = height;
    this.i = 0;
    this.cursor = RangeSet.iter(gutter2.markers, viewport.from);
  }
  addElement(view, block, markers) {
    let { gutter: gutter2 } = this, above = (block.top - this.height) / view.scaleY, height = block.height / view.scaleY;
    if (this.i == gutter2.elements.length) {
      let newElt = new GutterElement(view, height, above, markers);
      gutter2.elements.push(newElt);
      gutter2.dom.appendChild(newElt.dom);
    } else {
      gutter2.elements[this.i].update(view, height, above, markers);
    }
    this.height = block.bottom;
    this.i++;
  }
  line(view, line, extraMarkers) {
    let localMarkers = [];
    advanceCursor(this.cursor, localMarkers, line.from);
    if (extraMarkers.length)
      localMarkers = localMarkers.concat(extraMarkers);
    let forLine = this.gutter.config.lineMarker(view, line, localMarkers);
    if (forLine)
      localMarkers.unshift(forLine);
    let gutter2 = this.gutter;
    if (localMarkers.length == 0 && !gutter2.config.renderEmptyElements)
      return;
    this.addElement(view, line, localMarkers);
  }
  widget(view, block) {
    let marker = this.gutter.config.widgetMarker(view, block.widget, block);
    if (marker)
      this.addElement(view, block, [marker]);
  }
  finish() {
    let gutter2 = this.gutter;
    while (gutter2.elements.length > this.i) {
      let last = gutter2.elements.pop();
      gutter2.dom.removeChild(last.dom);
      last.destroy();
    }
  }
};
var SingleGutterView = class {
  constructor(view, config) {
    this.view = view;
    this.config = config;
    this.elements = [];
    this.spacer = null;
    this.dom = document.createElement("div");
    this.dom.className = "cm-gutter" + (this.config.class ? " " + this.config.class : "");
    for (let prop in config.domEventHandlers) {
      this.dom.addEventListener(prop, (event) => {
        let target = event.target, y;
        if (target != this.dom && this.dom.contains(target)) {
          while (target.parentNode != this.dom)
            target = target.parentNode;
          let rect = target.getBoundingClientRect();
          y = (rect.top + rect.bottom) / 2;
        } else {
          y = event.clientY;
        }
        let line = view.lineBlockAtHeight(y - view.documentTop);
        if (config.domEventHandlers[prop](view, line, event))
          event.preventDefault();
      });
    }
    this.markers = asArray2(config.markers(view));
    if (config.initialSpacer) {
      this.spacer = new GutterElement(view, 0, 0, [config.initialSpacer(view)]);
      this.dom.appendChild(this.spacer.dom);
      this.spacer.dom.style.cssText += "visibility: hidden; pointer-events: none";
    }
  }
  update(update) {
    let prevMarkers = this.markers;
    this.markers = asArray2(this.config.markers(update.view));
    if (this.spacer && this.config.updateSpacer) {
      let updated = this.config.updateSpacer(this.spacer.markers[0], update);
      if (updated != this.spacer.markers[0])
        this.spacer.update(update.view, 0, 0, [updated]);
    }
    let vp = update.view.viewport;
    return !RangeSet.eq(this.markers, prevMarkers, vp.from, vp.to) || (this.config.lineMarkerChange ? this.config.lineMarkerChange(update) : false);
  }
  destroy() {
    for (let elt of this.elements)
      elt.destroy();
  }
};
var GutterElement = class {
  constructor(view, height, above, markers) {
    this.height = -1;
    this.above = 0;
    this.markers = [];
    this.dom = document.createElement("div");
    this.dom.className = "cm-gutterElement";
    this.update(view, height, above, markers);
  }
  update(view, height, above, markers) {
    if (this.height != height) {
      this.height = height;
      this.dom.style.height = height + "px";
    }
    if (this.above != above)
      this.dom.style.marginTop = (this.above = above) ? above + "px" : "";
    if (!sameMarkers(this.markers, markers))
      this.setMarkers(view, markers);
  }
  setMarkers(view, markers) {
    let cls = "cm-gutterElement", domPos = this.dom.firstChild;
    for (let iNew = 0, iOld = 0; ; ) {
      let skipTo = iOld, marker = iNew < markers.length ? markers[iNew++] : null, matched = false;
      if (marker) {
        let c = marker.elementClass;
        if (c)
          cls += " " + c;
        for (let i = iOld; i < this.markers.length; i++)
          if (this.markers[i].compare(marker)) {
            skipTo = i;
            matched = true;
            break;
          }
      } else {
        skipTo = this.markers.length;
      }
      while (iOld < skipTo) {
        let next = this.markers[iOld++];
        if (next.toDOM) {
          next.destroy(domPos);
          let after = domPos.nextSibling;
          domPos.remove();
          domPos = after;
        }
      }
      if (!marker)
        break;
      if (marker.toDOM) {
        if (matched)
          domPos = domPos.nextSibling;
        else
          this.dom.insertBefore(marker.toDOM(view), domPos);
      }
      if (matched)
        iOld++;
    }
    this.dom.className = cls;
    this.markers = markers;
  }
  destroy() {
    this.setMarkers(null, []);
  }
};
function sameMarkers(a, b) {
  if (a.length != b.length)
    return false;
  for (let i = 0; i < a.length; i++)
    if (!a[i].compare(b[i]))
      return false;
  return true;
}

// node_modules/@lezer/common/dist/index.js
var DefaultBufferLength = 1024;
var nextPropID = 0;
var Range2 = class {
  constructor(from, to) {
    this.from = from;
    this.to = to;
  }
};
var NodeProp = class {
  /**
  Create a new node prop type.
  */
  constructor(config = {}) {
    this.id = nextPropID++;
    this.perNode = !!config.perNode;
    this.deserialize = config.deserialize || (() => {
      throw new Error("This node type doesn't define a deserialize function");
    });
    this.combine = config.combine || null;
  }
  /**
  This is meant to be used with
  [`NodeSet.extend`](#common.NodeSet.extend) or
  [`LRParser.configure`](#lr.ParserConfig.props) to compute
  prop values for each node type in the set. Takes a [match
  object](#common.NodeType^match) or function that returns undefined
  if the node type doesn't get this prop, and the prop's value if
  it does.
  */
  add(match) {
    if (this.perNode)
      throw new RangeError("Can't add per-node props to node types");
    if (typeof match != "function")
      match = NodeType.match(match);
    return (type) => {
      let result = match(type);
      return result === void 0 ? null : [this, result];
    };
  }
};
NodeProp.closedBy = new NodeProp({ deserialize: (str) => str.split(" ") });
NodeProp.openedBy = new NodeProp({ deserialize: (str) => str.split(" ") });
NodeProp.group = new NodeProp({ deserialize: (str) => str.split(" ") });
NodeProp.isolate = new NodeProp({ deserialize: (value) => {
  if (value && value != "rtl" && value != "ltr" && value != "auto")
    throw new RangeError("Invalid value for isolate: " + value);
  return value || "auto";
} });
NodeProp.contextHash = new NodeProp({ perNode: true });
NodeProp.lookAhead = new NodeProp({ perNode: true });
NodeProp.mounted = new NodeProp({ perNode: true });
var MountedTree = class {
  constructor(tree, overlay, parser, bracketed = false) {
    this.tree = tree;
    this.overlay = overlay;
    this.parser = parser;
    this.bracketed = bracketed;
  }
  /**
  @internal
  */
  static get(tree) {
    return tree && tree.props && tree.props[NodeProp.mounted.id];
  }
};
var noProps = /* @__PURE__ */ Object.create(null);
var NodeType = class _NodeType {
  /**
  @internal
  */
  constructor(name2, props, id, flags = 0) {
    this.name = name2;
    this.props = props;
    this.id = id;
    this.flags = flags;
  }
  /**
  Define a node type.
  */
  static define(spec) {
    let props = spec.props && spec.props.length ? /* @__PURE__ */ Object.create(null) : noProps;
    let flags = (spec.top ? 1 : 0) | (spec.skipped ? 2 : 0) | (spec.error ? 4 : 0) | (spec.name == null ? 8 : 0);
    let type = new _NodeType(spec.name || "", props, spec.id, flags);
    if (spec.props)
      for (let src of spec.props) {
        if (!Array.isArray(src))
          src = src(type);
        if (src) {
          if (src[0].perNode)
            throw new RangeError("Can't store a per-node prop on a node type");
          props[src[0].id] = src[1];
        }
      }
    return type;
  }
  /**
  Retrieves a node prop for this type. Will return `undefined` if
  the prop isn't present on this node.
  */
  prop(prop) {
    return this.props[prop.id];
  }
  /**
  True when this is the top node of a grammar.
  */
  get isTop() {
    return (this.flags & 1) > 0;
  }
  /**
  True when this node is produced by a skip rule.
  */
  get isSkipped() {
    return (this.flags & 2) > 0;
  }
  /**
  Indicates whether this is an error node.
  */
  get isError() {
    return (this.flags & 4) > 0;
  }
  /**
  When true, this node type doesn't correspond to a user-declared
  named node, for example because it is used to cache repetition.
  */
  get isAnonymous() {
    return (this.flags & 8) > 0;
  }
  /**
  Returns true when this node's name or one of its
  [groups](#common.NodeProp^group) matches the given string.
  */
  is(name2) {
    if (typeof name2 == "string") {
      if (this.name == name2)
        return true;
      let group = this.prop(NodeProp.group);
      return group ? group.indexOf(name2) > -1 : false;
    }
    return this.id == name2;
  }
  /**
  Create a function from node types to arbitrary values by
  specifying an object whose property names are node or
  [group](#common.NodeProp^group) names. Often useful with
  [`NodeProp.add`](#common.NodeProp.add). You can put multiple
  names, separated by spaces, in a single property name to map
  multiple node names to a single value.
  */
  static match(map) {
    let direct = /* @__PURE__ */ Object.create(null);
    for (let prop in map)
      for (let name2 of prop.split(" "))
        direct[name2] = map[prop];
    return (node) => {
      for (let groups = node.prop(NodeProp.group), i = -1; i < (groups ? groups.length : 0); i++) {
        let found = direct[i < 0 ? node.name : groups[i]];
        if (found)
          return found;
      }
    };
  }
};
NodeType.none = new NodeType(
  "",
  /* @__PURE__ */ Object.create(null),
  0,
  8
  /* NodeFlag.Anonymous */
);
var CachedNode = /* @__PURE__ */ new WeakMap();
var CachedInnerNode = /* @__PURE__ */ new WeakMap();
var IterMode;
(function(IterMode2) {
  IterMode2[IterMode2["ExcludeBuffers"] = 1] = "ExcludeBuffers";
  IterMode2[IterMode2["IncludeAnonymous"] = 2] = "IncludeAnonymous";
  IterMode2[IterMode2["IgnoreMounts"] = 4] = "IgnoreMounts";
  IterMode2[IterMode2["IgnoreOverlays"] = 8] = "IgnoreOverlays";
  IterMode2[IterMode2["EnterBracketed"] = 16] = "EnterBracketed";
})(IterMode || (IterMode = {}));
var Tree = class _Tree {
  /**
  Construct a new tree. See also [`Tree.build`](#common.Tree^build).
  */
  constructor(type, children, positions, length, props) {
    this.type = type;
    this.children = children;
    this.positions = positions;
    this.length = length;
    this.props = null;
    if (props && props.length) {
      this.props = /* @__PURE__ */ Object.create(null);
      for (let [prop, value] of props)
        this.props[typeof prop == "number" ? prop : prop.id] = value;
    }
  }
  /**
  @internal
  */
  toString() {
    let mounted = MountedTree.get(this);
    if (mounted && !mounted.overlay)
      return mounted.tree.toString();
    let children = "";
    for (let ch of this.children) {
      let str = ch.toString();
      if (str) {
        if (children)
          children += ",";
        children += str;
      }
    }
    return !this.type.name ? children : (/\W/.test(this.type.name) && !this.type.isError ? JSON.stringify(this.type.name) : this.type.name) + (children.length ? "(" + children + ")" : "");
  }
  /**
  Get a [tree cursor](#common.TreeCursor) positioned at the top of
  the tree. Mode can be used to [control](#common.IterMode) which
  nodes the cursor visits.
  */
  cursor(mode = 0) {
    return new TreeCursor(this.topNode, mode);
  }
  /**
  Get a [tree cursor](#common.TreeCursor) pointing into this tree
  at the given position and side (see
  [`moveTo`](#common.TreeCursor.moveTo).
  */
  cursorAt(pos, side = 0, mode = 0) {
    let scope = CachedNode.get(this) || this.topNode;
    let cursor = new TreeCursor(scope);
    cursor.moveTo(pos, side);
    CachedNode.set(this, cursor._tree);
    return cursor;
  }
  /**
  Get a [syntax node](#common.SyntaxNode) object for the top of the
  tree.
  */
  get topNode() {
    return new TreeNode(this, 0, 0, null);
  }
  /**
  Get the [syntax node](#common.SyntaxNode) at the given position.
  If `side` is -1, this will move into nodes that end at the
  position. If 1, it'll move into nodes that start at the
  position. With 0, it'll only enter nodes that cover the position
  from both sides.
  
  Note that this will not enter
  [overlays](#common.MountedTree.overlay), and you often want
  [`resolveInner`](#common.Tree.resolveInner) instead.
  */
  resolve(pos, side = 0) {
    let node = resolveNode(CachedNode.get(this) || this.topNode, pos, side, false);
    CachedNode.set(this, node);
    return node;
  }
  /**
  Like [`resolve`](#common.Tree.resolve), but will enter
  [overlaid](#common.MountedTree.overlay) nodes, producing a syntax node
  pointing into the innermost overlaid tree at the given position
  (with parent links going through all parent structure, including
  the host trees).
  */
  resolveInner(pos, side = 0) {
    let node = resolveNode(CachedInnerNode.get(this) || this.topNode, pos, side, true);
    CachedInnerNode.set(this, node);
    return node;
  }
  /**
  In some situations, it can be useful to iterate through all
  nodes around a position, including those in overlays that don't
  directly cover the position. This method gives you an iterator
  that will produce all nodes, from small to big, around the given
  position.
  */
  resolveStack(pos, side = 0) {
    return stackIterator(this, pos, side);
  }
  /**
  Iterate over the tree and its children, calling `enter` for any
  node that touches the `from`/`to` region (if given) before
  running over such a node's children, and `leave` (if given) when
  leaving the node. When `enter` returns `false`, that node will
  not have its children iterated over (or `leave` called).
  */
  iterate(spec) {
    let { enter, leave, from = 0, to = this.length } = spec;
    let mode = spec.mode || 0, anon = (mode & IterMode.IncludeAnonymous) > 0;
    for (let c = this.cursor(mode | IterMode.IncludeAnonymous); ; ) {
      let entered = false;
      if (c.from <= to && c.to >= from && (!anon && c.type.isAnonymous || enter(c) !== false)) {
        if (c.firstChild())
          continue;
        entered = true;
      }
      for (; ; ) {
        if (entered && leave && (anon || !c.type.isAnonymous))
          leave(c);
        if (c.nextSibling())
          break;
        if (!c.parent())
          return;
        entered = true;
      }
    }
  }
  /**
  Get the value of the given [node prop](#common.NodeProp) for this
  node. Works with both per-node and per-type props.
  */
  prop(prop) {
    return !prop.perNode ? this.type.prop(prop) : this.props ? this.props[prop.id] : void 0;
  }
  /**
  Returns the node's [per-node props](#common.NodeProp.perNode) in a
  format that can be passed to the [`Tree`](#common.Tree)
  constructor.
  */
  get propValues() {
    let result = [];
    if (this.props)
      for (let id in this.props)
        result.push([+id, this.props[id]]);
    return result;
  }
  /**
  Balance the direct children of this tree, producing a copy of
  which may have children grouped into subtrees with type
  [`NodeType.none`](#common.NodeType^none).
  */
  balance(config = {}) {
    return this.children.length <= 8 ? this : balanceRange(NodeType.none, this.children, this.positions, 0, this.children.length, 0, this.length, (children, positions, length) => new _Tree(this.type, children, positions, length, this.propValues), config.makeTree || ((children, positions, length) => new _Tree(NodeType.none, children, positions, length)));
  }
  /**
  Build a tree from a postfix-ordered buffer of node information,
  or a cursor over such a buffer.
  */
  static build(data) {
    return buildTree(data);
  }
};
Tree.empty = new Tree(NodeType.none, [], [], 0);
var FlatBufferCursor = class _FlatBufferCursor {
  constructor(buffer, index) {
    this.buffer = buffer;
    this.index = index;
  }
  get id() {
    return this.buffer[this.index - 4];
  }
  get start() {
    return this.buffer[this.index - 3];
  }
  get end() {
    return this.buffer[this.index - 2];
  }
  get size() {
    return this.buffer[this.index - 1];
  }
  get pos() {
    return this.index;
  }
  next() {
    this.index -= 4;
  }
  fork() {
    return new _FlatBufferCursor(this.buffer, this.index);
  }
};
var TreeBuffer = class _TreeBuffer {
  /**
  Create a tree buffer.
  */
  constructor(buffer, length, set) {
    this.buffer = buffer;
    this.length = length;
    this.set = set;
  }
  /**
  @internal
  */
  get type() {
    return NodeType.none;
  }
  /**
  @internal
  */
  toString() {
    let result = [];
    for (let index = 0; index < this.buffer.length; ) {
      result.push(this.childString(index));
      index = this.buffer[index + 3];
    }
    return result.join(",");
  }
  /**
  @internal
  */
  childString(index) {
    let id = this.buffer[index], endIndex = this.buffer[index + 3];
    let type = this.set.types[id], result = type.name;
    if (/\W/.test(result) && !type.isError)
      result = JSON.stringify(result);
    index += 4;
    if (endIndex == index)
      return result;
    let children = [];
    while (index < endIndex) {
      children.push(this.childString(index));
      index = this.buffer[index + 3];
    }
    return result + "(" + children.join(",") + ")";
  }
  /**
  @internal
  */
  findChild(startIndex, endIndex, dir, pos, side) {
    let { buffer } = this, pick = -1;
    for (let i = startIndex; i != endIndex; i = buffer[i + 3]) {
      if (checkSide(side, pos, buffer[i + 1], buffer[i + 2])) {
        pick = i;
        if (dir > 0)
          break;
      }
    }
    return pick;
  }
  /**
  @internal
  */
  slice(startI, endI, from) {
    let b = this.buffer;
    let copy = new Uint16Array(endI - startI), len = 0;
    for (let i = startI, j = 0; i < endI; ) {
      copy[j++] = b[i++];
      copy[j++] = b[i++] - from;
      let to = copy[j++] = b[i++] - from;
      copy[j++] = b[i++] - startI;
      len = Math.max(len, to);
    }
    return new _TreeBuffer(copy, len, this.set);
  }
};
function checkSide(side, pos, from, to) {
  switch (side) {
    case -2:
      return from < pos;
    case -1:
      return to >= pos && from < pos;
    case 0:
      return from < pos && to > pos;
    case 1:
      return from <= pos && to > pos;
    case 2:
      return to > pos;
    case 4:
      return true;
  }
}
function resolveNode(node, pos, side, overlays) {
  var _a2;
  while (node.from == node.to || (side < 1 ? node.from >= pos : node.from > pos) || (side > -1 ? node.to <= pos : node.to < pos)) {
    let parent = !overlays && node instanceof TreeNode && node.index < 0 ? null : node.parent;
    if (!parent)
      return node;
    node = parent;
  }
  let mode = overlays ? 0 : IterMode.IgnoreOverlays;
  if (overlays)
    for (let scan = node, parent = scan.parent; parent; scan = parent, parent = scan.parent) {
      if (scan instanceof TreeNode && scan.index < 0 && ((_a2 = parent.enter(pos, side, mode)) === null || _a2 === void 0 ? void 0 : _a2.from) != scan.from)
        node = parent;
    }
  for (; ; ) {
    let inner = node.enter(pos, side, mode);
    if (!inner)
      return node;
    node = inner;
  }
}
var BaseNode = class {
  cursor(mode = 0) {
    return new TreeCursor(this, mode);
  }
  getChild(type, before = null, after = null) {
    let r = getChildren(this, type, before, after);
    return r.length ? r[0] : null;
  }
  getChildren(type, before = null, after = null) {
    return getChildren(this, type, before, after);
  }
  resolve(pos, side = 0) {
    return resolveNode(this, pos, side, false);
  }
  resolveInner(pos, side = 0) {
    return resolveNode(this, pos, side, true);
  }
  matchContext(context) {
    return matchNodeContext(this.parent, context);
  }
  enterUnfinishedNodesBefore(pos) {
    let scan = this.childBefore(pos), node = this;
    while (scan) {
      let last = scan.lastChild;
      if (!last || last.to != scan.to)
        break;
      if (last.type.isError && last.from == last.to) {
        node = scan;
        scan = last.prevSibling;
      } else {
        scan = last;
      }
    }
    return node;
  }
  get node() {
    return this;
  }
  get next() {
    return this.parent;
  }
};
var TreeNode = class _TreeNode extends BaseNode {
  constructor(_tree, from, index, _parent) {
    super();
    this._tree = _tree;
    this.from = from;
    this.index = index;
    this._parent = _parent;
  }
  get type() {
    return this._tree.type;
  }
  get name() {
    return this._tree.type.name;
  }
  get to() {
    return this.from + this._tree.length;
  }
  nextChild(i, dir, pos, side, mode = 0) {
    for (let parent = this; ; ) {
      for (let { children, positions } = parent._tree, e = dir > 0 ? children.length : -1; i != e; i += dir) {
        let next = children[i], start = positions[i] + parent.from, mounted;
        if (!(mode & IterMode.EnterBracketed && next instanceof Tree && (mounted = MountedTree.get(next)) && !mounted.overlay && mounted.bracketed && pos >= start && pos <= start + next.length) && !checkSide(side, pos, start, start + next.length))
          continue;
        if (next instanceof TreeBuffer) {
          if (mode & IterMode.ExcludeBuffers)
            continue;
          let index = next.findChild(0, next.buffer.length, dir, pos - start, side);
          if (index > -1)
            return new BufferNode(new BufferContext(parent, next, i, start), null, index);
        } else if (mode & IterMode.IncludeAnonymous || (!next.type.isAnonymous || hasChild(next))) {
          let mounted2;
          if (!(mode & IterMode.IgnoreMounts) && (mounted2 = MountedTree.get(next)) && !mounted2.overlay)
            return new _TreeNode(mounted2.tree, start, i, parent);
          let inner = new _TreeNode(next, start, i, parent);
          return mode & IterMode.IncludeAnonymous || !inner.type.isAnonymous ? inner : inner.nextChild(dir < 0 ? next.children.length - 1 : 0, dir, pos, side, mode);
        }
      }
      if (mode & IterMode.IncludeAnonymous || !parent.type.isAnonymous)
        return null;
      if (parent.index >= 0)
        i = parent.index + dir;
      else
        i = dir < 0 ? -1 : parent._parent._tree.children.length;
      parent = parent._parent;
      if (!parent)
        return null;
    }
  }
  get firstChild() {
    return this.nextChild(
      0,
      1,
      0,
      4
      /* Side.DontCare */
    );
  }
  get lastChild() {
    return this.nextChild(
      this._tree.children.length - 1,
      -1,
      0,
      4
      /* Side.DontCare */
    );
  }
  childAfter(pos) {
    return this.nextChild(
      0,
      1,
      pos,
      2
      /* Side.After */
    );
  }
  childBefore(pos) {
    return this.nextChild(
      this._tree.children.length - 1,
      -1,
      pos,
      -2
      /* Side.Before */
    );
  }
  prop(prop) {
    return this._tree.prop(prop);
  }
  enter(pos, side, mode = 0) {
    let mounted;
    if (!(mode & IterMode.IgnoreOverlays) && (mounted = MountedTree.get(this._tree)) && mounted.overlay) {
      let rPos = pos - this.from, enterBracketed = mode & IterMode.EnterBracketed && mounted.bracketed;
      for (let { from, to } of mounted.overlay) {
        if ((side > 0 || enterBracketed ? from <= rPos : from < rPos) && (side < 0 || enterBracketed ? to >= rPos : to > rPos))
          return new _TreeNode(mounted.tree, mounted.overlay[0].from + this.from, -1, this);
      }
    }
    return this.nextChild(0, 1, pos, side, mode);
  }
  nextSignificantParent() {
    let val = this;
    while (val.type.isAnonymous && val._parent)
      val = val._parent;
    return val;
  }
  get parent() {
    return this._parent ? this._parent.nextSignificantParent() : null;
  }
  get nextSibling() {
    return this._parent && this.index >= 0 ? this._parent.nextChild(
      this.index + 1,
      1,
      0,
      4
      /* Side.DontCare */
    ) : null;
  }
  get prevSibling() {
    return this._parent && this.index >= 0 ? this._parent.nextChild(
      this.index - 1,
      -1,
      0,
      4
      /* Side.DontCare */
    ) : null;
  }
  get tree() {
    return this._tree;
  }
  toTree() {
    return this._tree;
  }
  /**
  @internal
  */
  toString() {
    return this._tree.toString();
  }
};
function getChildren(node, type, before, after) {
  let cur = node.cursor(), result = [];
  if (!cur.firstChild())
    return result;
  if (before != null)
    for (let found = false; !found; ) {
      found = cur.type.is(before);
      if (!cur.nextSibling())
        return result;
    }
  for (; ; ) {
    if (after != null && cur.type.is(after))
      return result;
    if (cur.type.is(type))
      result.push(cur.node);
    if (!cur.nextSibling())
      return after == null ? result : [];
  }
}
function matchNodeContext(node, context, i = context.length - 1) {
  for (let p = node; i >= 0; p = p.parent) {
    if (!p)
      return false;
    if (!p.type.isAnonymous) {
      if (context[i] && context[i] != p.name)
        return false;
      i--;
    }
  }
  return true;
}
var BufferContext = class {
  constructor(parent, buffer, index, start) {
    this.parent = parent;
    this.buffer = buffer;
    this.index = index;
    this.start = start;
  }
};
var BufferNode = class _BufferNode extends BaseNode {
  get name() {
    return this.type.name;
  }
  get from() {
    return this.context.start + this.context.buffer.buffer[this.index + 1];
  }
  get to() {
    return this.context.start + this.context.buffer.buffer[this.index + 2];
  }
  constructor(context, _parent, index) {
    super();
    this.context = context;
    this._parent = _parent;
    this.index = index;
    this.type = context.buffer.set.types[context.buffer.buffer[index]];
  }
  child(dir, pos, side) {
    let { buffer } = this.context;
    let index = buffer.findChild(this.index + 4, buffer.buffer[this.index + 3], dir, pos - this.context.start, side);
    return index < 0 ? null : new _BufferNode(this.context, this, index);
  }
  get firstChild() {
    return this.child(
      1,
      0,
      4
      /* Side.DontCare */
    );
  }
  get lastChild() {
    return this.child(
      -1,
      0,
      4
      /* Side.DontCare */
    );
  }
  childAfter(pos) {
    return this.child(
      1,
      pos,
      2
      /* Side.After */
    );
  }
  childBefore(pos) {
    return this.child(
      -1,
      pos,
      -2
      /* Side.Before */
    );
  }
  prop(prop) {
    return this.type.prop(prop);
  }
  enter(pos, side, mode = 0) {
    if (mode & IterMode.ExcludeBuffers)
      return null;
    let { buffer } = this.context;
    let index = buffer.findChild(this.index + 4, buffer.buffer[this.index + 3], side > 0 ? 1 : -1, pos - this.context.start, side);
    return index < 0 ? null : new _BufferNode(this.context, this, index);
  }
  get parent() {
    return this._parent || this.context.parent.nextSignificantParent();
  }
  externalSibling(dir) {
    return this._parent ? null : this.context.parent.nextChild(
      this.context.index + dir,
      dir,
      0,
      4
      /* Side.DontCare */
    );
  }
  get nextSibling() {
    let { buffer } = this.context;
    let after = buffer.buffer[this.index + 3];
    if (after < (this._parent ? buffer.buffer[this._parent.index + 3] : buffer.buffer.length))
      return new _BufferNode(this.context, this._parent, after);
    return this.externalSibling(1);
  }
  get prevSibling() {
    let { buffer } = this.context;
    let parentStart = this._parent ? this._parent.index + 4 : 0;
    if (this.index == parentStart)
      return this.externalSibling(-1);
    return new _BufferNode(this.context, this._parent, buffer.findChild(
      parentStart,
      this.index,
      -1,
      0,
      4
      /* Side.DontCare */
    ));
  }
  get tree() {
    return null;
  }
  toTree() {
    let children = [], positions = [];
    let { buffer } = this.context;
    let startI = this.index + 4, endI = buffer.buffer[this.index + 3];
    if (endI > startI) {
      let from = buffer.buffer[this.index + 1];
      children.push(buffer.slice(startI, endI, from));
      positions.push(0);
    }
    return new Tree(this.type, children, positions, this.to - this.from);
  }
  /**
  @internal
  */
  toString() {
    return this.context.buffer.childString(this.index);
  }
};
function iterStack(heads) {
  if (!heads.length)
    return null;
  let pick = 0, picked = heads[0];
  for (let i = 1; i < heads.length; i++) {
    let node = heads[i];
    if (node.from > picked.from || node.to < picked.to) {
      picked = node;
      pick = i;
    }
  }
  let next = picked instanceof TreeNode && picked.index < 0 ? null : picked.parent;
  let newHeads = heads.slice();
  if (next)
    newHeads[pick] = next;
  else
    newHeads.splice(pick, 1);
  return new StackIterator(newHeads, picked);
}
var StackIterator = class {
  constructor(heads, node) {
    this.heads = heads;
    this.node = node;
  }
  get next() {
    return iterStack(this.heads);
  }
};
function stackIterator(tree, pos, side) {
  let inner = tree.resolveInner(pos, side), layers = null;
  for (let scan = inner instanceof TreeNode ? inner : inner.context.parent; scan; scan = scan.parent) {
    if (scan.index < 0) {
      let parent = scan.parent;
      (layers || (layers = [inner])).push(parent.resolve(pos, side));
      scan = parent;
    } else {
      let mount = MountedTree.get(scan.tree);
      if (mount && mount.overlay && mount.overlay[0].from <= pos && mount.overlay[mount.overlay.length - 1].to >= pos) {
        let root2 = new TreeNode(mount.tree, mount.overlay[0].from + scan.from, -1, scan);
        (layers || (layers = [inner])).push(resolveNode(root2, pos, side, false));
      }
    }
  }
  return layers ? iterStack(layers) : inner;
}
var TreeCursor = class {
  /**
  Shorthand for `.type.name`.
  */
  get name() {
    return this.type.name;
  }
  /**
  @internal
  */
  constructor(node, mode = 0) {
    this.buffer = null;
    this.stack = [];
    this.index = 0;
    this.bufferNode = null;
    this.mode = mode & ~IterMode.EnterBracketed;
    if (node instanceof TreeNode) {
      this.yieldNode(node);
    } else {
      this._tree = node.context.parent;
      this.buffer = node.context;
      for (let n = node._parent; n; n = n._parent)
        this.stack.unshift(n.index);
      this.bufferNode = node;
      this.yieldBuf(node.index);
    }
  }
  yieldNode(node) {
    if (!node)
      return false;
    this._tree = node;
    this.type = node.type;
    this.from = node.from;
    this.to = node.to;
    return true;
  }
  yieldBuf(index, type) {
    this.index = index;
    let { start, buffer } = this.buffer;
    this.type = type || buffer.set.types[buffer.buffer[index]];
    this.from = start + buffer.buffer[index + 1];
    this.to = start + buffer.buffer[index + 2];
    return true;
  }
  /**
  @internal
  */
  yield(node) {
    if (!node)
      return false;
    if (node instanceof TreeNode) {
      this.buffer = null;
      return this.yieldNode(node);
    }
    this.buffer = node.context;
    return this.yieldBuf(node.index, node.type);
  }
  /**
  @internal
  */
  toString() {
    return this.buffer ? this.buffer.buffer.childString(this.index) : this._tree.toString();
  }
  /**
  @internal
  */
  enterChild(dir, pos, side) {
    if (!this.buffer)
      return this.yield(this._tree.nextChild(dir < 0 ? this._tree._tree.children.length - 1 : 0, dir, pos, side, this.mode));
    let { buffer } = this.buffer;
    let index = buffer.findChild(this.index + 4, buffer.buffer[this.index + 3], dir, pos - this.buffer.start, side);
    if (index < 0)
      return false;
    this.stack.push(this.index);
    return this.yieldBuf(index);
  }
  /**
  Move the cursor to this node's first child. When this returns
  false, the node has no child, and the cursor has not been moved.
  */
  firstChild() {
    return this.enterChild(
      1,
      0,
      4
      /* Side.DontCare */
    );
  }
  /**
  Move the cursor to this node's last child.
  */
  lastChild() {
    return this.enterChild(
      -1,
      0,
      4
      /* Side.DontCare */
    );
  }
  /**
  Move the cursor to the first child that ends after `pos`.
  */
  childAfter(pos) {
    return this.enterChild(
      1,
      pos,
      2
      /* Side.After */
    );
  }
  /**
  Move to the last child that starts before `pos`.
  */
  childBefore(pos) {
    return this.enterChild(
      -1,
      pos,
      -2
      /* Side.Before */
    );
  }
  /**
  Move the cursor to the child around `pos`. If side is -1 the
  child may end at that position, when 1 it may start there. This
  will also enter [overlaid](#common.MountedTree.overlay)
  [mounted](#common.NodeProp^mounted) trees unless `overlays` is
  set to false.
  */
  enter(pos, side, mode = this.mode) {
    if (!this.buffer)
      return this.yield(this._tree.enter(pos, side, mode));
    return mode & IterMode.ExcludeBuffers ? false : this.enterChild(1, pos, side);
  }
  /**
  Move to the node's parent node, if this isn't the top node.
  */
  parent() {
    if (!this.buffer)
      return this.yieldNode(this.mode & IterMode.IncludeAnonymous ? this._tree._parent : this._tree.parent);
    if (this.stack.length)
      return this.yieldBuf(this.stack.pop());
    let parent = this.mode & IterMode.IncludeAnonymous ? this.buffer.parent : this.buffer.parent.nextSignificantParent();
    this.buffer = null;
    return this.yieldNode(parent);
  }
  /**
  @internal
  */
  sibling(dir) {
    if (!this.buffer)
      return !this._tree._parent ? false : this.yield(this._tree.index < 0 ? null : this._tree._parent.nextChild(this._tree.index + dir, dir, 0, 4, this.mode));
    let { buffer } = this.buffer, d = this.stack.length - 1;
    if (dir < 0) {
      let parentStart = d < 0 ? 0 : this.stack[d] + 4;
      if (this.index != parentStart)
        return this.yieldBuf(buffer.findChild(
          parentStart,
          this.index,
          -1,
          0,
          4
          /* Side.DontCare */
        ));
    } else {
      let after = buffer.buffer[this.index + 3];
      if (after < (d < 0 ? buffer.buffer.length : buffer.buffer[this.stack[d] + 3]))
        return this.yieldBuf(after);
    }
    return d < 0 ? this.yield(this.buffer.parent.nextChild(this.buffer.index + dir, dir, 0, 4, this.mode)) : false;
  }
  /**
  Move to this node's next sibling, if any.
  */
  nextSibling() {
    return this.sibling(1);
  }
  /**
  Move to this node's previous sibling, if any.
  */
  prevSibling() {
    return this.sibling(-1);
  }
  atLastNode(dir) {
    let index, parent, { buffer } = this;
    if (buffer) {
      if (dir > 0) {
        if (this.index < buffer.buffer.buffer.length)
          return false;
      } else {
        for (let i = 0; i < this.index; i++)
          if (buffer.buffer.buffer[i + 3] < this.index)
            return false;
      }
      ({ index, parent } = buffer);
    } else {
      ({ index, _parent: parent } = this._tree);
    }
    for (; parent; { index, _parent: parent } = parent) {
      if (index > -1)
        for (let i = index + dir, e = dir < 0 ? -1 : parent._tree.children.length; i != e; i += dir) {
          let child = parent._tree.children[i];
          if (this.mode & IterMode.IncludeAnonymous || child instanceof TreeBuffer || !child.type.isAnonymous || hasChild(child))
            return false;
        }
    }
    return true;
  }
  move(dir, enter) {
    if (enter && this.enterChild(
      dir,
      0,
      4
      /* Side.DontCare */
    ))
      return true;
    for (; ; ) {
      if (this.sibling(dir))
        return true;
      if (this.atLastNode(dir) || !this.parent())
        return false;
    }
  }
  /**
  Move to the next node in a
  [pre-order](https://en.wikipedia.org/wiki/Tree_traversal#Pre-order,_NLR)
  traversal, going from a node to its first child or, if the
  current node is empty or `enter` is false, its next sibling or
  the next sibling of the first parent node that has one.
  */
  next(enter = true) {
    return this.move(1, enter);
  }
  /**
  Move to the next node in a last-to-first pre-order traversal. A
  node is followed by its last child or, if it has none, its
  previous sibling or the previous sibling of the first parent
  node that has one.
  */
  prev(enter = true) {
    return this.move(-1, enter);
  }
  /**
  Move the cursor to the innermost node that covers `pos`. If
  `side` is -1, it will enter nodes that end at `pos`. If it is 1,
  it will enter nodes that start at `pos`.
  */
  moveTo(pos, side = 0) {
    while (this.from == this.to || (side < 1 ? this.from >= pos : this.from > pos) || (side > -1 ? this.to <= pos : this.to < pos))
      if (!this.parent())
        break;
    while (this.enterChild(1, pos, side)) {
    }
    return this;
  }
  /**
  Get a [syntax node](#common.SyntaxNode) at the cursor's current
  position.
  */
  get node() {
    if (!this.buffer)
      return this._tree;
    let cache = this.bufferNode, result = null, depth = 0;
    if (cache && cache.context == this.buffer) {
      scan: for (let index = this.index, d = this.stack.length; d >= 0; ) {
        for (let c = cache; c; c = c._parent)
          if (c.index == index) {
            if (index == this.index)
              return c;
            result = c;
            depth = d + 1;
            break scan;
          }
        index = this.stack[--d];
      }
    }
    for (let i = depth; i < this.stack.length; i++)
      result = new BufferNode(this.buffer, result, this.stack[i]);
    return this.bufferNode = new BufferNode(this.buffer, result, this.index);
  }
  /**
  Get the [tree](#common.Tree) that represents the current node, if
  any. Will return null when the node is in a [tree
  buffer](#common.TreeBuffer).
  */
  get tree() {
    return this.buffer ? null : this._tree._tree;
  }
  /**
  Iterate over the current node and all its descendants, calling
  `enter` when entering a node and `leave`, if given, when leaving
  one. When `enter` returns `false`, any children of that node are
  skipped, and `leave` isn't called for it.
  */
  iterate(enter, leave) {
    for (let depth = 0; ; ) {
      let mustLeave = false;
      if (this.type.isAnonymous || enter(this) !== false) {
        if (this.firstChild()) {
          depth++;
          continue;
        }
        if (!this.type.isAnonymous)
          mustLeave = true;
      }
      for (; ; ) {
        if (mustLeave && leave)
          leave(this);
        mustLeave = this.type.isAnonymous;
        if (!depth)
          return;
        if (this.nextSibling())
          break;
        this.parent();
        depth--;
        mustLeave = true;
      }
    }
  }
  /**
  Test whether the current node matches a given context—a sequence
  of direct parent node names. Empty strings in the context array
  are treated as wildcards.
  */
  matchContext(context) {
    if (!this.buffer)
      return matchNodeContext(this.node.parent, context);
    let { buffer } = this.buffer, { types: types2 } = buffer.set;
    for (let i = context.length - 1, d = this.stack.length - 1; i >= 0; d--) {
      if (d < 0)
        return matchNodeContext(this._tree, context, i);
      let type = types2[buffer.buffer[this.stack[d]]];
      if (!type.isAnonymous) {
        if (context[i] && context[i] != type.name)
          return false;
        i--;
      }
    }
    return true;
  }
};
function hasChild(tree) {
  return tree.children.some((ch) => ch instanceof TreeBuffer || !ch.type.isAnonymous || hasChild(ch));
}
function buildTree(data) {
  var _a2;
  let { buffer, nodeSet, maxBufferLength = DefaultBufferLength, reused = [], minRepeatType = nodeSet.types.length } = data;
  let cursor = Array.isArray(buffer) ? new FlatBufferCursor(buffer, buffer.length) : buffer;
  let types2 = nodeSet.types;
  let contextHash = 0, lookAhead = 0;
  function takeNode(parentStart, minPos, children2, positions2, inRepeat, depth) {
    let { id, start, end, size } = cursor;
    if (size < 0) {
      cursor.next();
      if (size == -1) {
        let node2 = reused[id];
        children2.push(node2);
        positions2.push(start - parentStart);
        return;
      } else if (size == -3) {
        contextHash = id;
        return;
      } else if (size == -4) {
        lookAhead = id;
        return;
      } else {
        throw new RangeError(`Unrecognized record size: ${size}`);
      }
    }
    let type = types2[id], node, buffer2;
    let startPos = start - parentStart;
    if (end - start <= maxBufferLength && (buffer2 = findBufferSize(cursor.pos - minPos, inRepeat))) {
      let data2 = new Uint16Array(buffer2.size - buffer2.skip);
      let endPos = cursor.pos - buffer2.size, index = data2.length;
      while (cursor.pos > endPos)
        index = copyToBuffer(buffer2.start, data2, index);
      node = new TreeBuffer(data2, end - buffer2.start, nodeSet);
      startPos = buffer2.start - parentStart;
    } else {
      let lookAheadAtStart = lookAhead, contextAtStart = contextHash;
      let endPos = cursor.pos - size;
      cursor.next();
      let localChildren = [], localPositions = [];
      let localInRepeat = id >= minRepeatType ? id : -1;
      let lastGroup = 0, lastEnd = end, groupLookAhead = lookAheadAtStart;
      while (cursor.pos > endPos) {
        if (localInRepeat >= 0 && cursor.id == localInRepeat && cursor.size >= 0) {
          if (cursor.end <= lastEnd - maxBufferLength) {
            makeRepeatLeaf(localChildren, localPositions, start, lastGroup, cursor.end, lastEnd, localInRepeat, groupLookAhead, contextHash);
            lastGroup = localChildren.length;
            lastEnd = cursor.end;
            groupLookAhead = lookAhead;
          }
          cursor.next();
        } else if (depth > 2500) {
          takeFlatNode(start, endPos, localChildren, localPositions);
        } else {
          if (localInRepeat >= 0 && cursor.size == -1 && reused[cursor.id].type == nodeSet.types[localInRepeat]) {
            if (lastGroup < localChildren.length)
              makeRepeatLeaf(localChildren, localPositions, start, lastGroup, cursor.end, lastEnd, localInRepeat, groupLookAhead, contextHash);
            lastGroup = localChildren.length + 1;
            lastEnd = cursor.start;
            groupLookAhead = lookAhead;
          }
          takeNode(start, endPos, localChildren, localPositions, localInRepeat, depth + 1);
        }
      }
      if (localInRepeat >= 0 && lastGroup > 0 && lastGroup < localChildren.length)
        makeRepeatLeaf(localChildren, localPositions, start, lastGroup, start, lastEnd, localInRepeat, groupLookAhead, contextHash);
      localChildren.reverse();
      localPositions.reverse();
      if (localInRepeat > -1 && lastGroup > 0) {
        let make = makeBalanced(type);
        node = balanceRange(type, localChildren, localPositions, 0, localChildren.length, 0, end - start, make, make);
      } else {
        node = makeTree(type, localChildren, localPositions, end - start, lookAheadAtStart - end, contextAtStart);
      }
    }
    children2.push(node);
    positions2.push(startPos);
  }
  function takeFlatNode(parentStart, minPos, children2, positions2) {
    let nodes = [];
    let nodeCount = 0, stopAt = -1;
    while (cursor.pos > minPos) {
      let { id, start, end, size } = cursor;
      if (size > 4) {
        cursor.next();
      } else if (stopAt > -1 && start < stopAt) {
        break;
      } else {
        if (stopAt < 0)
          stopAt = end - maxBufferLength;
        nodes.push(id, start, end);
        nodeCount++;
        cursor.next();
      }
    }
    if (nodeCount) {
      let buffer2 = new Uint16Array(nodeCount * 4);
      let start = nodes[nodes.length - 2];
      for (let i = nodes.length - 3, j = 0; i >= 0; i -= 3) {
        buffer2[j++] = nodes[i];
        buffer2[j++] = nodes[i + 1] - start;
        buffer2[j++] = nodes[i + 2] - start;
        buffer2[j++] = j;
      }
      children2.push(new TreeBuffer(buffer2, nodes[2] - start, nodeSet));
      positions2.push(start - parentStart);
    }
  }
  function makeBalanced(type) {
    return (children2, positions2, length2) => {
      var _a3;
      let lookAhead2 = 0, lastI = children2.length - 1, last, lookAheadProp;
      if (lastI >= 0 && (last = children2[lastI]) instanceof Tree) {
        if (!lastI && last.type == type && last.length == length2)
          return last;
        if (lookAheadProp = last.prop(NodeProp.lookAhead))
          lookAhead2 = positions2[lastI] + last.length + lookAheadProp - length2;
      }
      let contextHash2 = 0;
      for (let i = 0; i < children2.length; i++)
        if (children2[i] instanceof Tree) {
          contextHash2 = (_a3 = children2[i].prop(NodeProp.contextHash)) !== null && _a3 !== void 0 ? _a3 : 0;
          break;
        }
      return makeTree(type, children2, positions2, length2, lookAhead2, contextHash2);
    };
  }
  function makeRepeatLeaf(children2, positions2, base2, i, from, to, type, lookAhead2, contextHash2) {
    let localChildren = [], localPositions = [];
    while (children2.length > i) {
      localChildren.push(children2.pop());
      localPositions.push(positions2.pop() + base2 - from);
    }
    children2.push(makeTree(nodeSet.types[type], localChildren, localPositions, to - from, lookAhead2 - to, contextHash2));
    positions2.push(from - base2);
  }
  function makeTree(type, children2, positions2, length2, lookAhead2, contextHash2, props) {
    if (contextHash2) {
      let pair = [NodeProp.contextHash, contextHash2];
      props = props ? [pair].concat(props) : [pair];
    }
    if (lookAhead2 > 25) {
      let pair = [NodeProp.lookAhead, lookAhead2];
      props = props ? [pair].concat(props) : [pair];
    }
    return new Tree(type, children2, positions2, length2, props);
  }
  function findBufferSize(maxSize, inRepeat) {
    let fork = cursor.fork();
    let size = 0, start = 0, skip = 0, minStart = fork.end - maxBufferLength;
    let result = { size: 0, start: 0, skip: 0 };
    scan: for (let minPos = fork.pos - maxSize; fork.pos > minPos; ) {
      let nodeSize2 = fork.size;
      if (fork.id == inRepeat && nodeSize2 >= 0) {
        result.size = size;
        result.start = start;
        result.skip = skip;
        skip += 4;
        size += 4;
        fork.next();
        continue;
      }
      let startPos = fork.pos - nodeSize2;
      if (nodeSize2 < 0 || startPos < minPos || fork.start < minStart)
        break;
      let localSkipped = fork.id >= minRepeatType ? 4 : 0;
      let nodeStart = fork.start;
      fork.next();
      while (fork.pos > startPos) {
        if (fork.size < 0) {
          if (fork.size == -3 || fork.size == -4)
            localSkipped += 4;
          else
            break scan;
        } else if (fork.id >= minRepeatType) {
          localSkipped += 4;
        }
        fork.next();
      }
      start = nodeStart;
      size += nodeSize2;
      skip += localSkipped;
    }
    if (inRepeat < 0 || size == maxSize) {
      result.size = size;
      result.start = start;
      result.skip = skip;
    }
    return result.size > 4 ? result : void 0;
  }
  function copyToBuffer(bufferStart, buffer2, index) {
    let { id, start, end, size } = cursor;
    cursor.next();
    if (size >= 0 && id < minRepeatType) {
      let startIndex = index;
      if (size > 4) {
        let endPos = cursor.pos - (size - 4);
        while (cursor.pos > endPos)
          index = copyToBuffer(bufferStart, buffer2, index);
      }
      buffer2[--index] = startIndex;
      buffer2[--index] = end - bufferStart;
      buffer2[--index] = start - bufferStart;
      buffer2[--index] = id;
    } else if (size == -3) {
      contextHash = id;
    } else if (size == -4) {
      lookAhead = id;
    }
    return index;
  }
  let children = [], positions = [];
  while (cursor.pos > 0)
    takeNode(data.start || 0, data.bufferStart || 0, children, positions, -1, 0);
  let length = (_a2 = data.length) !== null && _a2 !== void 0 ? _a2 : children.length ? positions[0] + children[0].length : 0;
  return new Tree(types2[data.topID], children.reverse(), positions.reverse(), length);
}
var nodeSizeCache = /* @__PURE__ */ new WeakMap();
function nodeSize(balanceType, node) {
  if (!balanceType.isAnonymous || node instanceof TreeBuffer || node.type != balanceType)
    return 1;
  let size = nodeSizeCache.get(node);
  if (size == null) {
    size = 1;
    for (let child of node.children) {
      if (child.type != balanceType || !(child instanceof Tree)) {
        size = 1;
        break;
      }
      size += nodeSize(balanceType, child);
    }
    nodeSizeCache.set(node, size);
  }
  return size;
}
function balanceRange(balanceType, children, positions, from, to, start, length, mkTop, mkTree) {
  let total = 0;
  for (let i = from; i < to; i++)
    total += nodeSize(balanceType, children[i]);
  let maxChild = Math.ceil(
    total * 1.5 / 8
    /* Balance.BranchFactor */
  );
  let localChildren = [], localPositions = [];
  function divide(children2, positions2, from2, to2, offset) {
    for (let i = from2; i < to2; ) {
      let groupFrom = i, groupStart = positions2[i], groupSize = nodeSize(balanceType, children2[i]);
      i++;
      for (; i < to2; i++) {
        let nextSize = nodeSize(balanceType, children2[i]);
        if (groupSize + nextSize >= maxChild)
          break;
        groupSize += nextSize;
      }
      if (i == groupFrom + 1) {
        if (groupSize > maxChild) {
          let only = children2[groupFrom];
          divide(only.children, only.positions, 0, only.children.length, positions2[groupFrom] + offset);
          continue;
        }
        localChildren.push(children2[groupFrom]);
      } else {
        let length2 = positions2[i - 1] + children2[i - 1].length - groupStart;
        localChildren.push(balanceRange(balanceType, children2, positions2, groupFrom, i, groupStart, length2, null, mkTree));
      }
      localPositions.push(groupStart + offset - start);
    }
  }
  divide(children, positions, from, to, 0);
  return (mkTop || mkTree)(localChildren, localPositions, length);
}
var TreeFragment = class _TreeFragment {
  /**
  Construct a tree fragment. You'll usually want to use
  [`addTree`](#common.TreeFragment^addTree) and
  [`applyChanges`](#common.TreeFragment^applyChanges) instead of
  calling this directly.
  */
  constructor(from, to, tree, offset, openStart = false, openEnd = false) {
    this.from = from;
    this.to = to;
    this.tree = tree;
    this.offset = offset;
    this.open = (openStart ? 1 : 0) | (openEnd ? 2 : 0);
  }
  /**
  Whether the start of the fragment represents the start of a
  parse, or the end of a change. (In the second case, it may not
  be safe to reuse some nodes at the start, depending on the
  parsing algorithm.)
  */
  get openStart() {
    return (this.open & 1) > 0;
  }
  /**
  Whether the end of the fragment represents the end of a
  full-document parse, or the start of a change.
  */
  get openEnd() {
    return (this.open & 2) > 0;
  }
  /**
  Create a set of fragments from a freshly parsed tree, or update
  an existing set of fragments by replacing the ones that overlap
  with a tree with content from the new tree. When `partial` is
  true, the parse is treated as incomplete, and the resulting
  fragment has [`openEnd`](#common.TreeFragment.openEnd) set to
  true.
  */
  static addTree(tree, fragments = [], partial = false) {
    let result = [new _TreeFragment(0, tree.length, tree, 0, false, partial)];
    for (let f of fragments)
      if (f.to > tree.length)
        result.push(f);
    return result;
  }
  /**
  Apply a set of edits to an array of fragments, removing or
  splitting fragments as necessary to remove edited ranges, and
  adjusting offsets for fragments that moved.
  */
  static applyChanges(fragments, changes, minGap = 128) {
    if (!changes.length)
      return fragments;
    let result = [];
    let fI = 1, nextF = fragments.length ? fragments[0] : null;
    for (let cI = 0, pos = 0, off = 0; ; cI++) {
      let nextC = cI < changes.length ? changes[cI] : null;
      let nextPos = nextC ? nextC.fromA : 1e9;
      if (nextPos - pos >= minGap)
        while (nextF && nextF.from < nextPos) {
          let cut = nextF;
          if (pos >= cut.from || nextPos <= cut.to || off) {
            let fFrom = Math.max(cut.from, pos) - off, fTo = Math.min(cut.to, nextPos) - off;
            cut = fFrom >= fTo ? null : new _TreeFragment(fFrom, fTo, cut.tree, cut.offset + off, cut.openStart || cI > 0, cut.openEnd || !!nextC);
          }
          if (cut)
            result.push(cut);
          if (nextF.to > nextPos)
            break;
          nextF = fI < fragments.length ? fragments[fI++] : null;
        }
      if (!nextC)
        break;
      pos = nextC.toA;
      off = nextC.toA - nextC.toB;
    }
    return result;
  }
};
var Parser = class {
  /**
  Start a parse, returning a [partial parse](#common.PartialParse)
  object. [`fragments`](#common.TreeFragment) can be passed in to
  make the parse incremental.
  
  By default, the entire input is parsed. You can pass `ranges`,
  which should be a sorted array of non-empty, non-overlapping
  ranges, to parse only those ranges. The tree returned in that
  case will start at `ranges[0].from`.
  */
  startParse(input, fragments, ranges) {
    if (typeof input == "string")
      input = new StringInput(input);
    ranges = !ranges ? [new Range2(0, input.length)] : ranges.length ? ranges.map((r) => new Range2(r.from, r.to)) : [new Range2(0, 0)];
    return this.createParse(input, fragments || [], ranges);
  }
  /**
  Run a full parse, returning the resulting tree.
  */
  parse(input, fragments, ranges) {
    let parse = this.startParse(input, fragments, ranges);
    for (; ; ) {
      let done = parse.advance();
      if (done)
        return done;
    }
  }
};
var StringInput = class {
  constructor(string2) {
    this.string = string2;
  }
  get length() {
    return this.string.length;
  }
  chunk(from) {
    return this.string.slice(from);
  }
  get lineChunks() {
    return false;
  }
  read(from, to) {
    return this.string.slice(from, to);
  }
};
var stoppedInner = new NodeProp({ perNode: true });

// node_modules/@lezer/highlight/dist/index.js
var nextTagID = 0;
var Tag = class _Tag {
  /**
  @internal
  */
  constructor(name2, set, base2, modified) {
    this.name = name2;
    this.set = set;
    this.base = base2;
    this.modified = modified;
    this.id = nextTagID++;
  }
  toString() {
    let { name: name2 } = this;
    for (let mod of this.modified)
      if (mod.name)
        name2 = `${mod.name}(${name2})`;
    return name2;
  }
  static define(nameOrParent, parent) {
    let name2 = typeof nameOrParent == "string" ? nameOrParent : "?";
    if (nameOrParent instanceof _Tag)
      parent = nameOrParent;
    if (parent === null || parent === void 0 ? void 0 : parent.base)
      throw new Error("Can not derive from a modified tag");
    let tag = new _Tag(name2, [], null, []);
    tag.set.push(tag);
    if (parent)
      for (let t2 of parent.set)
        tag.set.push(t2);
    return tag;
  }
  /**
  Define a tag _modifier_, which is a function that, given a tag,
  will return a tag that is a subtag of the original. Applying the
  same modifier to a twice tag will return the same value (`m1(t1)
  == m1(t1)`) and applying multiple modifiers will, regardless or
  order, produce the same tag (`m1(m2(t1)) == m2(m1(t1))`).
  
  When multiple modifiers are applied to a given base tag, each
  smaller set of modifiers is registered as a parent, so that for
  example `m1(m2(m3(t1)))` is a subtype of `m1(m2(t1))`,
  `m1(m3(t1)`, and so on.
  */
  static defineModifier(name2) {
    let mod = new Modifier(name2);
    return (tag) => {
      if (tag.modified.indexOf(mod) > -1)
        return tag;
      return Modifier.get(tag.base || tag, tag.modified.concat(mod).sort((a, b) => a.id - b.id));
    };
  }
};
var nextModifierID = 0;
var Modifier = class _Modifier {
  constructor(name2) {
    this.name = name2;
    this.instances = [];
    this.id = nextModifierID++;
  }
  static get(base2, mods) {
    if (!mods.length)
      return base2;
    let exists = mods[0].instances.find((t2) => t2.base == base2 && sameArray2(mods, t2.modified));
    if (exists)
      return exists;
    let set = [], tag = new Tag(base2.name, set, base2, mods);
    for (let m of mods)
      m.instances.push(tag);
    let configs = powerSet(mods);
    for (let parent of base2.set)
      if (!parent.modified.length)
        for (let config of configs)
          set.push(_Modifier.get(parent, config));
    return tag;
  }
};
function sameArray2(a, b) {
  return a.length == b.length && a.every((x, i) => x == b[i]);
}
function powerSet(array) {
  let sets = [[]];
  for (let i = 0; i < array.length; i++) {
    for (let j = 0, e = sets.length; j < e; j++) {
      sets.push(sets[j].concat(array[i]));
    }
  }
  return sets.sort((a, b) => b.length - a.length);
}
function styleTags(spec) {
  let byName = /* @__PURE__ */ Object.create(null);
  for (let prop in spec) {
    let tags2 = spec[prop];
    if (!Array.isArray(tags2))
      tags2 = [tags2];
    for (let part of prop.split(" "))
      if (part) {
        let pieces = [], mode = 2, rest = part;
        for (let pos = 0; ; ) {
          if (rest == "..." && pos > 0 && pos + 3 == part.length) {
            mode = 1;
            break;
          }
          let m = /^"(?:[^"\\]|\\.)*?"|[^\/!]+/.exec(rest);
          if (!m)
            throw new RangeError("Invalid path: " + part);
          pieces.push(m[0] == "*" ? "" : m[0][0] == '"' ? JSON.parse(m[0]) : m[0]);
          pos += m[0].length;
          if (pos == part.length)
            break;
          let next = part[pos++];
          if (pos == part.length && next == "!") {
            mode = 0;
            break;
          }
          if (next != "/")
            throw new RangeError("Invalid path: " + part);
          rest = part.slice(pos);
        }
        let last = pieces.length - 1, inner = pieces[last];
        if (!inner)
          throw new RangeError("Invalid path: " + part);
        let rule = new Rule(tags2, mode, last > 0 ? pieces.slice(0, last) : null);
        byName[inner] = rule.sort(byName[inner]);
      }
  }
  return ruleNodeProp.add(byName);
}
var ruleNodeProp = new NodeProp({
  combine(a, b) {
    let cur, root2, take;
    while (a || b) {
      if (!a || b && a.depth <= b.depth) {
        take = b;
        b = b.next;
      } else {
        take = a;
        a = a.next;
      }
      if (cur && cur.mode == take.mode && !take.context && !cur.context)
        continue;
      let copy = new Rule(take.tags, take.mode, take.context);
      if (cur)
        cur.next = copy;
      else
        root2 = copy;
      cur = copy;
    }
    return root2;
  }
});
var Rule = class {
  constructor(tags2, mode, context, next) {
    this.tags = tags2;
    this.mode = mode;
    this.context = context;
    this.next = next;
  }
  get opaque() {
    return this.mode == 0;
  }
  get inherit() {
    return this.mode == 1;
  }
  sort(other) {
    if (!other || other.depth < this.depth) {
      this.next = other;
      return this;
    }
    other.next = this.sort(other.next);
    return other;
  }
  get depth() {
    return this.context ? this.context.length : 0;
  }
};
Rule.empty = new Rule([], 2, null);
function tagHighlighter(tags2, options) {
  let map = /* @__PURE__ */ Object.create(null);
  for (let style of tags2) {
    if (!Array.isArray(style.tag))
      map[style.tag.id] = style.class;
    else
      for (let tag of style.tag)
        map[tag.id] = style.class;
  }
  let { scope, all = null } = options || {};
  return {
    style: (tags3) => {
      let cls = all;
      for (let tag of tags3) {
        for (let sub of tag.set) {
          let tagClass = map[sub.id];
          if (tagClass) {
            cls = cls ? cls + " " + tagClass : tagClass;
            break;
          }
        }
      }
      return cls;
    },
    scope
  };
}
var t = Tag.define;
var comment = t();
var name = t();
var typeName = t(name);
var propertyName = t(name);
var literal = t();
var string = t(literal);
var number = t(literal);
var content = t();
var heading = t(content);
var keyword = t();
var operator = t();
var punctuation = t();
var bracket = t(punctuation);
var meta = t();
var tags = {
  /**
  A comment.
  */
  comment,
  /**
  A line [comment](#highlight.tags.comment).
  */
  lineComment: t(comment),
  /**
  A block [comment](#highlight.tags.comment).
  */
  blockComment: t(comment),
  /**
  A documentation [comment](#highlight.tags.comment).
  */
  docComment: t(comment),
  /**
  Any kind of identifier.
  */
  name,
  /**
  The [name](#highlight.tags.name) of a variable.
  */
  variableName: t(name),
  /**
  A type [name](#highlight.tags.name).
  */
  typeName,
  /**
  A tag name (subtag of [`typeName`](#highlight.tags.typeName)).
  */
  tagName: t(typeName),
  /**
  A property or field [name](#highlight.tags.name).
  */
  propertyName,
  /**
  An attribute name (subtag of [`propertyName`](#highlight.tags.propertyName)).
  */
  attributeName: t(propertyName),
  /**
  The [name](#highlight.tags.name) of a class.
  */
  className: t(name),
  /**
  A label [name](#highlight.tags.name).
  */
  labelName: t(name),
  /**
  A namespace [name](#highlight.tags.name).
  */
  namespace: t(name),
  /**
  The [name](#highlight.tags.name) of a macro.
  */
  macroName: t(name),
  /**
  A literal value.
  */
  literal,
  /**
  A string [literal](#highlight.tags.literal).
  */
  string,
  /**
  A documentation [string](#highlight.tags.string).
  */
  docString: t(string),
  /**
  A character literal (subtag of [string](#highlight.tags.string)).
  */
  character: t(string),
  /**
  An attribute value (subtag of [string](#highlight.tags.string)).
  */
  attributeValue: t(string),
  /**
  A number [literal](#highlight.tags.literal).
  */
  number,
  /**
  An integer [number](#highlight.tags.number) literal.
  */
  integer: t(number),
  /**
  A floating-point [number](#highlight.tags.number) literal.
  */
  float: t(number),
  /**
  A boolean [literal](#highlight.tags.literal).
  */
  bool: t(literal),
  /**
  Regular expression [literal](#highlight.tags.literal).
  */
  regexp: t(literal),
  /**
  An escape [literal](#highlight.tags.literal), for example a
  backslash escape in a string.
  */
  escape: t(literal),
  /**
  A color [literal](#highlight.tags.literal).
  */
  color: t(literal),
  /**
  A URL [literal](#highlight.tags.literal).
  */
  url: t(literal),
  /**
  A language keyword.
  */
  keyword,
  /**
  The [keyword](#highlight.tags.keyword) for the self or this
  object.
  */
  self: t(keyword),
  /**
  The [keyword](#highlight.tags.keyword) for null.
  */
  null: t(keyword),
  /**
  A [keyword](#highlight.tags.keyword) denoting some atomic value.
  */
  atom: t(keyword),
  /**
  A [keyword](#highlight.tags.keyword) that represents a unit.
  */
  unit: t(keyword),
  /**
  A modifier [keyword](#highlight.tags.keyword).
  */
  modifier: t(keyword),
  /**
  A [keyword](#highlight.tags.keyword) that acts as an operator.
  */
  operatorKeyword: t(keyword),
  /**
  A control-flow related [keyword](#highlight.tags.keyword).
  */
  controlKeyword: t(keyword),
  /**
  A [keyword](#highlight.tags.keyword) that defines something.
  */
  definitionKeyword: t(keyword),
  /**
  A [keyword](#highlight.tags.keyword) related to defining or
  interfacing with modules.
  */
  moduleKeyword: t(keyword),
  /**
  An operator.
  */
  operator,
  /**
  An [operator](#highlight.tags.operator) that dereferences something.
  */
  derefOperator: t(operator),
  /**
  Arithmetic-related [operator](#highlight.tags.operator).
  */
  arithmeticOperator: t(operator),
  /**
  Logical [operator](#highlight.tags.operator).
  */
  logicOperator: t(operator),
  /**
  Bit [operator](#highlight.tags.operator).
  */
  bitwiseOperator: t(operator),
  /**
  Comparison [operator](#highlight.tags.operator).
  */
  compareOperator: t(operator),
  /**
  [Operator](#highlight.tags.operator) that updates its operand.
  */
  updateOperator: t(operator),
  /**
  [Operator](#highlight.tags.operator) that defines something.
  */
  definitionOperator: t(operator),
  /**
  Type-related [operator](#highlight.tags.operator).
  */
  typeOperator: t(operator),
  /**
  Control-flow [operator](#highlight.tags.operator).
  */
  controlOperator: t(operator),
  /**
  Program or markup punctuation.
  */
  punctuation,
  /**
  [Punctuation](#highlight.tags.punctuation) that separates
  things.
  */
  separator: t(punctuation),
  /**
  Bracket-style [punctuation](#highlight.tags.punctuation).
  */
  bracket,
  /**
  Angle [brackets](#highlight.tags.bracket) (usually `<` and `>`
  tokens).
  */
  angleBracket: t(bracket),
  /**
  Square [brackets](#highlight.tags.bracket) (usually `[` and `]`
  tokens).
  */
  squareBracket: t(bracket),
  /**
  Parentheses (usually `(` and `)` tokens). Subtag of
  [bracket](#highlight.tags.bracket).
  */
  paren: t(bracket),
  /**
  Braces (usually `{` and `}` tokens). Subtag of
  [bracket](#highlight.tags.bracket).
  */
  brace: t(bracket),
  /**
  Content, for example plain text in XML or markup documents.
  */
  content,
  /**
  [Content](#highlight.tags.content) that represents a heading.
  */
  heading,
  /**
  A level 1 [heading](#highlight.tags.heading).
  */
  heading1: t(heading),
  /**
  A level 2 [heading](#highlight.tags.heading).
  */
  heading2: t(heading),
  /**
  A level 3 [heading](#highlight.tags.heading).
  */
  heading3: t(heading),
  /**
  A level 4 [heading](#highlight.tags.heading).
  */
  heading4: t(heading),
  /**
  A level 5 [heading](#highlight.tags.heading).
  */
  heading5: t(heading),
  /**
  A level 6 [heading](#highlight.tags.heading).
  */
  heading6: t(heading),
  /**
  A prose [content](#highlight.tags.content) separator (such as a horizontal rule).
  */
  contentSeparator: t(content),
  /**
  [Content](#highlight.tags.content) that represents a list.
  */
  list: t(content),
  /**
  [Content](#highlight.tags.content) that represents a quote.
  */
  quote: t(content),
  /**
  [Content](#highlight.tags.content) that is emphasized.
  */
  emphasis: t(content),
  /**
  [Content](#highlight.tags.content) that is styled strong.
  */
  strong: t(content),
  /**
  [Content](#highlight.tags.content) that is part of a link.
  */
  link: t(content),
  /**
  [Content](#highlight.tags.content) that is styled as code or
  monospace.
  */
  monospace: t(content),
  /**
  [Content](#highlight.tags.content) that has a strike-through
  style.
  */
  strikethrough: t(content),
  /**
  Inserted text in a change-tracking format.
  */
  inserted: t(),
  /**
  Deleted text.
  */
  deleted: t(),
  /**
  Changed text.
  */
  changed: t(),
  /**
  An invalid or unsyntactic element.
  */
  invalid: t(),
  /**
  Metadata or meta-instruction.
  */
  meta,
  /**
  [Metadata](#highlight.tags.meta) that applies to the entire
  document.
  */
  documentMeta: t(meta),
  /**
  [Metadata](#highlight.tags.meta) that annotates or adds
  attributes to a given syntactic element.
  */
  annotation: t(meta),
  /**
  Processing instruction or preprocessor directive. Subtag of
  [meta](#highlight.tags.meta).
  */
  processingInstruction: t(meta),
  /**
  [Modifier](#highlight.Tag^defineModifier) that indicates that a
  given element is being defined. Expected to be used with the
  various [name](#highlight.tags.name) tags.
  */
  definition: Tag.defineModifier("definition"),
  /**
  [Modifier](#highlight.Tag^defineModifier) that indicates that
  something is constant. Mostly expected to be used with
  [variable names](#highlight.tags.variableName).
  */
  constant: Tag.defineModifier("constant"),
  /**
  [Modifier](#highlight.Tag^defineModifier) used to indicate that
  a [variable](#highlight.tags.variableName) or [property
  name](#highlight.tags.propertyName) is being called or defined
  as a function.
  */
  function: Tag.defineModifier("function"),
  /**
  [Modifier](#highlight.Tag^defineModifier) that can be applied to
  [names](#highlight.tags.name) to indicate that they belong to
  the language's standard environment.
  */
  standard: Tag.defineModifier("standard"),
  /**
  [Modifier](#highlight.Tag^defineModifier) that indicates a given
  [names](#highlight.tags.name) is local to some scope.
  */
  local: Tag.defineModifier("local"),
  /**
  A generic variant [modifier](#highlight.Tag^defineModifier) that
  can be used to tag language-specific alternative variants of
  some common tag. It is recommended for themes to define special
  forms of at least the [string](#highlight.tags.string) and
  [variable name](#highlight.tags.variableName) tags, since those
  come up a lot.
  */
  special: Tag.defineModifier("special")
};
for (let name2 in tags) {
  let val = tags[name2];
  if (val instanceof Tag)
    val.name = name2;
}
var classHighlighter = tagHighlighter([
  { tag: tags.link, class: "tok-link" },
  { tag: tags.heading, class: "tok-heading" },
  { tag: tags.emphasis, class: "tok-emphasis" },
  { tag: tags.strong, class: "tok-strong" },
  { tag: tags.keyword, class: "tok-keyword" },
  { tag: tags.atom, class: "tok-atom" },
  { tag: tags.bool, class: "tok-bool" },
  { tag: tags.url, class: "tok-url" },
  { tag: tags.labelName, class: "tok-labelName" },
  { tag: tags.inserted, class: "tok-inserted" },
  { tag: tags.deleted, class: "tok-deleted" },
  { tag: tags.literal, class: "tok-literal" },
  { tag: tags.string, class: "tok-string" },
  { tag: tags.number, class: "tok-number" },
  { tag: [tags.regexp, tags.escape, tags.special(tags.string)], class: "tok-string2" },
  { tag: tags.variableName, class: "tok-variableName" },
  { tag: tags.local(tags.variableName), class: "tok-variableName tok-local" },
  { tag: tags.definition(tags.variableName), class: "tok-variableName tok-definition" },
  { tag: tags.special(tags.variableName), class: "tok-variableName2" },
  { tag: tags.definition(tags.propertyName), class: "tok-propertyName tok-definition" },
  { tag: tags.typeName, class: "tok-typeName" },
  { tag: tags.namespace, class: "tok-namespace" },
  { tag: tags.className, class: "tok-className" },
  { tag: tags.macroName, class: "tok-macroName" },
  { tag: tags.propertyName, class: "tok-propertyName" },
  { tag: tags.operator, class: "tok-operator" },
  { tag: tags.comment, class: "tok-comment" },
  { tag: tags.meta, class: "tok-meta" },
  { tag: tags.invalid, class: "tok-invalid" },
  { tag: tags.punctuation, class: "tok-punctuation" }
]);

// node_modules/@codemirror/language/dist/index.js
var _a;
var languageDataProp = /* @__PURE__ */ new NodeProp();
var sublanguageProp = /* @__PURE__ */ new NodeProp();
var Language = class {
  /**
  Construct a language object. If you need to invoke this
  directly, first define a data facet with
  [`defineLanguageFacet`](https://codemirror.net/6/docs/ref/#language.defineLanguageFacet), and then
  configure your parser to [attach](https://codemirror.net/6/docs/ref/#language.languageDataProp) it
  to the language's outer syntax node.
  */
  constructor(data, parser, extraExtensions = [], name2 = "") {
    this.data = data;
    this.name = name2;
    if (!EditorState.prototype.hasOwnProperty("tree"))
      Object.defineProperty(EditorState.prototype, "tree", { get() {
        return syntaxTree(this);
      } });
    this.parser = parser;
    this.extension = [
      language.of(this),
      EditorState.languageData.of((state, pos, side) => {
        let top2 = topNodeAt(state, pos, side), data2 = top2.type.prop(languageDataProp);
        if (!data2)
          return [];
        let base2 = state.facet(data2), sub = top2.type.prop(sublanguageProp);
        if (sub) {
          let innerNode = top2.resolve(pos - top2.from, side);
          for (let sublang of sub)
            if (sublang.test(innerNode, state)) {
              let data3 = state.facet(sublang.facet);
              return sublang.type == "replace" ? data3 : data3.concat(base2);
            }
        }
        return base2;
      })
    ].concat(extraExtensions);
  }
  /**
  Query whether this language is active at the given position.
  */
  isActiveAt(state, pos, side = -1) {
    return topNodeAt(state, pos, side).type.prop(languageDataProp) == this.data;
  }
  /**
  Find the document regions that were parsed using this language.
  The returned regions will _include_ any nested languages rooted
  in this language, when those exist.
  */
  findRegions(state) {
    let lang = state.facet(language);
    if ((lang === null || lang === void 0 ? void 0 : lang.data) == this.data)
      return [{ from: 0, to: state.doc.length }];
    if (!lang || !lang.allowsNesting)
      return [];
    let result = [];
    let explore = (tree, from) => {
      if (tree.prop(languageDataProp) == this.data) {
        result.push({ from, to: from + tree.length });
        return;
      }
      let mount = tree.prop(NodeProp.mounted);
      if (mount) {
        if (mount.tree.prop(languageDataProp) == this.data) {
          if (mount.overlay)
            for (let r of mount.overlay)
              result.push({ from: r.from + from, to: r.to + from });
          else
            result.push({ from, to: from + tree.length });
          return;
        } else if (mount.overlay) {
          let size = result.length;
          explore(mount.tree, mount.overlay[0].from + from);
          if (result.length > size)
            return;
        }
      }
      for (let i = 0; i < tree.children.length; i++) {
        let ch = tree.children[i];
        if (ch instanceof Tree)
          explore(ch, tree.positions[i] + from);
      }
    };
    explore(syntaxTree(state), 0);
    return result;
  }
  /**
  Indicates whether this language allows nested languages. The
  default implementation returns true.
  */
  get allowsNesting() {
    return true;
  }
};
Language.setState = /* @__PURE__ */ StateEffect.define();
function topNodeAt(state, pos, side) {
  let topLang = state.facet(language), tree = syntaxTree(state).topNode;
  if (!topLang || topLang.allowsNesting) {
    for (let node = tree; node; node = node.enter(pos, side, IterMode.ExcludeBuffers | IterMode.EnterBracketed))
      if (node.type.isTop)
        tree = node;
  }
  return tree;
}
function syntaxTree(state) {
  let field = state.field(Language.state, false);
  return field ? field.tree : Tree.empty;
}
var DocInput = class {
  /**
  Create an input object for the given document.
  */
  constructor(doc2) {
    this.doc = doc2;
    this.cursorPos = 0;
    this.string = "";
    this.cursor = doc2.iter();
  }
  get length() {
    return this.doc.length;
  }
  syncTo(pos) {
    this.string = this.cursor.next(pos - this.cursorPos).value;
    this.cursorPos = pos + this.string.length;
    return this.cursorPos - this.string.length;
  }
  chunk(pos) {
    this.syncTo(pos);
    return this.string;
  }
  get lineChunks() {
    return true;
  }
  read(from, to) {
    let stringStart = this.cursorPos - this.string.length;
    if (from < stringStart || to >= this.cursorPos)
      return this.doc.sliceString(from, to);
    else
      return this.string.slice(from - stringStart, to - stringStart);
  }
};
var currentContext = null;
var ParseContext = class _ParseContext {
  constructor(parser, state, fragments = [], tree, treeLen, viewport, skipped, scheduleOn) {
    this.parser = parser;
    this.state = state;
    this.fragments = fragments;
    this.tree = tree;
    this.treeLen = treeLen;
    this.viewport = viewport;
    this.skipped = skipped;
    this.scheduleOn = scheduleOn;
    this.parse = null;
    this.tempSkipped = [];
  }
  /**
  @internal
  */
  static create(parser, state, viewport) {
    return new _ParseContext(parser, state, [], Tree.empty, 0, viewport, [], null);
  }
  startParse() {
    return this.parser.startParse(new DocInput(this.state.doc), this.fragments);
  }
  /**
  @internal
  */
  work(until, upto) {
    if (upto != null && upto >= this.state.doc.length)
      upto = void 0;
    if (this.tree != Tree.empty && this.isDone(upto !== null && upto !== void 0 ? upto : this.state.doc.length)) {
      this.takeTree();
      return true;
    }
    return this.withContext(() => {
      var _a2;
      if (typeof until == "number") {
        let endTime = Date.now() + until;
        until = () => Date.now() > endTime;
      }
      if (!this.parse)
        this.parse = this.startParse();
      if (upto != null && (this.parse.stoppedAt == null || this.parse.stoppedAt > upto) && upto < this.state.doc.length)
        this.parse.stopAt(upto);
      for (; ; ) {
        let done = this.parse.advance();
        if (done) {
          this.fragments = this.withoutTempSkipped(TreeFragment.addTree(done, this.fragments, this.parse.stoppedAt != null));
          this.treeLen = (_a2 = this.parse.stoppedAt) !== null && _a2 !== void 0 ? _a2 : this.state.doc.length;
          this.tree = done;
          this.parse = null;
          if (this.treeLen < (upto !== null && upto !== void 0 ? upto : this.state.doc.length))
            this.parse = this.startParse();
          else
            return true;
        }
        if (until())
          return false;
      }
    });
  }
  /**
  @internal
  */
  takeTree() {
    let pos, tree;
    if (this.parse && (pos = this.parse.parsedPos) >= this.treeLen) {
      if (this.parse.stoppedAt == null || this.parse.stoppedAt > pos)
        this.parse.stopAt(pos);
      this.withContext(() => {
        while (!(tree = this.parse.advance())) {
        }
      });
      this.treeLen = pos;
      this.tree = tree;
      this.fragments = this.withoutTempSkipped(TreeFragment.addTree(this.tree, this.fragments, true));
      this.parse = null;
    }
  }
  withContext(f) {
    let prev = currentContext;
    currentContext = this;
    try {
      return f();
    } finally {
      currentContext = prev;
    }
  }
  withoutTempSkipped(fragments) {
    for (let r; r = this.tempSkipped.pop(); )
      fragments = cutFragments(fragments, r.from, r.to);
    return fragments;
  }
  /**
  @internal
  */
  changes(changes, newState) {
    let { fragments, tree, treeLen, viewport, skipped } = this;
    this.takeTree();
    if (!changes.empty) {
      let ranges = [];
      changes.iterChangedRanges((fromA, toA, fromB, toB) => ranges.push({ fromA, toA, fromB, toB }));
      fragments = TreeFragment.applyChanges(fragments, ranges);
      tree = Tree.empty;
      treeLen = 0;
      viewport = { from: changes.mapPos(viewport.from, -1), to: changes.mapPos(viewport.to, 1) };
      if (this.skipped.length) {
        skipped = [];
        for (let r of this.skipped) {
          let from = changes.mapPos(r.from, 1), to = changes.mapPos(r.to, -1);
          if (from < to)
            skipped.push({ from, to });
        }
      }
    }
    return new _ParseContext(this.parser, newState, fragments, tree, treeLen, viewport, skipped, this.scheduleOn);
  }
  /**
  @internal
  */
  updateViewport(viewport) {
    if (this.viewport.from == viewport.from && this.viewport.to == viewport.to)
      return false;
    this.viewport = viewport;
    let startLen = this.skipped.length;
    for (let i = 0; i < this.skipped.length; i++) {
      let { from, to } = this.skipped[i];
      if (from < viewport.to && to > viewport.from) {
        this.fragments = cutFragments(this.fragments, from, to);
        this.skipped.splice(i--, 1);
      }
    }
    if (this.skipped.length >= startLen)
      return false;
    this.reset();
    return true;
  }
  /**
  @internal
  */
  reset() {
    if (this.parse) {
      this.takeTree();
      this.parse = null;
    }
  }
  /**
  Notify the parse scheduler that the given region was skipped
  because it wasn't in view, and the parse should be restarted
  when it comes into view.
  */
  skipUntilInView(from, to) {
    this.skipped.push({ from, to });
  }
  /**
  Returns a parser intended to be used as placeholder when
  asynchronously loading a nested parser. It'll skip its input and
  mark it as not-really-parsed, so that the next update will parse
  it again.
  
  When `until` is given, a reparse will be scheduled when that
  promise resolves.
  */
  static getSkippingParser(until) {
    return new class extends Parser {
      createParse(input, fragments, ranges) {
        let from = ranges[0].from, to = ranges[ranges.length - 1].to;
        let parser = {
          parsedPos: from,
          advance() {
            let cx = currentContext;
            if (cx) {
              for (let r of ranges)
                cx.tempSkipped.push(r);
              if (until)
                cx.scheduleOn = cx.scheduleOn ? Promise.all([cx.scheduleOn, until]) : until;
            }
            this.parsedPos = to;
            return new Tree(NodeType.none, [], [], to - from);
          },
          stoppedAt: null,
          stopAt() {
          }
        };
        return parser;
      }
    }();
  }
  /**
  @internal
  */
  isDone(upto) {
    upto = Math.min(upto, this.state.doc.length);
    let frags = this.fragments;
    return this.treeLen >= upto && frags.length && frags[0].from == 0 && frags[0].to >= upto;
  }
  /**
  Get the context for the current parse, or `null` if no editor
  parse is in progress.
  */
  static get() {
    return currentContext;
  }
};
function cutFragments(fragments, from, to) {
  return TreeFragment.applyChanges(fragments, [{ fromA: from, toA: to, fromB: from, toB: to }]);
}
var LanguageState = class _LanguageState {
  constructor(context) {
    this.context = context;
    this.tree = context.tree;
  }
  apply(tr) {
    if (!tr.docChanged && this.tree == this.context.tree)
      return this;
    let newCx = this.context.changes(tr.changes, tr.state);
    let upto = this.context.treeLen == tr.startState.doc.length ? void 0 : Math.max(tr.changes.mapPos(this.context.treeLen), newCx.viewport.to);
    if (!newCx.work(20, upto))
      newCx.takeTree();
    return new _LanguageState(newCx);
  }
  static init(state) {
    let vpTo = Math.min(3e3, state.doc.length);
    let parseState = ParseContext.create(state.facet(language).parser, state, { from: 0, to: vpTo });
    if (!parseState.work(20, vpTo))
      parseState.takeTree();
    return new _LanguageState(parseState);
  }
};
Language.state = /* @__PURE__ */ StateField.define({
  create: LanguageState.init,
  update(value, tr) {
    for (let e of tr.effects)
      if (e.is(Language.setState))
        return e.value;
    if (tr.startState.facet(language) != tr.state.facet(language))
      return LanguageState.init(tr.state);
    return value.apply(tr);
  }
});
var requestIdle = (callback) => {
  let timeout = setTimeout(
    () => callback(),
    500
    /* Work.MaxPause */
  );
  return () => clearTimeout(timeout);
};
if (typeof requestIdleCallback != "undefined")
  requestIdle = (callback) => {
    let idle = -1, timeout = setTimeout(
      () => {
        idle = requestIdleCallback(callback, {
          timeout: 500 - 100
          /* Work.MinPause */
        });
      },
      100
      /* Work.MinPause */
    );
    return () => idle < 0 ? clearTimeout(timeout) : cancelIdleCallback(idle);
  };
var isInputPending = typeof navigator != "undefined" && ((_a = navigator.scheduling) === null || _a === void 0 ? void 0 : _a.isInputPending) ? () => navigator.scheduling.isInputPending() : null;
var parseWorker = /* @__PURE__ */ ViewPlugin.fromClass(class ParseWorker {
  constructor(view) {
    this.view = view;
    this.working = null;
    this.workScheduled = 0;
    this.chunkEnd = -1;
    this.chunkBudget = -1;
    this.work = this.work.bind(this);
    this.scheduleWork();
  }
  update(update) {
    let cx = this.view.state.field(Language.state).context;
    if (cx.updateViewport(update.view.viewport) || this.view.viewport.to > cx.treeLen)
      this.scheduleWork();
    if (update.docChanged || update.selectionSet) {
      if (this.view.hasFocus)
        this.chunkBudget += 50;
      this.scheduleWork();
    }
    this.checkAsyncSchedule(cx);
  }
  scheduleWork() {
    if (this.working)
      return;
    let { state } = this.view, field = state.field(Language.state);
    if (field.tree != field.context.tree || !field.context.isDone(state.doc.length))
      this.working = requestIdle(this.work);
  }
  work(deadline) {
    this.working = null;
    let now = Date.now();
    if (this.chunkEnd < now && (this.chunkEnd < 0 || this.view.hasFocus)) {
      this.chunkEnd = now + 3e4;
      this.chunkBudget = 3e3;
    }
    if (this.chunkBudget <= 0)
      return;
    let { state, viewport: { to: vpTo } } = this.view, field = state.field(Language.state);
    if (field.tree == field.context.tree && field.context.isDone(
      vpTo + 1e5
      /* Work.MaxParseAhead */
    ))
      return;
    let endTime = Date.now() + Math.min(this.chunkBudget, 100, deadline && !isInputPending ? Math.max(25, deadline.timeRemaining() - 5) : 1e9);
    let viewportFirst = field.context.treeLen < vpTo && state.doc.length > vpTo + 1e3;
    let done = field.context.work(() => {
      return isInputPending && isInputPending() || Date.now() > endTime;
    }, vpTo + (viewportFirst ? 0 : 1e5));
    this.chunkBudget -= Date.now() - now;
    if (done || this.chunkBudget <= 0) {
      field.context.takeTree();
      this.view.dispatch({ effects: Language.setState.of(new LanguageState(field.context)) });
    }
    if (this.chunkBudget > 0 && !(done && !viewportFirst))
      this.scheduleWork();
    this.checkAsyncSchedule(field.context);
  }
  checkAsyncSchedule(cx) {
    if (cx.scheduleOn) {
      this.workScheduled++;
      cx.scheduleOn.then(() => this.scheduleWork()).catch((err) => logException(this.view.state, err)).then(() => this.workScheduled--);
      cx.scheduleOn = null;
    }
  }
  destroy() {
    if (this.working)
      this.working();
  }
  isWorking() {
    return !!(this.working || this.workScheduled > 0);
  }
}, {
  eventHandlers: { focus() {
    this.scheduleWork();
  } }
});
var language = /* @__PURE__ */ Facet.define({
  combine(languages) {
    return languages.length ? languages[0] : null;
  },
  enables: (language2) => [
    Language.state,
    parseWorker,
    EditorView.contentAttributes.compute([language2], (state) => {
      let lang = state.facet(language2);
      return lang && lang.name ? { "data-language": lang.name } : {};
    })
  ]
});
var indentService = /* @__PURE__ */ Facet.define();
var indentUnit = /* @__PURE__ */ Facet.define({
  combine: (values) => {
    if (!values.length)
      return "  ";
    let unit = values[0];
    if (!unit || /\S/.test(unit) || Array.from(unit).some((e) => e != unit[0]))
      throw new Error("Invalid indent unit: " + JSON.stringify(values[0]));
    return unit;
  }
});
function getIndentUnit(state) {
  let unit = state.facet(indentUnit);
  return unit.charCodeAt(0) == 9 ? state.tabSize * unit.length : unit.length;
}
function indentString(state, cols) {
  let result = "", ts = state.tabSize, ch = state.facet(indentUnit)[0];
  if (ch == "	") {
    while (cols >= ts) {
      result += "	";
      cols -= ts;
    }
    ch = " ";
  }
  for (let i = 0; i < cols; i++)
    result += ch;
  return result;
}
function getIndentation(context, pos) {
  if (context instanceof EditorState)
    context = new IndentContext(context);
  for (let service of context.state.facet(indentService)) {
    let result = service(context, pos);
    if (result !== void 0)
      return result;
  }
  let tree = syntaxTree(context.state);
  return tree.length >= pos ? syntaxIndentation(context, tree, pos) : null;
}
var IndentContext = class {
  /**
  Create an indent context.
  */
  constructor(state, options = {}) {
    this.state = state;
    this.options = options;
    this.unit = getIndentUnit(state);
  }
  /**
  Get a description of the line at the given position, taking
  [simulated line
  breaks](https://codemirror.net/6/docs/ref/#language.IndentContext.constructor^options.simulateBreak)
  into account. If there is such a break at `pos`, the `bias`
  argument determines whether the part of the line line before or
  after the break is used.
  */
  lineAt(pos, bias = 1) {
    let line = this.state.doc.lineAt(pos);
    let { simulateBreak, simulateDoubleBreak } = this.options;
    if (simulateBreak != null && simulateBreak >= line.from && simulateBreak <= line.to) {
      if (simulateDoubleBreak && simulateBreak == pos)
        return { text: "", from: pos };
      else if (bias < 0 ? simulateBreak < pos : simulateBreak <= pos)
        return { text: line.text.slice(simulateBreak - line.from), from: simulateBreak };
      else
        return { text: line.text.slice(0, simulateBreak - line.from), from: line.from };
    }
    return line;
  }
  /**
  Get the text directly after `pos`, either the entire line
  or the next 100 characters, whichever is shorter.
  */
  textAfterPos(pos, bias = 1) {
    if (this.options.simulateDoubleBreak && pos == this.options.simulateBreak)
      return "";
    let { text, from } = this.lineAt(pos, bias);
    return text.slice(pos - from, Math.min(text.length, pos + 100 - from));
  }
  /**
  Find the column for the given position.
  */
  column(pos, bias = 1) {
    let { text, from } = this.lineAt(pos, bias);
    let result = this.countColumn(text, pos - from);
    let override = this.options.overrideIndentation ? this.options.overrideIndentation(from) : -1;
    if (override > -1)
      result += override - this.countColumn(text, text.search(/\S|$/));
    return result;
  }
  /**
  Find the column position (taking tabs into account) of the given
  position in the given string.
  */
  countColumn(line, pos = line.length) {
    return countColumn(line, this.state.tabSize, pos);
  }
  /**
  Find the indentation column of the line at the given point.
  */
  lineIndent(pos, bias = 1) {
    let { text, from } = this.lineAt(pos, bias);
    let override = this.options.overrideIndentation;
    if (override) {
      let overriden = override(from);
      if (overriden > -1)
        return overriden;
    }
    return this.countColumn(text, text.search(/\S|$/));
  }
  /**
  Returns the [simulated line
  break](https://codemirror.net/6/docs/ref/#language.IndentContext.constructor^options.simulateBreak)
  for this context, if any.
  */
  get simulatedBreak() {
    return this.options.simulateBreak || null;
  }
};
var indentNodeProp = /* @__PURE__ */ new NodeProp();
function syntaxIndentation(cx, ast, pos) {
  let stack = ast.resolveStack(pos);
  let inner = ast.resolveInner(pos, -1).resolve(pos, 0).enterUnfinishedNodesBefore(pos);
  if (inner != stack.node) {
    let add = [];
    for (let cur = inner; cur && !(cur.from < stack.node.from || cur.to > stack.node.to || cur.from == stack.node.from && cur.type == stack.node.type); cur = cur.parent)
      add.push(cur);
    for (let i = add.length - 1; i >= 0; i--)
      stack = { node: add[i], next: stack };
  }
  return indentFor(stack, cx, pos);
}
function indentFor(stack, cx, pos) {
  for (let cur = stack; cur; cur = cur.next) {
    let strategy = indentStrategy(cur.node);
    if (strategy)
      return strategy(TreeIndentContext.create(cx, pos, cur));
  }
  return 0;
}
function ignoreClosed(cx) {
  return cx.pos == cx.options.simulateBreak && cx.options.simulateDoubleBreak;
}
function indentStrategy(tree) {
  let strategy = tree.type.prop(indentNodeProp);
  if (strategy)
    return strategy;
  let first = tree.firstChild, close;
  if (first && (close = first.type.prop(NodeProp.closedBy))) {
    let last = tree.lastChild, closed = last && close.indexOf(last.name) > -1;
    return (cx) => delimitedStrategy(cx, true, 1, void 0, closed && !ignoreClosed(cx) ? last.from : void 0);
  }
  return tree.parent == null ? topIndent : null;
}
function topIndent() {
  return 0;
}
var TreeIndentContext = class _TreeIndentContext extends IndentContext {
  constructor(base2, pos, context) {
    super(base2.state, base2.options);
    this.base = base2;
    this.pos = pos;
    this.context = context;
  }
  /**
  The syntax tree node to which the indentation strategy
  applies.
  */
  get node() {
    return this.context.node;
  }
  /**
  @internal
  */
  static create(base2, pos, context) {
    return new _TreeIndentContext(base2, pos, context);
  }
  /**
  Get the text directly after `this.pos`, either the entire line
  or the next 100 characters, whichever is shorter.
  */
  get textAfter() {
    return this.textAfterPos(this.pos);
  }
  /**
  Get the indentation at the reference line for `this.node`, which
  is the line on which it starts, unless there is a node that is
  _not_ a parent of this node covering the start of that line. If
  so, the line at the start of that node is tried, again skipping
  on if it is covered by another such node.
  */
  get baseIndent() {
    return this.baseIndentFor(this.node);
  }
  /**
  Get the indentation for the reference line of the given node
  (see [`baseIndent`](https://codemirror.net/6/docs/ref/#language.TreeIndentContext.baseIndent)).
  */
  baseIndentFor(node) {
    let line = this.state.doc.lineAt(node.from);
    for (; ; ) {
      let atBreak = node.resolve(line.from);
      while (atBreak.parent && atBreak.parent.from == atBreak.from)
        atBreak = atBreak.parent;
      if (isParent(atBreak, node))
        break;
      line = this.state.doc.lineAt(atBreak.from);
    }
    return this.lineIndent(line.from);
  }
  /**
  Continue looking for indentations in the node's parent nodes,
  and return the result of that.
  */
  continue() {
    return indentFor(this.context.next, this.base, this.pos);
  }
};
function isParent(parent, of) {
  for (let cur = of; cur; cur = cur.parent)
    if (parent == cur)
      return true;
  return false;
}
function bracketedAligned(context) {
  let tree = context.node;
  let openToken = tree.childAfter(tree.from), last = tree.lastChild;
  if (!openToken)
    return null;
  let sim = context.options.simulateBreak;
  let openLine = context.state.doc.lineAt(openToken.from);
  let lineEnd = sim == null || sim <= openLine.from ? openLine.to : Math.min(openLine.to, sim);
  for (let pos = openToken.to; ; ) {
    let next = tree.childAfter(pos);
    if (!next || next == last)
      return null;
    if (!next.type.isSkipped) {
      if (next.from >= lineEnd)
        return null;
      let space = /^ */.exec(openLine.text.slice(openToken.to - openLine.from))[0].length;
      return { from: openToken.from, to: openToken.to + space };
    }
    pos = next.to;
  }
}
function delimitedStrategy(context, align, units, closing, closedAt) {
  let after = context.textAfter, space = after.match(/^\s*/)[0].length;
  let closed = closing && after.slice(space, space + closing.length) == closing || closedAt == context.pos + space;
  let aligned = align ? bracketedAligned(context) : null;
  if (aligned)
    return closed ? context.column(aligned.from) : context.column(aligned.to);
  return context.baseIndent + (closed ? 0 : context.unit * units);
}
var HighlightStyle = class _HighlightStyle {
  constructor(specs, options) {
    this.specs = specs;
    let modSpec;
    function def(spec) {
      let cls = StyleModule.newName();
      (modSpec || (modSpec = /* @__PURE__ */ Object.create(null)))["." + cls] = spec;
      return cls;
    }
    const all = typeof options.all == "string" ? options.all : options.all ? def(options.all) : void 0;
    const scopeOpt = options.scope;
    this.scope = scopeOpt instanceof Language ? (type) => type.prop(languageDataProp) == scopeOpt.data : scopeOpt ? (type) => type == scopeOpt : void 0;
    this.style = tagHighlighter(specs.map((style) => ({
      tag: style.tag,
      class: style.class || def(Object.assign({}, style, { tag: null }))
    })), {
      all
    }).style;
    this.module = modSpec ? new StyleModule(modSpec) : null;
    this.themeType = options.themeType;
  }
  /**
  Create a highlighter style that associates the given styles to
  the given tags. The specs must be objects that hold a style tag
  or array of tags in their `tag` property, and either a single
  `class` property providing a static CSS class (for highlighter
  that rely on external styling), or a
  [`style-mod`](https://code.haverbeke.berlin/marijn/style-mod#documentation)-style
  set of CSS properties (which define the styling for those tags).
  
  The CSS rules created for a highlighter will be emitted in the
  order of the spec's properties. That means that for elements that
  have multiple tags associated with them, styles defined further
  down in the list will have a higher CSS precedence than styles
  defined earlier.
  */
  static define(specs, options) {
    return new _HighlightStyle(specs, options || {});
  }
};
var defaultHighlightStyle = /* @__PURE__ */ HighlightStyle.define([
  {
    tag: tags.meta,
    color: "#404740"
  },
  {
    tag: tags.link,
    textDecoration: "underline"
  },
  {
    tag: tags.heading,
    textDecoration: "underline",
    fontWeight: "bold"
  },
  {
    tag: tags.emphasis,
    fontStyle: "italic"
  },
  {
    tag: tags.strong,
    fontWeight: "bold"
  },
  {
    tag: tags.strikethrough,
    textDecoration: "line-through"
  },
  {
    tag: tags.keyword,
    color: "#708"
  },
  {
    tag: [tags.atom, tags.bool, tags.url, tags.contentSeparator, tags.labelName],
    color: "#219"
  },
  {
    tag: [tags.literal, tags.inserted],
    color: "#164"
  },
  {
    tag: [tags.string, tags.deleted],
    color: "#a11"
  },
  {
    tag: [tags.regexp, tags.escape, /* @__PURE__ */ tags.special(tags.string)],
    color: "#e40"
  },
  {
    tag: /* @__PURE__ */ tags.definition(tags.variableName),
    color: "#00f"
  },
  {
    tag: /* @__PURE__ */ tags.local(tags.variableName),
    color: "#30a"
  },
  {
    tag: [tags.typeName, tags.namespace],
    color: "#085"
  },
  {
    tag: tags.className,
    color: "#167"
  },
  {
    tag: [/* @__PURE__ */ tags.special(tags.variableName), tags.macroName],
    color: "#256"
  },
  {
    tag: /* @__PURE__ */ tags.definition(tags.propertyName),
    color: "#00c"
  },
  {
    tag: tags.comment,
    color: "#940"
  },
  {
    tag: tags.invalid,
    color: "#f00"
  }
]);
var DefaultScanDist = 1e4;
var DefaultBrackets = "()[]{}";
var bracketMatchingHandle = /* @__PURE__ */ new NodeProp();
function matchingNodes(node, dir, brackets) {
  let byProp = node.prop(dir < 0 ? NodeProp.openedBy : NodeProp.closedBy);
  if (byProp)
    return byProp;
  if (node.name.length == 1) {
    let index = brackets.indexOf(node.name);
    if (index > -1 && index % 2 == (dir < 0 ? 1 : 0))
      return [brackets[index + dir]];
  }
  return null;
}
function findHandle(node) {
  let hasHandle = node.type.prop(bracketMatchingHandle);
  return hasHandle ? hasHandle(node.node) : node;
}
function matchBrackets(state, pos, dir, config = {}) {
  let maxScanDistance = config.maxScanDistance || DefaultScanDist, brackets = config.brackets || DefaultBrackets;
  let tree = syntaxTree(state), node = tree.resolveInner(pos, dir);
  for (let cur = node; cur; cur = cur.parent) {
    let matches = matchingNodes(cur.type, dir, brackets);
    if (matches && cur.from < cur.to) {
      let handle = findHandle(cur);
      if (handle && (dir > 0 ? pos >= handle.from && pos < handle.to : pos > handle.from && pos <= handle.to))
        return matchMarkedBrackets(state, pos, dir, cur, handle, matches, brackets);
    }
  }
  return matchPlainBrackets(state, pos, dir, tree, node.type, maxScanDistance, brackets);
}
function matchMarkedBrackets(_state, _pos, dir, token, handle, matching, brackets) {
  let parent = token.parent, firstToken = { from: handle.from, to: handle.to };
  let depth = 0, cursor = parent === null || parent === void 0 ? void 0 : parent.cursor();
  if (cursor && (dir < 0 ? cursor.childBefore(token.from) : cursor.childAfter(token.to)))
    do {
      if (dir < 0 ? cursor.to <= token.from : cursor.from >= token.to) {
        if (depth == 0 && matching.indexOf(cursor.type.name) > -1 && cursor.from < cursor.to) {
          let endHandle = findHandle(cursor);
          return { start: firstToken, end: endHandle ? { from: endHandle.from, to: endHandle.to } : void 0, matched: true };
        } else if (matchingNodes(cursor.type, dir, brackets)) {
          depth++;
        } else if (matchingNodes(cursor.type, -dir, brackets)) {
          if (depth == 0) {
            let endHandle = findHandle(cursor);
            return {
              start: firstToken,
              end: endHandle && endHandle.from < endHandle.to ? { from: endHandle.from, to: endHandle.to } : void 0,
              matched: false
            };
          }
          depth--;
        }
      }
    } while (dir < 0 ? cursor.prevSibling() : cursor.nextSibling());
  return { start: firstToken, matched: false };
}
function matchPlainBrackets(state, pos, dir, tree, tokenType, maxScanDistance, brackets) {
  if (dir < 0 ? !pos : pos == state.doc.length)
    return null;
  let startCh = dir < 0 ? state.sliceDoc(pos - 1, pos) : state.sliceDoc(pos, pos + 1);
  let bracket2 = brackets.indexOf(startCh);
  if (bracket2 < 0 || bracket2 % 2 == 0 != dir > 0)
    return null;
  let startToken = { from: dir < 0 ? pos - 1 : pos, to: dir > 0 ? pos + 1 : pos };
  let iter = state.doc.iterRange(pos, dir > 0 ? state.doc.length : 0), depth = 0;
  for (let distance = 0; !iter.next().done && distance <= maxScanDistance; ) {
    let text = iter.value;
    if (dir < 0)
      distance += text.length;
    let basePos = pos + distance * dir;
    for (let pos2 = dir > 0 ? 0 : text.length - 1, end = dir > 0 ? text.length : -1; pos2 != end; pos2 += dir) {
      let found = brackets.indexOf(text[pos2]);
      if (found < 0 || tree.resolveInner(basePos + pos2, 1).type != tokenType)
        continue;
      if (found % 2 == 0 == dir > 0) {
        depth++;
      } else if (depth == 1) {
        return { start: startToken, end: { from: basePos + pos2, to: basePos + pos2 + 1 }, matched: found >> 1 == bracket2 >> 1 };
      } else {
        depth--;
      }
    }
    if (dir > 0)
      distance += text.length;
  }
  return iter.done ? { start: startToken, matched: false } : null;
}
var noTokens = /* @__PURE__ */ Object.create(null);
var typeArray = [NodeType.none];
var warned = [];
var byTag = /* @__PURE__ */ Object.create(null);
var defaultTable = /* @__PURE__ */ Object.create(null);
for (let [legacyName, name2] of [
  ["variable", "variableName"],
  ["variable-2", "variableName.special"],
  ["string-2", "string.special"],
  ["def", "variableName.definition"],
  ["tag", "tagName"],
  ["attribute", "attributeName"],
  ["type", "typeName"],
  ["builtin", "variableName.standard"],
  ["qualifier", "modifier"],
  ["error", "invalid"],
  ["header", "heading"],
  ["property", "propertyName"]
])
  defaultTable[legacyName] = /* @__PURE__ */ createTokenType(noTokens, name2);
function warnForPart(part, msg) {
  if (warned.indexOf(part) > -1)
    return;
  warned.push(part);
  console.warn(msg);
}
function createTokenType(extra, tagStr) {
  let tags$1 = [];
  for (let name3 of tagStr.split(" ")) {
    let found = [];
    for (let part of name3.split(".")) {
      let value = extra[part] || tags[part];
      if (!value) {
        warnForPart(part, `Unknown highlighting tag ${part}`);
      } else if (typeof value == "function") {
        if (!found.length)
          warnForPart(part, `Modifier ${part} used at start of tag`);
        else
          found = found.map(value);
      } else {
        if (found.length)
          warnForPart(part, `Tag ${part} used as modifier`);
        else
          found = Array.isArray(value) ? value : [value];
      }
    }
    for (let tag of found)
      tags$1.push(tag);
  }
  if (!tags$1.length)
    return 0;
  let name2 = tagStr.replace(/ /g, "_"), key = name2 + " " + tags$1.map((t2) => t2.id);
  let known = byTag[key];
  if (known)
    return known.id;
  let type = byTag[key] = NodeType.define({
    id: typeArray.length,
    name: name2,
    props: [styleTags({ [name2]: tags$1 })]
  });
  typeArray.push(type);
  return type.id;
}
var marks = {
  rtl: /* @__PURE__ */ Decoration.mark({ class: "cm-iso", inclusive: true, attributes: { dir: "rtl" }, bidiIsolate: Direction.RTL }),
  ltr: /* @__PURE__ */ Decoration.mark({ class: "cm-iso", inclusive: true, attributes: { dir: "ltr" }, bidiIsolate: Direction.LTR }),
  auto: /* @__PURE__ */ Decoration.mark({ class: "cm-iso", inclusive: true, attributes: { dir: "auto" }, bidiIsolate: null })
};

// node_modules/@codemirror/commands/dist/index.js
var toggleComment = (target) => {
  let { state } = target, line = state.doc.lineAt(state.selection.main.from), config = getConfig(target.state, line.from);
  return config.line ? toggleLineComment(target) : config.block ? toggleBlockCommentByLine(target) : false;
};
function command(f, option) {
  return ({ state, dispatch }) => {
    if (state.readOnly)
      return false;
    let tr = f(option, state);
    if (!tr)
      return false;
    dispatch(state.update(tr));
    return true;
  };
}
var toggleLineComment = /* @__PURE__ */ command(
  changeLineComment,
  0
  /* CommentOption.Toggle */
);
var toggleBlockComment = /* @__PURE__ */ command(
  changeBlockComment,
  0
  /* CommentOption.Toggle */
);
var toggleBlockCommentByLine = /* @__PURE__ */ command(
  (o, s2) => changeBlockComment(o, s2, selectedLineRanges(s2)),
  0
  /* CommentOption.Toggle */
);
function getConfig(state, pos) {
  let data = state.languageDataAt("commentTokens", pos);
  return data.length ? data[0] : {};
}
var SearchMargin = 50;
function findBlockComment(state, { open, close }, from, to) {
  let textBefore = state.sliceDoc(from - SearchMargin, from);
  let textAfter = state.sliceDoc(to, to + SearchMargin);
  let spaceBefore = /\s*$/.exec(textBefore)[0].length, spaceAfter = /^\s*/.exec(textAfter)[0].length;
  let beforeOff = textBefore.length - spaceBefore;
  if (textBefore.slice(beforeOff - open.length, beforeOff) == open && textAfter.slice(spaceAfter, spaceAfter + close.length) == close) {
    return {
      open: { pos: from - spaceBefore, margin: spaceBefore && 1 },
      close: { pos: to + spaceAfter, margin: spaceAfter && 1 }
    };
  }
  let startText, endText;
  if (to - from <= 2 * SearchMargin) {
    startText = endText = state.sliceDoc(from, to);
  } else {
    startText = state.sliceDoc(from, from + SearchMargin);
    endText = state.sliceDoc(to - SearchMargin, to);
  }
  let startSpace = /^\s*/.exec(startText)[0].length, endSpace = /\s*$/.exec(endText)[0].length;
  let endOff = endText.length - endSpace - close.length;
  if (startText.slice(startSpace, startSpace + open.length) == open && endText.slice(endOff, endOff + close.length) == close) {
    return {
      open: {
        pos: from + startSpace + open.length,
        margin: /\s/.test(startText.charAt(startSpace + open.length)) ? 1 : 0
      },
      close: {
        pos: to - endSpace - close.length,
        margin: /\s/.test(endText.charAt(endOff - 1)) ? 1 : 0
      }
    };
  }
  return null;
}
function selectedLineRanges(state) {
  let ranges = [];
  for (let r of state.selection.ranges) {
    let fromLine = state.doc.lineAt(r.from);
    let toLine = r.to <= fromLine.to ? fromLine : state.doc.lineAt(r.to);
    let last = ranges.length - 1;
    if (last >= 0 && ranges[last].to > fromLine.from)
      ranges[last].to = toLine.to;
    else
      ranges.push({ from: fromLine.from + /^\s*/.exec(fromLine.text)[0].length, to: toLine.to });
  }
  return ranges;
}
function changeBlockComment(option, state, ranges = state.selection.ranges) {
  let tokens = ranges.map((r) => getConfig(state, r.from).block);
  if (!tokens.every((c) => c))
    return null;
  let comments = ranges.map((r, i) => findBlockComment(state, tokens[i], r.from, r.to));
  if (option != 2 && !comments.every((c) => c)) {
    return { changes: state.changes(ranges.map((range, i) => {
      if (comments[i])
        return [];
      return [{ from: range.from, insert: tokens[i].open + " " }, { from: range.to, insert: " " + tokens[i].close }];
    })) };
  } else if (option != 1 && comments.some((c) => c)) {
    let changes = [];
    for (let i = 0, comment2; i < comments.length; i++)
      if (comment2 = comments[i]) {
        let token = tokens[i], { open, close } = comment2;
        changes.push({ from: open.pos - token.open.length, to: open.pos + open.margin }, { from: close.pos - close.margin, to: close.pos + token.close.length });
      }
    return { changes };
  }
  return null;
}
function changeLineComment(option, state, ranges = state.selection.ranges) {
  let lines = [];
  let prevLine = -1;
  for (let { from, to } of ranges) {
    let startI = lines.length, minIndent = 1e9;
    let token = getConfig(state, from).line;
    if (!token)
      continue;
    for (let pos = from; pos <= to; ) {
      let line = state.doc.lineAt(pos);
      if (line.from > prevLine && (from == to || to > line.from)) {
        prevLine = line.from;
        let indent = /^\s*/.exec(line.text)[0].length;
        let empty = indent == line.length;
        let comment2 = line.text.slice(indent, indent + token.length) == token ? indent : -1;
        if (indent < line.text.length && indent < minIndent)
          minIndent = indent;
        lines.push({ line, comment: comment2, token, indent, empty, single: false });
      }
      pos = line.to + 1;
    }
    if (minIndent < 1e9) {
      for (let i = startI; i < lines.length; i++)
        if (lines[i].indent < lines[i].line.text.length)
          lines[i].indent = minIndent;
    }
    if (lines.length == startI + 1)
      lines[startI].single = true;
  }
  if (option != 2 && lines.some((l) => l.comment < 0 && (!l.empty || l.single))) {
    let changes = [];
    for (let { line, token, indent, empty, single } of lines)
      if (single || !empty)
        changes.push({ from: line.from + indent, insert: token + " " });
    let changeSet = state.changes(changes);
    return { changes: changeSet, selection: state.selection.map(changeSet, 1) };
  } else if (option != 1 && lines.some((l) => l.comment >= 0)) {
    let changes = [];
    for (let { line, comment: comment2, token } of lines)
      if (comment2 >= 0) {
        let from = line.from + comment2, to = from + token.length;
        if (line.text[to - line.from] == " ")
          to++;
        changes.push({ from, to });
      }
    return { changes };
  }
  return null;
}
var fromHistory = /* @__PURE__ */ Annotation.define();
var isolateHistory = /* @__PURE__ */ Annotation.define();
var invertedEffects = /* @__PURE__ */ Facet.define();
var historyConfig = /* @__PURE__ */ Facet.define({
  combine(configs) {
    return combineConfig(configs, {
      minDepth: 100,
      newGroupDelay: 500,
      joinToEvent: (_t, isAdjacent2) => isAdjacent2
    }, {
      minDepth: Math.max,
      newGroupDelay: Math.min,
      joinToEvent: (a, b) => (tr, adj) => a(tr, adj) || b(tr, adj)
    });
  }
});
var historyField_ = /* @__PURE__ */ StateField.define({
  create() {
    return HistoryState.empty;
  },
  update(state, tr) {
    let config = tr.state.facet(historyConfig);
    let fromHist = tr.annotation(fromHistory);
    if (fromHist) {
      let item = HistEvent.fromTransaction(tr, fromHist.selection), from = fromHist.side;
      let other = from == 0 ? state.undone : state.done;
      if (item)
        other = updateBranch(other, other.length, config.minDepth, item);
      else
        other = addSelection(other, tr.startState.selection);
      return new HistoryState(from == 0 ? fromHist.rest : other, from == 0 ? other : fromHist.rest);
    }
    let isolate = tr.annotation(isolateHistory);
    if (isolate == "full" || isolate == "before")
      state = state.isolate();
    if (tr.annotation(Transaction.addToHistory) === false)
      return !tr.changes.empty ? state.addMapping(tr.changes.desc) : state;
    let event = HistEvent.fromTransaction(tr);
    let time = tr.annotation(Transaction.time), userEvent = tr.annotation(Transaction.userEvent);
    if (event)
      state = state.addChanges(event, time, userEvent, config, tr);
    else if (tr.selection)
      state = state.addSelection(tr.startState.selection, time, userEvent, config.newGroupDelay);
    if (isolate == "full" || isolate == "after")
      state = state.isolate();
    return state;
  },
  toJSON(value) {
    return { done: value.done.map((e) => e.toJSON()), undone: value.undone.map((e) => e.toJSON()) };
  },
  fromJSON(json) {
    return new HistoryState(json.done.map(HistEvent.fromJSON), json.undone.map(HistEvent.fromJSON));
  }
});
function history2(config = {}) {
  return [
    historyField_,
    historyConfig.of(config),
    EditorView.domEventHandlers({
      beforeinput(e, view) {
        let command2 = e.inputType == "historyUndo" ? undo : e.inputType == "historyRedo" ? redo : null;
        if (!command2)
          return false;
        e.preventDefault();
        return command2(view);
      }
    })
  ];
}
function cmd(side, selection) {
  return function({ state, dispatch }) {
    if (!selection && state.readOnly)
      return false;
    let historyState = state.field(historyField_, false);
    if (!historyState)
      return false;
    let tr = historyState.pop(side, state, selection);
    if (!tr)
      return false;
    dispatch(tr);
    return true;
  };
}
var undo = /* @__PURE__ */ cmd(0, false);
var redo = /* @__PURE__ */ cmd(1, false);
var undoSelection = /* @__PURE__ */ cmd(0, true);
var redoSelection = /* @__PURE__ */ cmd(1, true);
var HistEvent = class _HistEvent {
  constructor(changes, effects, mapped, startSelection, selectionsAfter) {
    this.changes = changes;
    this.effects = effects;
    this.mapped = mapped;
    this.startSelection = startSelection;
    this.selectionsAfter = selectionsAfter;
  }
  setSelAfter(after) {
    return new _HistEvent(this.changes, this.effects, this.mapped, this.startSelection, after);
  }
  toJSON() {
    var _a2, _b, _c;
    return {
      changes: (_a2 = this.changes) === null || _a2 === void 0 ? void 0 : _a2.toJSON(),
      mapped: (_b = this.mapped) === null || _b === void 0 ? void 0 : _b.toJSON(),
      startSelection: (_c = this.startSelection) === null || _c === void 0 ? void 0 : _c.toJSON(),
      selectionsAfter: this.selectionsAfter.map((s2) => s2.toJSON())
    };
  }
  static fromJSON(json) {
    return new _HistEvent(json.changes && ChangeSet.fromJSON(json.changes), [], json.mapped && ChangeDesc.fromJSON(json.mapped), json.startSelection && EditorSelection.fromJSON(json.startSelection), json.selectionsAfter.map(EditorSelection.fromJSON));
  }
  // This does not check `addToHistory` and such, it assumes the
  // transaction needs to be converted to an item. Returns null when
  // there are no changes or effects in the transaction.
  static fromTransaction(tr, selection) {
    let effects = none2;
    for (let invert of tr.startState.facet(invertedEffects)) {
      let result = invert(tr);
      if (result.length)
        effects = effects.concat(result);
    }
    if (!effects.length && tr.changes.empty)
      return null;
    return new _HistEvent(tr.changes.invert(tr.startState.doc), effects, void 0, selection || tr.startState.selection, none2);
  }
  static selection(selections) {
    return new _HistEvent(void 0, none2, void 0, void 0, selections);
  }
};
function updateBranch(branch, to, maxLen, newEvent) {
  let start = to + 1 > maxLen + 20 ? to - maxLen - 1 : 0;
  let newBranch = branch.slice(start, to);
  newBranch.push(newEvent);
  return newBranch;
}
function isAdjacent(a, b) {
  let ranges = [], isAdjacent2 = false;
  a.iterChangedRanges((f, t2) => ranges.push(f, t2));
  b.iterChangedRanges((_f, _t, f, t2) => {
    for (let i = 0; i < ranges.length; ) {
      let from = ranges[i++], to = ranges[i++];
      if (t2 >= from && f <= to)
        isAdjacent2 = true;
    }
  });
  return isAdjacent2;
}
function eqSelectionShape(a, b) {
  return a.ranges.length == b.ranges.length && a.ranges.filter((r, i) => r.empty != b.ranges[i].empty).length === 0;
}
function conc(a, b) {
  return !a.length ? b : !b.length ? a : a.concat(b);
}
var none2 = [];
var MaxSelectionsPerEvent = 200;
function addSelection(branch, selection) {
  if (!branch.length) {
    return [HistEvent.selection([selection])];
  } else {
    let lastEvent = branch[branch.length - 1];
    let sels = lastEvent.selectionsAfter.slice(Math.max(0, lastEvent.selectionsAfter.length - MaxSelectionsPerEvent));
    if (sels.length && sels[sels.length - 1].eq(selection))
      return branch;
    sels.push(selection);
    return updateBranch(branch, branch.length - 1, 1e9, lastEvent.setSelAfter(sels));
  }
}
function popSelection(branch) {
  let last = branch[branch.length - 1];
  let newBranch = branch.slice();
  newBranch[branch.length - 1] = last.setSelAfter(last.selectionsAfter.slice(0, last.selectionsAfter.length - 1));
  return newBranch;
}
function addMappingToBranch(branch, mapping) {
  if (!branch.length)
    return branch;
  let length = branch.length, selections = none2;
  while (length) {
    let event = mapEvent(branch[length - 1], mapping, selections);
    if (event.changes && !event.changes.empty || event.effects.length) {
      let result = branch.slice(0, length);
      result[length - 1] = event;
      return result;
    } else {
      mapping = event.mapped;
      length--;
      selections = event.selectionsAfter;
    }
  }
  return selections.length ? [HistEvent.selection(selections)] : none2;
}
function mapEvent(event, mapping, extraSelections) {
  let selections = conc(event.selectionsAfter.length ? event.selectionsAfter.map((s2) => s2.map(mapping)) : none2, extraSelections);
  if (!event.changes)
    return HistEvent.selection(selections);
  let mappedChanges = event.changes.map(mapping), before = mapping.mapDesc(event.changes, true);
  let fullMapping = event.mapped ? event.mapped.composeDesc(before) : before;
  return new HistEvent(mappedChanges, StateEffect.mapEffects(event.effects, mapping), fullMapping, event.startSelection.map(before), selections);
}
var joinableUserEvent = /^(input\.type|delete)($|\.)/;
var HistoryState = class _HistoryState {
  constructor(done, undone, prevTime = 0, prevUserEvent = void 0) {
    this.done = done;
    this.undone = undone;
    this.prevTime = prevTime;
    this.prevUserEvent = prevUserEvent;
  }
  isolate() {
    return this.prevTime ? new _HistoryState(this.done, this.undone) : this;
  }
  addChanges(event, time, userEvent, config, tr) {
    let done = this.done, lastEvent = done[done.length - 1];
    if (lastEvent && lastEvent.changes && !lastEvent.changes.empty && event.changes && (!userEvent || joinableUserEvent.test(userEvent)) && (!lastEvent.selectionsAfter.length && time - this.prevTime < config.newGroupDelay && config.joinToEvent(tr, isAdjacent(lastEvent.changes, event.changes)) || // For compose (but not compose.start) events, always join with previous event
    userEvent == "input.type.compose")) {
      done = updateBranch(done, done.length - 1, config.minDepth, new HistEvent(event.changes.compose(lastEvent.changes), conc(event.effects, lastEvent.effects), lastEvent.mapped, lastEvent.startSelection, none2));
    } else {
      done = updateBranch(done, done.length, config.minDepth, event);
    }
    return new _HistoryState(done, none2, time, userEvent);
  }
  addSelection(selection, time, userEvent, newGroupDelay) {
    let last = this.done.length ? this.done[this.done.length - 1].selectionsAfter : none2;
    if (last.length > 0 && time - this.prevTime < newGroupDelay && userEvent == this.prevUserEvent && userEvent && /^select($|\.)/.test(userEvent) && eqSelectionShape(last[last.length - 1], selection))
      return this;
    return new _HistoryState(addSelection(this.done, selection), this.undone, time, userEvent);
  }
  addMapping(mapping) {
    return new _HistoryState(addMappingToBranch(this.done, mapping), addMappingToBranch(this.undone, mapping), this.prevTime, this.prevUserEvent);
  }
  pop(side, state, onlySelection) {
    let branch = side == 0 ? this.done : this.undone;
    if (branch.length == 0)
      return null;
    let event = branch[branch.length - 1], selection = event.selectionsAfter[0] || state.selection;
    if (onlySelection && event.selectionsAfter.length) {
      return state.update({
        selection: event.selectionsAfter[event.selectionsAfter.length - 1],
        annotations: fromHistory.of({ side, rest: popSelection(branch), selection }),
        userEvent: side == 0 ? "select.undo" : "select.redo",
        scrollIntoView: true
      });
    } else if (!event.changes) {
      return null;
    } else {
      let rest = branch.length == 1 ? none2 : branch.slice(0, branch.length - 1);
      if (event.mapped)
        rest = addMappingToBranch(rest, event.mapped);
      return state.update({
        changes: event.changes,
        selection: event.startSelection,
        effects: event.effects,
        annotations: fromHistory.of({ side, rest, selection }),
        filter: false,
        userEvent: side == 0 ? "undo" : "redo",
        scrollIntoView: true
      });
    }
  }
};
HistoryState.empty = /* @__PURE__ */ new HistoryState(none2, none2);
var historyKeymap = [
  { key: "Mod-z", run: undo, preventDefault: true },
  { key: "Mod-y", mac: "Mod-Shift-z", run: redo, preventDefault: true },
  { linux: "Ctrl-Shift-z", run: redo, preventDefault: true },
  { key: "Mod-u", run: undoSelection, preventDefault: true },
  { key: "Alt-u", mac: "Mod-Shift-u", run: redoSelection, preventDefault: true }
];
function updateSel(sel, by) {
  return EditorSelection.create(sel.ranges.map(by), sel.mainIndex);
}
function setSel(state, selection) {
  return state.update({ selection, scrollIntoView: true, userEvent: "select" });
}
function moveSel({ state, dispatch }, how) {
  let selection = updateSel(state.selection, how);
  if (selection.eq(state.selection, true))
    return false;
  dispatch(setSel(state, selection));
  return true;
}
function rangeEnd(range, forward) {
  return EditorSelection.cursor(forward ? range.to : range.from);
}
function cursorByChar(view, forward) {
  return moveSel(view, (range) => range.empty ? view.moveByChar(range, forward) : rangeEnd(range, forward));
}
function ltrAtCursor(view) {
  return view.textDirectionAt(view.state.selection.main.head) == Direction.LTR;
}
var cursorCharLeft = (view) => cursorByChar(view, !ltrAtCursor(view));
var cursorCharRight = (view) => cursorByChar(view, ltrAtCursor(view));
function cursorByGroup(view, forward) {
  return moveSel(view, (range) => range.empty ? view.moveByGroup(range, forward) : rangeEnd(range, forward));
}
var cursorGroupLeft = (view) => cursorByGroup(view, !ltrAtCursor(view));
var cursorGroupRight = (view) => cursorByGroup(view, ltrAtCursor(view));
var segmenter = typeof Intl != "undefined" && Intl.Segmenter ? /* @__PURE__ */ new Intl.Segmenter(void 0, { granularity: "word" }) : null;
function interestingNode(state, node, bracketProp) {
  if (node.type.prop(bracketProp))
    return true;
  let len = node.to - node.from;
  return len && (len > 2 || /[^\s,.;:]/.test(state.sliceDoc(node.from, node.to))) || node.firstChild;
}
function moveBySyntax(state, start, forward) {
  let pos = syntaxTree(state).resolveInner(start.head);
  let bracketProp = forward ? NodeProp.closedBy : NodeProp.openedBy;
  for (let at2 = start.head; ; ) {
    let next = forward ? pos.childAfter(at2) : pos.childBefore(at2);
    if (!next)
      break;
    if (interestingNode(state, next, bracketProp))
      pos = next;
    else
      at2 = forward ? next.to : next.from;
  }
  let bracket2 = pos.type.prop(bracketProp), match, newPos;
  if (bracket2 && (match = forward ? matchBrackets(state, pos.from, 1) : matchBrackets(state, pos.to, -1)) && match.matched)
    newPos = forward ? match.end.to : match.end.from;
  else
    newPos = forward ? pos.to : pos.from;
  return EditorSelection.cursor(newPos, forward ? -1 : 1);
}
var cursorSyntaxLeft = (view) => moveSel(view, (range) => moveBySyntax(view.state, range, !ltrAtCursor(view)));
var cursorSyntaxRight = (view) => moveSel(view, (range) => moveBySyntax(view.state, range, ltrAtCursor(view)));
function cursorByLine(view, forward) {
  return moveSel(view, (range) => {
    if (!range.empty)
      return rangeEnd(range, forward);
    let moved = view.moveVertically(range, forward);
    return moved.head != range.head ? moved : view.moveToLineBoundary(range, forward);
  });
}
var cursorLineUp = (view) => cursorByLine(view, false);
var cursorLineDown = (view) => cursorByLine(view, true);
function pageInfo(view) {
  let selfScroll = view.scrollDOM.clientHeight < view.scrollDOM.scrollHeight - 2;
  let marginTop = 0, marginBottom = 0, height;
  if (selfScroll) {
    for (let source of view.state.facet(EditorView.scrollMargins)) {
      let margins = source(view);
      if (margins === null || margins === void 0 ? void 0 : margins.top)
        marginTop = Math.max(margins === null || margins === void 0 ? void 0 : margins.top, marginTop);
      if (margins === null || margins === void 0 ? void 0 : margins.bottom)
        marginBottom = Math.max(margins === null || margins === void 0 ? void 0 : margins.bottom, marginBottom);
    }
    height = view.scrollDOM.clientHeight - marginTop - marginBottom;
  } else {
    height = (view.dom.ownerDocument.defaultView || window).innerHeight;
  }
  return {
    marginTop,
    marginBottom,
    selfScroll,
    height: Math.max(view.defaultLineHeight, height - 5)
  };
}
function cursorByPage(view, forward) {
  let page = pageInfo(view);
  let { state } = view, selection = updateSel(state.selection, (range) => {
    return range.empty ? view.moveVertically(range, forward, page.height) : rangeEnd(range, forward);
  });
  if (selection.eq(state.selection))
    return false;
  let effect;
  if (page.selfScroll) {
    let startPos = view.coordsAtPos(state.selection.main.head);
    let scrollRect = view.scrollDOM.getBoundingClientRect();
    let scrollTop = scrollRect.top + page.marginTop, scrollBottom = scrollRect.bottom - page.marginBottom;
    if (startPos && startPos.top > scrollTop && startPos.bottom < scrollBottom)
      effect = EditorView.scrollIntoView(selection.main.head, { y: "start", yMargin: startPos.top - scrollTop });
  }
  view.dispatch(setSel(state, selection), { effects: effect });
  return true;
}
var cursorPageUp = (view) => cursorByPage(view, false);
var cursorPageDown = (view) => cursorByPage(view, true);
function moveByLineBoundary(view, start, forward) {
  let line = view.lineBlockAt(start.head), moved = view.moveToLineBoundary(start, forward);
  if (moved.head == start.head && moved.head != (forward ? line.to : line.from))
    moved = view.moveToLineBoundary(start, forward, false);
  if (!forward && moved.head == line.from && line.length) {
    let space = /^\s*/.exec(view.state.sliceDoc(line.from, Math.min(line.from + 100, line.to)))[0].length;
    if (space && start.head != line.from + space)
      moved = EditorSelection.cursor(line.from + space);
  }
  return moved;
}
var cursorLineBoundaryForward = (view) => moveSel(view, (range) => moveByLineBoundary(view, range, true));
var cursorLineBoundaryBackward = (view) => moveSel(view, (range) => moveByLineBoundary(view, range, false));
var cursorLineBoundaryLeft = (view) => moveSel(view, (range) => moveByLineBoundary(view, range, !ltrAtCursor(view)));
var cursorLineBoundaryRight = (view) => moveSel(view, (range) => moveByLineBoundary(view, range, ltrAtCursor(view)));
var cursorLineStart = (view) => moveSel(view, (range) => EditorSelection.cursor(view.lineBlockAt(range.head).from, 1));
var cursorLineEnd = (view) => moveSel(view, (range) => EditorSelection.cursor(view.lineBlockAt(range.head).to, -1));
function toMatchingBracket(state, dispatch, extend2) {
  let found = false, selection = updateSel(state.selection, (range) => {
    let matching = matchBrackets(state, range.head, -1) || matchBrackets(state, range.head, 1) || range.head > 0 && matchBrackets(state, range.head - 1, 1) || range.head < state.doc.length && matchBrackets(state, range.head + 1, -1);
    if (!matching || !matching.end)
      return range;
    found = true;
    let head = matching.start.from == range.head ? matching.end.to : matching.end.from;
    return extend2 ? EditorSelection.range(range.anchor, head) : EditorSelection.cursor(head);
  });
  if (!found)
    return false;
  dispatch(setSel(state, selection));
  return true;
}
var cursorMatchingBracket = ({ state, dispatch }) => toMatchingBracket(state, dispatch, false);
function extendSel(view, how) {
  let selection = updateSel(view.state.selection, (range) => {
    let head = how(range);
    return EditorSelection.range(range.anchor, head.head, head.goalColumn, head.bidiLevel || void 0);
  });
  if (selection.eq(view.state.selection))
    return false;
  view.dispatch(setSel(view.state, selection));
  return true;
}
function selectByChar(view, forward) {
  return extendSel(view, (range) => view.moveByChar(range, forward));
}
var selectCharLeft = (view) => selectByChar(view, !ltrAtCursor(view));
var selectCharRight = (view) => selectByChar(view, ltrAtCursor(view));
function selectByGroup(view, forward) {
  return extendSel(view, (range) => view.moveByGroup(range, forward));
}
var selectGroupLeft = (view) => selectByGroup(view, !ltrAtCursor(view));
var selectGroupRight = (view) => selectByGroup(view, ltrAtCursor(view));
var selectSyntaxLeft = (view) => extendSel(view, (range) => moveBySyntax(view.state, range, !ltrAtCursor(view)));
var selectSyntaxRight = (view) => extendSel(view, (range) => moveBySyntax(view.state, range, ltrAtCursor(view)));
function selectByLine(view, forward) {
  return extendSel(view, (range) => view.moveVertically(range, forward));
}
var selectLineUp = (view) => selectByLine(view, false);
var selectLineDown = (view) => selectByLine(view, true);
function selectByPage(view, forward) {
  return extendSel(view, (range) => view.moveVertically(range, forward, pageInfo(view).height));
}
var selectPageUp = (view) => selectByPage(view, false);
var selectPageDown = (view) => selectByPage(view, true);
var selectLineBoundaryForward = (view) => extendSel(view, (range) => moveByLineBoundary(view, range, true));
var selectLineBoundaryBackward = (view) => extendSel(view, (range) => moveByLineBoundary(view, range, false));
var selectLineBoundaryLeft = (view) => extendSel(view, (range) => moveByLineBoundary(view, range, !ltrAtCursor(view)));
var selectLineBoundaryRight = (view) => extendSel(view, (range) => moveByLineBoundary(view, range, ltrAtCursor(view)));
var selectLineStart = (view) => extendSel(view, (range) => EditorSelection.cursor(view.lineBlockAt(range.head).from));
var selectLineEnd = (view) => extendSel(view, (range) => EditorSelection.cursor(view.lineBlockAt(range.head).to));
var cursorDocStart = ({ state, dispatch }) => {
  dispatch(setSel(state, { anchor: 0 }));
  return true;
};
var cursorDocEnd = ({ state, dispatch }) => {
  dispatch(setSel(state, { anchor: state.doc.length }));
  return true;
};
var selectDocStart = ({ state, dispatch }) => {
  dispatch(setSel(state, { anchor: state.selection.main.anchor, head: 0 }));
  return true;
};
var selectDocEnd = ({ state, dispatch }) => {
  dispatch(setSel(state, { anchor: state.selection.main.anchor, head: state.doc.length }));
  return true;
};
var selectAll = ({ state, dispatch }) => {
  dispatch(state.update({ selection: { anchor: 0, head: state.doc.length }, userEvent: "select" }));
  return true;
};
var selectLine = ({ state, dispatch }) => {
  let ranges = selectedLineBlocks(state).map(({ from, to }) => EditorSelection.range(from, Math.min(to + 1, state.doc.length)));
  dispatch(state.update({ selection: EditorSelection.create(ranges), userEvent: "select" }));
  return true;
};
var selectParentSyntax = ({ state, dispatch }) => {
  let selection = updateSel(state.selection, (range) => {
    var _a2;
    let stack = syntaxTree(state).resolveStack(range.from, 1);
    for (let cur = stack; cur; cur = cur.next) {
      let { node } = cur;
      if ((node.from < range.from && node.to >= range.to || node.to > range.to && node.from <= range.from) && ((_a2 = node.parent) === null || _a2 === void 0 ? void 0 : _a2.parent))
        return EditorSelection.range(node.to, node.from);
    }
    return range;
  });
  dispatch(setSel(state, selection));
  return true;
};
var simplifySelection = ({ state, dispatch }) => {
  let cur = state.selection, selection = null;
  if (cur.ranges.length > 1)
    selection = EditorSelection.create([cur.main]);
  else if (!cur.main.empty)
    selection = EditorSelection.create([EditorSelection.cursor(cur.main.head)]);
  if (!selection)
    return false;
  dispatch(setSel(state, selection));
  return true;
};
function deleteBy(target, by) {
  if (target.state.readOnly)
    return false;
  let event = "delete.selection", { state } = target;
  let changes = state.changeByRange((range) => {
    let { from, to } = range;
    if (from == to) {
      let towards = by(range);
      if (towards < from) {
        event = "delete.backward";
        towards = skipAtomic(target, towards, false);
      } else if (towards > from) {
        event = "delete.forward";
        towards = skipAtomic(target, towards, true);
      }
      from = Math.min(from, towards);
      to = Math.max(to, towards);
    } else {
      from = skipAtomic(target, from, false);
      to = skipAtomic(target, to, true);
    }
    return from == to ? { range } : { changes: { from, to }, range: EditorSelection.cursor(from, from < range.head ? -1 : 1) };
  });
  if (changes.changes.empty)
    return false;
  target.dispatch(state.update(changes, {
    scrollIntoView: true,
    userEvent: event,
    effects: event == "delete.selection" ? EditorView.announce.of(state.phrase("Selection deleted")) : void 0
  }));
  return true;
}
function skipAtomic(target, pos, forward) {
  if (target instanceof EditorView)
    for (let ranges of target.state.facet(EditorView.atomicRanges).map((f) => f(target)))
      ranges.between(pos, pos, (from, to) => {
        if (from < pos && to > pos)
          pos = forward ? to : from;
      });
  return pos;
}
var deleteByChar = (target, forward, byIndentUnit) => deleteBy(target, (range) => {
  let pos = range.from, { state } = target, line = state.doc.lineAt(pos), before, targetPos;
  if (byIndentUnit && !forward && pos > line.from && pos < line.from + 200 && !/[^ \t]/.test(before = line.text.slice(0, pos - line.from))) {
    if (before[before.length - 1] == "	")
      return pos - 1;
    let col = countColumn(before, state.tabSize), drop = col % getIndentUnit(state) || getIndentUnit(state);
    for (let i = 0; i < drop && before[before.length - 1 - i] == " "; i++)
      pos--;
    targetPos = pos;
  } else {
    targetPos = findClusterBreak(line.text, pos - line.from, forward, forward) + line.from;
    if (targetPos == pos && line.number != (forward ? state.doc.lines : 1))
      targetPos += forward ? 1 : -1;
    else if (!forward && /[\ufe00-\ufe0f]/.test(line.text.slice(targetPos - line.from, pos - line.from)))
      targetPos = findClusterBreak(line.text, targetPos - line.from, false, false) + line.from;
  }
  return targetPos;
});
var deleteCharBackward = (view) => deleteByChar(view, false, true);
var deleteCharForward = (view) => deleteByChar(view, true, false);
var deleteByGroup = (target, forward) => deleteBy(target, (range) => {
  let pos = range.head, { state } = target, line = state.doc.lineAt(pos);
  let categorize = state.charCategorizer(pos);
  for (let cat = null; ; ) {
    if (pos == (forward ? line.to : line.from)) {
      if (pos == range.head && line.number != (forward ? state.doc.lines : 1))
        pos += forward ? 1 : -1;
      break;
    }
    let next = findClusterBreak(line.text, pos - line.from, forward) + line.from;
    let nextChar = line.text.slice(Math.min(pos, next) - line.from, Math.max(pos, next) - line.from);
    let nextCat = categorize(nextChar);
    if (cat != null && nextCat != cat)
      break;
    if (nextChar != " " || pos != range.head)
      cat = nextCat;
    pos = next;
  }
  return pos;
});
var deleteGroupBackward = (target) => deleteByGroup(target, false);
var deleteGroupForward = (target) => deleteByGroup(target, true);
var deleteToLineEnd = (view) => deleteBy(view, (range) => {
  let lineEnd = view.lineBlockAt(range.head).to;
  return range.head < lineEnd ? lineEnd : Math.min(view.state.doc.length, range.head + 1);
});
var deleteLineBoundaryBackward = (view) => deleteBy(view, (range) => {
  let lineStart = view.moveToLineBoundary(range, false).head;
  return range.head > lineStart ? lineStart : Math.max(0, range.head - 1);
});
var deleteLineBoundaryForward = (view) => deleteBy(view, (range) => {
  let lineStart = view.moveToLineBoundary(range, true).head;
  return range.head < lineStart ? lineStart : Math.min(view.state.doc.length, range.head + 1);
});
var splitLine = ({ state, dispatch }) => {
  if (state.readOnly)
    return false;
  let changes = state.changeByRange((range) => {
    return {
      changes: { from: range.from, to: range.to, insert: Text.of(["", ""]) },
      range: EditorSelection.cursor(range.from)
    };
  });
  dispatch(state.update(changes, { scrollIntoView: true, userEvent: "input" }));
  return true;
};
var transposeChars = ({ state, dispatch }) => {
  if (state.readOnly)
    return false;
  let changes = state.changeByRange((range) => {
    if (!range.empty || range.from == 0 || range.from == state.doc.length)
      return { range };
    let pos = range.from, line = state.doc.lineAt(pos);
    let from = pos == line.from ? pos - 1 : findClusterBreak(line.text, pos - line.from, false) + line.from;
    let to = pos == line.to ? pos + 1 : findClusterBreak(line.text, pos - line.from, true) + line.from;
    return {
      changes: { from, to, insert: state.doc.slice(pos, to).append(state.doc.slice(from, pos)) },
      range: EditorSelection.cursor(to)
    };
  });
  if (changes.changes.empty)
    return false;
  dispatch(state.update(changes, { scrollIntoView: true, userEvent: "move.character" }));
  return true;
};
function selectedLineBlocks(state) {
  let blocks = [], upto = -1;
  for (let range of state.selection.ranges) {
    let startLine = state.doc.lineAt(range.from), endLine = state.doc.lineAt(range.to);
    if (!range.empty && range.to == endLine.from)
      endLine = state.doc.lineAt(range.to - 1);
    if (upto >= startLine.number) {
      let prev = blocks[blocks.length - 1];
      prev.to = endLine.to;
      prev.ranges.push(range);
    } else {
      blocks.push({ from: startLine.from, to: endLine.to, ranges: [range] });
    }
    upto = endLine.number + 1;
  }
  return blocks;
}
function moveLine(state, dispatch, forward) {
  if (state.readOnly)
    return false;
  let changes = [], ranges = [];
  for (let block of selectedLineBlocks(state)) {
    if (forward ? block.to == state.doc.length : block.from == 0)
      continue;
    let nextLine = state.doc.lineAt(forward ? block.to + 1 : block.from - 1);
    let size = nextLine.length + 1;
    if (forward) {
      changes.push({ from: block.to, to: nextLine.to }, { from: block.from, insert: nextLine.text + state.lineBreak });
      for (let r of block.ranges)
        ranges.push(EditorSelection.range(Math.min(state.doc.length, r.anchor + size), Math.min(state.doc.length, r.head + size)));
    } else {
      changes.push({ from: nextLine.from, to: block.from }, { from: block.to, insert: state.lineBreak + nextLine.text });
      for (let r of block.ranges)
        ranges.push(EditorSelection.range(r.anchor - size, r.head - size));
    }
  }
  if (!changes.length)
    return false;
  dispatch(state.update({
    changes,
    scrollIntoView: true,
    selection: EditorSelection.create(ranges, state.selection.mainIndex),
    userEvent: "move.line"
  }));
  return true;
}
var moveLineUp = ({ state, dispatch }) => moveLine(state, dispatch, false);
var moveLineDown = ({ state, dispatch }) => moveLine(state, dispatch, true);
function copyLine(state, dispatch, forward) {
  if (state.readOnly)
    return false;
  let changes = [];
  for (let block of selectedLineBlocks(state)) {
    if (forward)
      changes.push({ from: block.from, insert: state.doc.slice(block.from, block.to) + state.lineBreak });
    else
      changes.push({ from: block.to, insert: state.lineBreak + state.doc.slice(block.from, block.to) });
  }
  dispatch(state.update({ changes, scrollIntoView: true, userEvent: "input.copyline" }));
  return true;
}
var copyLineUp = ({ state, dispatch }) => copyLine(state, dispatch, false);
var copyLineDown = ({ state, dispatch }) => copyLine(state, dispatch, true);
var deleteLine = (view) => {
  if (view.state.readOnly)
    return false;
  let { state } = view, changes = state.changes(selectedLineBlocks(state).map(({ from, to }) => {
    if (from > 0)
      from--;
    else if (to < state.doc.length)
      to++;
    return { from, to };
  }));
  let selection = updateSel(state.selection, (range) => {
    let dist2 = void 0;
    if (view.lineWrapping) {
      let block = view.lineBlockAt(range.head), pos = view.coordsAtPos(range.head, range.assoc || 1);
      if (pos)
        dist2 = block.bottom + view.documentTop - pos.bottom + view.defaultLineHeight / 2;
    }
    return view.moveVertically(range, true, dist2);
  }).map(changes);
  view.dispatch({ changes, selection, scrollIntoView: true, userEvent: "delete.line" });
  return true;
};
function isBetweenBrackets(state, pos) {
  if (/\(\)|\[\]|\{\}/.test(state.sliceDoc(pos - 1, pos + 1)))
    return { from: pos, to: pos };
  let context = syntaxTree(state).resolveInner(pos);
  let before = context.childBefore(pos), after = context.childAfter(pos), closedBy;
  if (before && after && before.to <= pos && after.from >= pos && (closedBy = before.type.prop(NodeProp.closedBy)) && closedBy.indexOf(after.name) > -1 && state.doc.lineAt(before.to).from == state.doc.lineAt(after.from).from && !/\S/.test(state.sliceDoc(before.to, after.from)))
    return { from: before.to, to: after.from };
  return null;
}
var insertNewlineAndIndent = /* @__PURE__ */ newlineAndIndent(false);
var insertBlankLine = /* @__PURE__ */ newlineAndIndent(true);
function newlineAndIndent(atEof) {
  return ({ state, dispatch }) => {
    if (state.readOnly)
      return false;
    let changes = state.changeByRange((range) => {
      let { from, to } = range, line = state.doc.lineAt(from);
      let explode = !atEof && from == to && isBetweenBrackets(state, from);
      if (atEof)
        from = to = (to <= line.to ? line : state.doc.lineAt(to)).to;
      let cx = new IndentContext(state, { simulateBreak: from, simulateDoubleBreak: !!explode });
      let indent = getIndentation(cx, from);
      if (indent == null)
        indent = countColumn(/^\s*/.exec(state.doc.lineAt(from).text)[0], state.tabSize);
      while (to < line.to && /\s/.test(line.text[to - line.from]))
        to++;
      if (explode)
        ({ from, to } = explode);
      else if (from > line.from && from < line.from + 100 && !/\S/.test(line.text.slice(0, from)))
        from = line.from;
      let insert2 = ["", indentString(state, indent)];
      if (explode)
        insert2.push(indentString(state, cx.lineIndent(line.from, -1)));
      return {
        changes: { from, to, insert: Text.of(insert2) },
        range: EditorSelection.cursor(from + 1 + insert2[1].length)
      };
    });
    dispatch(state.update(changes, { scrollIntoView: true, userEvent: "input" }));
    return true;
  };
}
function changeBySelectedLine(state, f) {
  let atLine = -1;
  return state.changeByRange((range) => {
    let changes = [];
    for (let pos = range.from; pos <= range.to; ) {
      let line = state.doc.lineAt(pos);
      if (line.number > atLine && (range.empty || range.to > line.from)) {
        f(line, changes, range);
        atLine = line.number;
      }
      pos = line.to + 1;
    }
    let changeSet = state.changes(changes);
    return {
      changes,
      range: EditorSelection.range(changeSet.mapPos(range.anchor, 1), changeSet.mapPos(range.head, 1))
    };
  });
}
var indentSelection = ({ state, dispatch }) => {
  if (state.readOnly)
    return false;
  let updated = /* @__PURE__ */ Object.create(null);
  let context = new IndentContext(state, { overrideIndentation: (start) => {
    let found = updated[start];
    return found == null ? -1 : found;
  } });
  let changes = changeBySelectedLine(state, (line, changes2, range) => {
    let indent = getIndentation(context, line.from);
    if (indent == null)
      return;
    if (!/\S/.test(line.text))
      indent = 0;
    let cur = /^\s*/.exec(line.text)[0];
    let norm = indentString(state, indent);
    if (cur != norm || range.from < line.from + cur.length) {
      updated[line.from] = indent;
      changes2.push({ from: line.from, to: line.from + cur.length, insert: norm });
    }
  });
  if (!changes.changes.empty)
    dispatch(state.update(changes, { userEvent: "indent" }));
  return true;
};
var indentMore = ({ state, dispatch }) => {
  if (state.readOnly)
    return false;
  dispatch(state.update(changeBySelectedLine(state, (line, changes) => {
    changes.push({ from: line.from, insert: state.facet(indentUnit) });
  }), { userEvent: "input.indent" }));
  return true;
};
var indentLess = ({ state, dispatch }) => {
  if (state.readOnly)
    return false;
  dispatch(state.update(changeBySelectedLine(state, (line, changes) => {
    let space = /^\s*/.exec(line.text)[0];
    if (!space)
      return;
    let col = countColumn(space, state.tabSize), keep = 0;
    let insert2 = indentString(state, Math.max(0, col - getIndentUnit(state)));
    while (keep < space.length && keep < insert2.length && space.charCodeAt(keep) == insert2.charCodeAt(keep))
      keep++;
    changes.push({ from: line.from + keep, to: line.from + space.length, insert: insert2.slice(keep) });
  }), { userEvent: "delete.dedent" }));
  return true;
};
var emacsStyleKeymap = [
  { key: "Ctrl-b", run: cursorCharLeft, shift: selectCharLeft, preventDefault: true },
  { key: "Ctrl-f", run: cursorCharRight, shift: selectCharRight },
  { key: "Ctrl-p", run: cursorLineUp, shift: selectLineUp },
  { key: "Ctrl-n", run: cursorLineDown, shift: selectLineDown },
  { key: "Ctrl-a", run: cursorLineStart, shift: selectLineStart },
  { key: "Ctrl-e", run: cursorLineEnd, shift: selectLineEnd },
  { key: "Ctrl-d", run: deleteCharForward },
  { key: "Ctrl-h", run: deleteCharBackward },
  { key: "Ctrl-k", run: deleteToLineEnd },
  { key: "Ctrl-Alt-h", run: deleteGroupBackward },
  { key: "Ctrl-o", run: splitLine },
  { key: "Ctrl-t", run: transposeChars },
  { key: "Ctrl-v", run: cursorPageDown }
];
var standardKeymap = /* @__PURE__ */ [
  { key: "ArrowLeft", run: cursorCharLeft, shift: selectCharLeft, preventDefault: true },
  { key: "Mod-ArrowLeft", mac: "Alt-ArrowLeft", run: cursorGroupLeft, shift: selectGroupLeft, preventDefault: true },
  { mac: "Cmd-ArrowLeft", run: cursorLineBoundaryLeft, shift: selectLineBoundaryLeft, preventDefault: true },
  { key: "ArrowRight", run: cursorCharRight, shift: selectCharRight, preventDefault: true },
  { key: "Mod-ArrowRight", mac: "Alt-ArrowRight", run: cursorGroupRight, shift: selectGroupRight, preventDefault: true },
  { mac: "Cmd-ArrowRight", run: cursorLineBoundaryRight, shift: selectLineBoundaryRight, preventDefault: true },
  { key: "ArrowUp", run: cursorLineUp, shift: selectLineUp, preventDefault: true },
  { mac: "Cmd-ArrowUp", run: cursorDocStart, shift: selectDocStart },
  { mac: "Ctrl-ArrowUp", run: cursorPageUp, shift: selectPageUp },
  { key: "ArrowDown", run: cursorLineDown, shift: selectLineDown, preventDefault: true },
  { mac: "Cmd-ArrowDown", run: cursorDocEnd, shift: selectDocEnd },
  { mac: "Ctrl-ArrowDown", run: cursorPageDown, shift: selectPageDown },
  { key: "PageUp", run: cursorPageUp, shift: selectPageUp },
  { key: "PageDown", run: cursorPageDown, shift: selectPageDown },
  { key: "Home", run: cursorLineBoundaryBackward, shift: selectLineBoundaryBackward, preventDefault: true },
  { key: "Mod-Home", run: cursorDocStart, shift: selectDocStart },
  { key: "End", run: cursorLineBoundaryForward, shift: selectLineBoundaryForward, preventDefault: true },
  { key: "Mod-End", run: cursorDocEnd, shift: selectDocEnd },
  { key: "Enter", run: insertNewlineAndIndent },
  { key: "Mod-a", run: selectAll },
  { key: "Backspace", run: deleteCharBackward, shift: deleteCharBackward },
  { key: "Delete", run: deleteCharForward },
  { key: "Mod-Backspace", mac: "Alt-Backspace", run: deleteGroupBackward },
  { key: "Mod-Delete", mac: "Alt-Delete", run: deleteGroupForward },
  { mac: "Mod-Backspace", run: deleteLineBoundaryBackward },
  { mac: "Mod-Delete", run: deleteLineBoundaryForward }
].concat(/* @__PURE__ */ emacsStyleKeymap.map((b) => ({ mac: b.key, run: b.run, shift: b.shift })));
var defaultKeymap = /* @__PURE__ */ [
  { key: "Alt-ArrowLeft", mac: "Ctrl-ArrowLeft", run: cursorSyntaxLeft, shift: selectSyntaxLeft },
  { key: "Alt-ArrowRight", mac: "Ctrl-ArrowRight", run: cursorSyntaxRight, shift: selectSyntaxRight },
  { key: "Alt-ArrowUp", run: moveLineUp },
  { key: "Shift-Alt-ArrowUp", run: copyLineUp },
  { key: "Alt-ArrowDown", run: moveLineDown },
  { key: "Shift-Alt-ArrowDown", run: copyLineDown },
  { key: "Escape", run: simplifySelection },
  { key: "Mod-Enter", run: insertBlankLine },
  { key: "Alt-l", mac: "Ctrl-l", run: selectLine },
  { key: "Mod-i", run: selectParentSyntax, preventDefault: true },
  { key: "Mod-[", run: indentLess },
  { key: "Mod-]", run: indentMore },
  { key: "Mod-Alt-\\", run: indentSelection },
  { key: "Shift-Mod-k", run: deleteLine },
  { key: "Shift-Mod-\\", run: cursorMatchingBracket },
  { key: "Mod-/", run: toggleComment },
  { key: "Alt-A", run: toggleBlockComment }
].concat(standardKeymap);

// src/panes/editor/doc.ts
var RECENT = 400;
var ChangeLog = class {
  version_ = 0;
  len;
  /** Change sets of the recent versions: recent[i] maps version (base + i) to (base + i + 1). */
  recent = [];
  /** For each recent change, the widget's own write it was, if any (ED8: such a write keeps its anchor). */
  recentOwn = [];
  base = 0;
  /** For each retained version: its reference count and the change set composed from it to now. */
  refs = /* @__PURE__ */ new Map();
  constructor(docLength) {
    this.len = docLength;
  }
  get version() {
    return this.version_;
  }
  /** The document's length now. */
  get length() {
    return this.len;
  }
  /** Record one document change (a CodeMirror transaction's `changes`); returns the new version. */
  push(cs, own = null) {
    if (cs.empty) return this.version_;
    if (cs.length !== this.len) throw new Error(`change set for a ${cs.length}-unit document, the document has ${this.len}`);
    this.len = cs.newLength;
    this.version_ += 1;
    this.recent.push(cs);
    this.recentOwn.push(own);
    if (this.recent.length > RECENT) {
      this.recent.shift();
      this.recentOwn.shift();
      this.base += 1;
    }
    for (const r of this.refs.values()) r.cs = r.cs.compose(cs);
    return this.version_;
  }
  /** The recent changes after version `v`, oldest first, or null when `v` is outside the recent log. */
  stepsFrom(v) {
    if (v > this.version_ || v < this.base) return null;
    const out = [];
    for (let i = v - this.base; i < this.recent.length; i++) {
      const cs = this.recent[i];
      if (cs === void 0) return null;
      out.push({ cs, own: this.recentOwn[i] ?? null });
    }
    return out;
  }
  /** Keep version `v` mappable until release(v) (the committed version, a shown result, an open anchor). */
  retain(v) {
    const r = this.refs.get(v);
    if (r !== void 0) {
      r.n += 1;
      return true;
    }
    const cs = this.composedFrom(v);
    if (cs === null) return false;
    this.refs.set(v, { n: 1, cs });
    return true;
  }
  release(v) {
    const r = this.refs.get(v);
    if (r === void 0) return;
    r.n -= 1;
    if (r.n <= 0) this.refs.delete(v);
  }
  /** The changes from version `v` to now, or null when `v` is unknown (future, or older than the log and not
   *  retained). */
  composedFrom(v) {
    if (v === this.version_) return ChangeSet.empty(this.len);
    const r = this.refs.get(v);
    if (r !== void 0) return r.cs;
    if (v > this.version_ || v < this.base) return null;
    let cs = null;
    for (let i = v - this.base; i < this.recent.length; i++) {
      const c = this.recent[i];
      if (c === void 0) return null;
      cs = cs === null ? c : cs.compose(c);
    }
    return cs;
  }
  /** A span of version `v` grown through every later change (insertions at its edges included), never void: where a
   *  program's text is now, for finding it under the cursor or committing it after edits (ED9). Null only when `v`
   *  is not mappable. */
  mapGrow(v, s2) {
    const cs = this.composedFrom(v);
    if (cs === null || s2.from < 0 || s2.to < s2.from || s2.to > cs.length) return null;
    return { from: cs.mapPos(s2.from, -1), to: cs.mapPos(s2.to, 1) };
  }
  /** A span of version `v` in today's document, or null (void) when a later change touched it or `v` is not
   *  mappable. A void span is hidden, never guessed (P5 §5.4). */
  mapSpan(v, s2) {
    const cs = this.composedFrom(v);
    if (cs === null) return null;
    if (s2.from < 0 || s2.to < s2.from || s2.to > cs.length) return null;
    if (cs.touchesRange(s2.from, s2.to) !== false) return null;
    return { from: cs.mapPos(s2.from, 1), to: cs.mapPos(s2.to, -1) };
  }
};
function mapAnchor(log, v, s2) {
  const steps = log.stepsFrom(v);
  if (steps === null) return log.mapSpan(v, s2);
  if (s2.from < 0 || s2.to < s2.from || s2.to > (steps[0]?.cs.length ?? log.length)) return null;
  let cur = s2;
  for (const { cs, own } of steps) {
    if (own !== null && own.from === cur.from) {
      cur = { from: cur.from, to: cur.from + own.len };
      continue;
    }
    if (cs.touchesRange(cur.from, cur.to) !== false) return null;
    cur = { from: cs.mapPos(cur.from, 1), to: cs.mapPos(cur.to, -1) };
  }
  return cur;
}
function editChanges(cs) {
  const out = [];
  cs.iterChanges((fromA, toA, _fromB, _toB, inserted) => out.push({ from: fromA, to: toA, insert: inserted.toString() }));
  return out;
}
var EditSender = class {
  constructor(doc2, send, frame) {
    this.doc = doc2;
    this.send = send;
    this.frame = frame;
  }
  pending = null;
  sentFull = false;
  frameAsked = false;
  sentVersion = -1;
  stopped = false;
  /** No more sends (the editor is gone). */
  stop() {
    this.stopped = true;
  }
  /** The document as it is now, and its change since the last call (null for the first). */
  changed(text, version, cs) {
    if (this.stopped) return;
    if (cs !== null && this.sentFull) this.pending = this.pending === null ? cs : this.pending.compose(cs);
    this.latest = { text, version };
    if (this.frameAsked) return;
    this.frameAsked = true;
    this.frame(() => {
      this.frameAsked = false;
      this.flush();
    });
  }
  latest = null;
  /** Send the whole text again at the next frame (UI20: a new take's language service has no base for changes; a
   *  full text at any version restarts the document there, P5 §4.2). */
  restart() {
    this.sentFull = false;
    this.sentVersion = -1;
    this.pending = null;
    if (this.latest !== null) this.changed(this.latest.text, this.latest.version, null);
  }
  /** Send what is pending now (before a commit, so the commit's version has reached the engine). */
  flush() {
    if (this.stopped) return;
    const l = this.latest;
    if (l === null || l.version === this.sentVersion) return;
    if (!this.sentFull) {
      this.send({ doc: this.doc, version: l.version, text: l.text.toString() });
      this.sentFull = true;
    } else if (this.pending !== null) {
      this.send({ doc: this.doc, version: l.version, changes: editChanges(this.pending) });
    }
    this.pending = null;
    this.sentVersion = l.version;
  }
};

// src/panes/editor/widgets.ts
var ownWrite = Annotation.define();
var setAnchors = StateEffect.define();
var anchorsField = StateField.define({
  create: () => [],
  update(list, tr) {
    for (const e of tr.effects) if (e.is(setAnchors)) list = e.value;
    if (!tr.docChanged) return list;
    const own = tr.annotation(ownWrite);
    return list.map((t2) => {
      if (own !== void 0 && own.from === t2.from) return { ...t2, to: t2.from + own.len };
      if (!t2.ok) return { ...t2, from: tr.changes.mapPos(t2.from, 1), to: tr.changes.mapPos(t2.to, -1) };
      if (tr.changes.touchesRange(t2.from, t2.to) !== false) return { ...t2, ok: false, from: tr.changes.mapPos(t2.from, 1), to: tr.changes.mapPos(t2.to, -1) };
      return { ...t2, from: tr.changes.mapPos(t2.from, 1), to: tr.changes.mapPos(t2.to, -1) };
    });
  }
});
var TAP_SLOP = 8;
var locked = (a) => a.cls === "slot.pattern" || a.kind === "pattern_name";
var keyOf = (a) => `${a.kind}|${a.binding.kind}|${a.binding.k ?? ""}|${a.ctx ?? ""}`;
var HEX = "0123456789abcdefABCDEF";
function isHexColour(v) {
  return typeof v === "string" && v.length === 7 && v.startsWith("#") && [...v.slice(1)].every((c) => HEX.includes(c));
}
var Chip = class _Chip extends WidgetType {
  constructor(t2, w) {
    super();
    this.t = t2;
    this.w = w;
  }
  eq(o) {
    return o instanceof _Chip && o.t.ok === this.t.ok && o.t.from === this.t.from && o.t.ver === this.t.ver && JSON.stringify(o.t.a) === JSON.stringify(this.t.a);
  }
  toDOM() {
    this.w.stats.chipsBuilt += 1;
    const a = this.t.a;
    const el5 = document.createElement("span");
    el5.className = `w w-${a.kind}${a.binding.kind === "slot" ? " w-slot" : ""}${locked(a) ? " w-locked" : ""}${this.t.ok ? "" : " stale"}`;
    el5.dataset["anchor"] = a.id;
    if (a.kind === "colour") {
      const i = document.createElement("i");
      if (isHexColour(a.value)) i.style.background = a.value;
      el5.append(i);
    } else if (a.kind === "level" && typeof a.value === "number") {
      const i = document.createElement("i");
      i.style.width = `${Math.round(Math.min(1, Math.max(0, a.value)) * 100)}%`;
      el5.append(i);
    } else el5.textContent = a.kind === "fraction" ? "\u215F" : a.kind === "tempo" ? "\u2669" : "\xB1";
    el5.title = locked(a) ? `slot ${a.binding.k ?? "?"}: written by the pattern switcher` : a.binding.kind === "slot" ? `slot ${a.binding.k ?? "?"} (${a.binding.name ?? ""}): a live slot` : a.binding.kind === "tempo" ? "@music BPM (live)" : `${a.kind}: a new program at commit`;
    const from = this.t.from;
    const key = keyOf(a);
    el5.addEventListener("pointerdown", (e) => {
      if (locked(a) || !this.t.ok || e.button !== 0) return;
      if (this.w.sheet !== null) {
        this.w.tapToSheet(e, key, from);
        return;
      }
      e.preventDefault();
      if (a.kind === "colour" || a.kind === "pattern_name") this.w.openPopover(key, from);
      else this.w.startScrub(e, key, from);
    });
    return el5;
  }
  ignoreEvent() {
    return true;
  }
};
var Widgets = class {
  constructor(doc2, widgetEdit) {
    this.doc = doc2;
    this.widgetEdit = widgetEdit;
  }
  stats = { chipsBuilt: 0, applied: 0, dropped: 0, requests: 0 };
  view = null;
  gesture = null;
  pop = null;
  offPage = [];
  /** Touch mode (ED10, panes/editor/touch.ts): set, a chip tap opens the widget sheet instead of the popover or a
   *  chip drag. */
  sheet = null;
  attach(view) {
    this.view = view;
    const onKey = (e) => {
      if (e.key === "Escape" && this.pop !== null) this.closePopover();
    };
    const onDown = (e) => {
      const p = this.pop;
      if (p !== null && e.target instanceof Node && !p.el.contains(e.target) && !(e.target instanceof Element && e.target.closest(".w") !== null)) this.closePopover();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onDown, true);
    this.offPage.push(() => window.removeEventListener("keydown", onKey), () => window.removeEventListener("pointerdown", onDown, true));
  }
  destroy() {
    this.endNow();
    this.closePopover();
    for (const f of this.offPage) f();
    this.view = null;
  }
  extensions() {
    const deco = EditorView.decorations.compute([anchorsField], (s2) => {
      const list = [...s2.field(anchorsField)].sort((x, y) => x.from - y.from);
      return Decoration.set(
        list.map((t2) => {
          const before = t2.a.kind === "colour";
          return Decoration.widget({ widget: new Chip(t2, this), side: before ? -1 : 1 }).range(before ? t2.from : t2.to);
        }),
        true
      );
    });
    const endFirst = () => {
      this.endNow();
      return false;
    };
    return [
      anchorsField,
      deco,
      Prec.highest(keymap.of([
        { key: "Mod-z", run: endFirst },
        { key: "Mod-y", run: endFirst },
        { key: "Shift-Mod-z", run: endFirst }
      ])),
      EditorView.updateListener.of((u) => {
        const g = this.gesture;
        for (const tr of u.transactions) {
          if (!tr.docChanged) continue;
          const own = tr.annotation(ownWrite);
          const p = this.pop;
          if (p !== null && !(own !== void 0 && own.from === p.from)) p.from = tr.changes.mapPos(p.from, 1);
          if (g === null || g.done) continue;
          if (own !== void 0 && own.from === g.from) {
            g.to = g.from + own.len;
            continue;
          }
          if (!g.voided && tr.changes.touchesRange(g.from, g.to) !== false) {
            g.from = tr.changes.mapPos(g.from, 1);
            g.to = tr.changes.mapPos(g.to, -1);
            g.voided = true;
            this.later(() => this.voidGesture(g));
            continue;
          }
          g.from = tr.changes.mapPos(g.from, 1);
          g.to = tr.changes.mapPos(g.to, -1);
        }
      })
    ];
  }
  /** The anchors of a lang result, already mapped to now. An open popover whose anchor is gone closes (ending its
   *  gesture, which keeps its own span and so still ends as one undo entry). */
  setAnchors(list) {
    this.view?.dispatch({ effects: setAnchors.of(list) });
    if (this.pop !== null && this.tracked(this.pop.key, this.pop.from) === void 0) this.closePopover();
  }
  tracked(key, from) {
    return this.view?.state.field(anchorsField).find((t2) => keyOf(t2.a) === key && t2.from === from);
  }
  /** Touch mode: the sheet opens on the release of a press that moved less than TAP_SLOP px (a scroll starting on a
   *  chip opens nothing; pointercancel, as the browser takes the gesture for a scroll, opens nothing). */
  tapToSheet(e, key, from) {
    const x0 = e.clientX;
    const y0 = e.clientY;
    let far = false;
    const move = (m) => {
      if (Math.hypot(m.clientX - x0, m.clientY - y0) > TAP_SLOP) far = true;
    };
    capturePointer(e, { move, up: () => {
      if (!far) this.sheet?.(key, from);
    }, cancel: () => void 0 });
  }
  /** The popover: one input element outside the content DOM, kept for as long as it is open. */
  openPopover(key, from) {
    this.closePopover();
    const v = this.view;
    const t2 = this.tracked(key, from);
    if (v === null || t2 === void 0 || locked(t2.a)) return null;
    const a = t2.a;
    const el5 = document.createElement("div");
    el5.className = "w-pop";
    const head = document.createElement("div");
    head.className = "w-pop-head";
    head.textContent = `${a.ctx ?? a.kind} \xB7 ${a.kind}${a.unit ? ` (${a.unit})` : ""} \xB7 ${a.binding.kind === "literal" ? "at commit" : "live"}`;
    const input = document.createElement("input");
    const numeric = a.kind !== "colour" && a.kind !== "pattern_name";
    input.type = a.kind === "colour" ? isHexColour(a.value) ? "color" : "text" : a.kind === "level" ? "range" : numeric ? "number" : "text";
    if (a.range !== void 0) {
      input.min = String(a.range.lo);
      input.max = String(a.range.hi);
      input.step = String(a.range.inc);
    } else if (a.kind === "level") {
      input.min = "0";
      input.max = "1";
      input.step = "0.01";
    }
    input.value = String(a.value);
    input.addEventListener("input", () => {
      const p = this.pop;
      if (p === null) return;
      if (!numeric) {
        void this.input(p.key, p.from, input.value);
        return;
      }
      if (input.value.trim() === "") return;
      const n = Number(input.value);
      if (Number.isFinite(n)) void this.input(p.key, p.from, n);
    });
    input.addEventListener("change", () => this.end());
    if (input.type === "range") captureRange(input, () => this.view?.focus());
    const close = document.createElement("button");
    close.textContent = "\xD7";
    close.onclick = () => this.closePopover();
    el5.append(head, input, close);
    document.body.append(el5);
    const c = v.coordsAtPos(from);
    if (c !== null) {
      el5.style.left = `${c.left + window.scrollX}px`;
      el5.style.top = `${c.bottom + window.scrollY + 6}px`;
    }
    this.pop = { el: el5, input, key, from };
    return input;
  }
  closePopover() {
    if (this.gesture !== null) this.end();
    this.pop?.el.remove();
    this.pop = null;
  }
  get popoverInput() {
    return this.pop?.input ?? null;
  }
  /** The chip drag: a sideways drag changes a level / number by its increment (window listeners: the chip may be
   *  rebuilt meanwhile; the gesture keeps its own span, so typing elsewhere does not stop it); a click without
   *  movement opens the popover. */
  startScrub(e, key, from) {
    const t2 = this.tracked(key, from);
    if (t2 === void 0 || typeof t2.a.value !== "number") return;
    const g = this.begin(t2);
    if (g === null) return;
    const x0 = e.clientX;
    const v0 = t2.a.value;
    const r = t2.a.range ?? (t2.a.kind === "level" ? { lo: 0, hi: 1, inc: 0.01 } : { lo: 0, hi: 1e3, inc: 1 });
    let moved = false;
    const move = (m) => {
      const dx = m.clientX - x0;
      if (Math.abs(dx) > 3) moved = true;
      if (moved) void this.pump(g, Math.min(r.hi, Math.max(r.lo, v0 + Math.round(dx / 4) * r.inc)));
    };
    capturePointer(e, {
      move,
      up: () => {
        this.end();
        if (!moved) this.openPopover(key, g.from);
      },
      cancel: () => this.end()
    });
  }
  /** A new value from the popover. */
  async input(key, from, value) {
    let g = this.gesture;
    if (g === null || g.ended || g.key !== key || g.from !== from) {
      const t2 = this.tracked(key, from);
      if (t2 === void 0 || !t2.ok) {
        this.stats.dropped += 1;
        return;
      }
      g = this.begin(t2);
      if (g === null) return;
    }
    return this.pump(g, value);
  }
  /** A new gesture on an anchor. An older gesture still in flight is ended first and its late answer dropped, so
   *  only one request is ever in flight and the new gesture's original is the literal as it now stands. */
  begin(t2) {
    const v = this.view;
    if (v === null || !t2.ok) return null;
    if (this.gesture !== null) this.endNow();
    const g = {
      key: keyOf(t2.a),
      ver: t2.ver,
      anchorId: t2.a.id,
      from: t2.from,
      to: t2.to,
      original: v.state.sliceDoc(t2.from, t2.to),
      inFlight: false,
      pending: null,
      ended: false,
      cancelled: false,
      voided: false,
      done: false
    };
    this.gesture = g;
    return g;
  }
  async pump(g, value) {
    if (g.done || g.cancelled || g.voided) {
      this.stats.dropped += 1;
      return;
    }
    if (g.inFlight) {
      g.pending = value;
      return;
    }
    g.inFlight = true;
    this.stats.requests += 1;
    const r = await this.widgetEdit({ doc: this.doc, version: g.ver, anchor: g.anchorId, value });
    g.inFlight = false;
    const v = this.view;
    if ("insert" in r && !g.done && !g.cancelled && !g.voided && v !== null) {
      if (v.state.sliceDoc(g.from, g.to) !== r.insert) {
        v.dispatch({
          changes: { from: g.from, to: g.to, insert: r.insert },
          annotations: [Transaction.addToHistory.of(false), ownWrite.of({ from: g.from, len: r.insert.length })]
        });
      }
      this.stats.applied += 1;
    } else this.stats.dropped += 1;
    if (g.pending !== null && !g.cancelled && !g.voided) {
      const next = g.pending;
      g.pending = null;
      return this.pump(g, next);
    }
    g.pending = null;
    if (g.ended) this.later(() => this.finish(g));
  }
  /** End the gesture (release, popover change or close): it finishes once its request is answered. */
  end() {
    const g = this.gesture;
    if (g === null) return;
    g.ended = true;
    if (!g.inFlight && g.pending === null) this.later(() => this.finish(g));
  }
  /** End now (undo, a new gesture, destroy): drop what is in flight and finish with the literal as it stands. */
  endNow() {
    const g = this.gesture;
    if (g === null) return;
    g.ended = true;
    g.cancelled = true;
    g.pending = null;
    if (g.voided) this.voidGesture(g);
    else this.finish(g);
  }
  /** Runs `f` now, or after an IME composition ends (P5 §4.2: no writes into a composition). */
  later(f) {
    const v = this.view;
    if (v !== null && v.composing) {
      setTimeout(() => this.later(f), 30);
      return;
    }
    f();
  }
  /** One undo entry: the literal back to its original text outside the history, then the final text inside it,
   *  keeping the selection where it was. */
  finish(g) {
    if (g.done) return;
    g.done = true;
    if (this.gesture === g) this.gesture = null;
    if (g.voided) return;
    const v = this.view;
    if (v === null) return;
    const fin = v.state.sliceDoc(g.from, g.to);
    if (fin !== g.original) this.recordAsOne(v, g.from, g.to, g.original, fin);
  }
  /** The literal was touched mid-gesture (typing inside it): further writes drop; the net change since the gesture
   *  began (interim writes and the typing) becomes one history entry, so one undo reaches the original. */
  voidGesture(g) {
    if (g.done) return;
    g.done = true;
    if (this.gesture === g) this.gesture = null;
    const v = this.view;
    if (v === null) return;
    const now = v.state.sliceDoc(g.from, g.to);
    if (now !== g.original) this.recordAsOne(v, g.from, g.to, g.original, now);
  }
  recordAsOne(v, from, to, original, text) {
    const sel = v.state.selection.main;
    const inside2 = (p) => p >= from && p <= to ? Math.min(from + (p - from), from + text.length) : p;
    v.dispatch({
      changes: { from, to, insert: original },
      annotations: [Transaction.addToHistory.of(false), ownWrite.of({ from, len: original.length })]
    });
    v.dispatch({
      changes: { from, to: from + original.length, insert: text },
      userEvent: "input.widget",
      annotations: [isolateHistory.of("full"), ownWrite.of({ from, len: text.length })]
    });
    if (sel.from >= from && sel.to <= to) v.dispatch({ selection: { anchor: inside2(sel.anchor), head: inside2(sel.head) }, annotations: [Transaction.addToHistory.of(false)] });
  }
  /** For tests and the inspector. */
  get active() {
    return this.gesture !== null;
  }
};

// src/panes/editor/decos.ts
var setLayers = StateEffect.define();
function layerField(pick) {
  return StateField.define({
    create: () => Decoration.none,
    update(v, tr) {
      for (const e of tr.effects) if (e.is(setLayers)) return pick(e.value);
      if (!tr.docChanged) return v;
      return v.update({ filter: (f, t2) => tr.changes.touchesRange(f, t2) === false }).map(tr.changes);
    },
    provide: (f) => EditorView.decorations.from(f)
  });
}
var tokenField = layerField((l) => l.tokens);
var diagField = layerField((l) => l.diags);
var Dot = class _Dot extends GutterMarker {
  constructor(sev) {
    super();
    this.sev = sev;
  }
  eq(o) {
    return o instanceof _Dot && o.sev === this.sev;
  }
  toDOM() {
    const s2 = document.createElement("span");
    s2.className = `diag-dot ${this.sev}`;
    s2.textContent = "\u25CF";
    return s2;
  }
};
var DOTS = { error: new Dot("error"), warning: new Dot("warning"), info: new Dot("info") };
var RANK = { error: 0, warning: 1, info: 2 };
function buildLayers(state, tokens, diags) {
  const tk = tokens.filter((t2) => t2.at.to > t2.at.from).map((t2) => Decoration.mark({ class: `tk-${t2.cls}` }).range(t2.at.from, t2.at.to));
  const dg = diags.map((d) => {
    let { from, to } = d.at;
    if (to === from) {
      const line = state.doc.lineAt(from);
      if (from < line.to) to = from + 1;
      else if (from > line.from) from -= 1;
    }
    return Decoration.mark({ class: `diag ${d.sev}`, sev: d.sev, attributes: { title: `${d.code}: ${d.msg}${d.hint ? ` (${d.hint})` : ""}` } }).range(from, to);
  });
  return { tokens: Decoration.set(tk, true), diags: Decoration.set(dg.filter((r) => r.from < r.to), true) };
}
function dotsOf(state) {
  const byLine = /* @__PURE__ */ new Map();
  const it = state.field(diagField).iter();
  for (; it.value !== null; it.next()) {
    const spec = it.value.spec;
    const sev = typeof spec === "object" && spec !== null && "sev" in spec ? spec.sev : void 0;
    if (sev !== "error" && sev !== "warning" && sev !== "info") continue;
    const line = state.doc.lineAt(it.from).from;
    const cur = byLine.get(line);
    if (cur === void 0 || RANK[sev] < RANK[cur]) byLine.set(line, sev);
  }
  return RangeSet.of([...byLine.entries()].map(([pos, sev]) => DOTS[sev].range(pos)), true);
}
var EditorCore = class {
  constructor(parent, opts) {
    this.opts = opts;
    const frame = opts.frame ?? ((cb) => requestAnimationFrame(() => cb()));
    this.log = new ChangeLog(opts.text.length);
    this.sender = new EditSender(opts.doc, opts.sendEdit, frame);
    this.widgets = opts.widgetEdit === void 0 ? null : new Widgets(opts.doc, opts.widgetEdit);
    this.view = new EditorView({
      parent,
      state: EditorState.create({
        doc: opts.text,
        extensions: this.extensions()
      })
    });
    this.widgets?.attach(this.view);
    this.sender.changed(this.view.state.doc, this.log.version, null);
  }
  view;
  log;
  sender;
  widgets;
  wrap = new Compartment();
  shown = -1;
  // the version of the lang result shown
  waiting = null;
  // a result held while an IME composes
  applied = null;
  extensions() {
    return [
      history2(),
      this.wrap.of(this.opts.wrap === false ? [] : EditorView.lineWrapping),
      keymap.of([...defaultKeymap, ...historyKeymap]),
      tokenField,
      diagField,
      gutter({ class: "cm-diag-gutter", markers: (v) => dotsOf(v.state) }),
      EditorView.updateListener.of((u) => {
        for (const tr of u.transactions) {
          if (!tr.docChanged) continue;
          const v = this.log.push(tr.changes, tr.annotation(ownWrite) ?? null);
          this.sender.changed(tr.state.doc, v, tr.changes);
        }
      }),
      ...this.widgets?.extensions() ?? [],
      ...this.opts.extensions ?? [],
      EditorView.domEventHandlers({
        compositionend: () => {
          const w = this.waiting;
          this.waiting = null;
          if (w !== null) setTimeout(() => this.applyLang(w), 0);
          return false;
        }
      })
    ];
  }
  get version() {
    return this.log.version;
  }
  /** Word wrap on or off. Wrapped lines stay in the pane; the choice is the caller's to remember. */
  setWrapping(on) {
    this.view.dispatch({ effects: this.wrap.reconfigure(on ? EditorView.lineWrapping : []) });
  }
  /** Send the pending edit now (before a commit). */
  flush() {
    this.sender.flush();
  }
  /** Send the whole text again (UI20: a new take's language service). */
  resend() {
    if (this.shown >= 0) this.log.release(this.shown);
    this.shown = -1;
    this.sender.restart();
  }
  /** Apply a `lang` result: the newest received wins; spans mapped from its version to now. Returns false when it is
   *  not applied (another document, not newer, or its version cannot be mapped). */
  applyLang(b) {
    if (b.doc !== this.opts.doc || b.version <= this.shown) return false;
    if (this.view.composing) {
      if (this.waiting === null || b.version > this.waiting.version) this.waiting = b;
      return false;
    }
    if (!this.log.retain(b.version)) return false;
    let dropped = 0;
    const map = (s2) => {
      const m = this.log.mapSpan(b.version, { from: s2[0], to: s2[1] });
      if (m === null) dropped += 1;
      return m;
    };
    const tokens = [];
    for (const [from, to, cls] of b.tokens) {
      if (!isTokenClass(cls)) continue;
      const at2 = map([from, to]);
      if (at2 !== null) tokens.push({ at: at2, cls });
    }
    const diags = [];
    const droppedDiags = [];
    for (const d of b.diags) {
      const at2 = map(d.span);
      if (at2 !== null) diags.push({ ...d, at: at2 });
      else droppedDiags.push(d);
    }
    this.view.dispatch({ effects: setLayers.of(buildLayers(this.view.state, tokens, diags)) });
    if (this.widgets !== null) {
      const tracked = [];
      for (const raw of b.anchors) {
        if (!isAnchor(raw)) continue;
        const at2 = mapAnchor(this.log, b.version, { from: raw.span[0], to: raw.span[1] });
        if (at2 !== null) tracked.push({ a: raw, ver: b.version, from: at2.from, to: at2.to, ok: true });
      }
      this.widgets.setAnchors(tracked);
    }
    if (this.shown >= 0) this.log.release(this.shown);
    this.shown = b.version;
    this.applied = { version: b.version, diags, dropped, droppedDiags };
    this.opts.onApplied?.(this.applied);
    return true;
  }
  destroy() {
    this.widgets?.destroy();
    this.sender.stop();
    if (this.shown >= 0) this.log.release(this.shown);
    this.shown = -1;
    this.waiting = null;
    this.view.destroy();
  }
};
function statusText(a) {
  if (a === null) return "";
  const n = a.diags.length + a.droppedDiags.length;
  if (n === 0) return "no problems";
  const placed = [...a.diags].sort((x, y) => RANK[x.sev] - RANK[y.sev] || x.at.from - y.at.from)[0];
  const unplaced = [...a.droppedDiags].sort((x, y) => RANK[x.sev] - RANK[y.sev])[0];
  const first = placed !== void 0 && (unplaced === void 0 || RANK[placed.sev] <= RANK[unplaced.sev]) ? placed : unplaced;
  if (first === void 0) return "";
  const where = first === unplaced ? " (span edited)" : "";
  return `${first.code}: ${first.msg}${where}${n > 1 ? ` (+${n - 1} more)` : ""}`;
}

// src/panes/editor/commit.ts
var setRefusal = StateEffect.define();
var refusalField = StateField.define({
  create: () => Decoration.none,
  update(v, tr) {
    if (tr.docChanged) v = v.update({ filter: (f, t2) => tr.changes.touchesRange(f, t2) === false }).map(tr.changes);
    for (const e of tr.effects) {
      if (!e.is(setRefusal)) continue;
      const name2 = e.value.name;
      const other = (_f, _t, d) => {
        const sp = d.spec;
        return !(typeof sp === "object" && sp !== null && "name" in sp && sp.name === name2);
      };
      v = v.update({ filter: other, add: rangesOf(e.value.deco) });
    }
    return v;
  },
  provide: (f) => EditorView.decorations.from(f)
});
function rangesOf(d) {
  const out = [];
  for (let it = d.iter(); it.value !== null; it.next()) out.push({ from: it.from, to: it.to, value: it.value });
  return out;
}
function markFor(c, editedSince) {
  if (c === null || c.state === "superseded") return "none";
  if (c.state === "refused") return "refused";
  if (c.state === "playing" || c.state === "adopted") return editedSince === null ? "pending" : editedSince ? "edited" : "playing";
  return "pending";
}
var Play = class _Play extends GutterMarker {
  constructor(kind) {
    super();
    this.kind = kind;
  }
  eq(o) {
    return o instanceof _Play && o.kind === this.kind;
  }
  toDOM() {
    const s2 = document.createElement("span");
    s2.className = `cmark ${this.kind}`;
    s2.textContent = "\u25B6";
    return s2;
  }
};
var setMark = StateEffect.define();
var markField = StateField.define({
  create: () => RangeSet.of([]),
  update(v, tr) {
    for (const e of tr.effects) if (e.is(setMark)) return e.value;
    return tr.docChanged ? v.map(tr.changes) : v;
  }
});
var CommitController = class {
  constructor(core, opts) {
    this.core = core;
    this.opts = opts;
    core.view.dispatch({ effects: StateEffect.appendConfig.of(this.extensions()) });
  }
  programs = [];
  programsVersion = -1;
  lang = null;
  committed = /* @__PURE__ */ new Map();
  /** Per program, the newest cstate for our newest commit of it (a record for another version is not ours to show). */
  states = /* @__PURE__ */ new Map();
  /** What the balls play, by the director: the newest playing / adopted record of this document. */
  onBalls = null;
  note = "";
  dead = false;
  /** Per program, what became of its refusal's placement (for the header): "" when placed or none. */
  unplaced = /* @__PURE__ */ new Map();
  /** Take the programs of a lang result the core applied (call after a successful applyLang). A committed program
   *  that is no longer in the source gives back its retained version. */
  takeLang(b) {
    this.lang = b;
    this.setPrograms(b.version, b.programs.flatMap((p) => {
      const x = programInfoOf(p);
      return x === null ? [] : [x];
    }));
    for (const [name2, k] of this.committed) {
      if (this.programs.some((p) => p.name === name2)) continue;
      this.core.log.release(k.version);
      this.committed.delete(name2);
      this.states.delete(name2);
    }
    this.repaint();
  }
  extensions() {
    const run = (at2) => () => this.commitAtCursor(at2);
    return [
      markField,
      refusalField,
      gutter({ class: "cm-commit-gutter", markers: (v) => v.state.field(markField) }),
      Prec.high(
        keymap.of([
          { key: "Mod-Enter", run: run("beat") },
          { key: "Shift-Enter", run: run("beat") },
          // user request 2026-12-13: as Mod-Enter
          { key: "Shift-ArrowDown", run: () => this.moveToProgram(1) },
          { key: "Shift-ArrowUp", run: () => this.moveToProgram(-1) },
          { key: "Shift-Mod-Enter", run: run("now") },
          { key: "Alt-Mod-Enter", run: run("cycle") }
        ])
      ),
      EditorView.updateListener.of((u) => {
        if (u.docChanged) this.repaint();
      })
    ];
  }
  setPrograms(version, list) {
    this.programs = list;
    this.programsVersion = version;
  }
  programList() {
    return this.programs;
  }
  /** Where a program's text is now: its span in the newest result grown through the edits since (an edit inside it
   *  keeps it found: a commit flushes edits newer than any result). */
  spanNow(p) {
    if (p.span === void 0) return null;
    return this.core.log.mapGrow(this.programsVersion, { from: p.span[0], to: p.span[1] });
  }
  /** The program whose span holds the cursor, or null (no spans, L29, or the cursor is outside every program). */
  programAtCursor() {
    const pos = this.core.view.state.selection.main.head;
    for (const p of this.programs) {
      const at2 = this.spanNow(p);
      if (at2 !== null && pos >= at2.from && pos <= at2.to) return p;
    }
    return null;
  }
  /** Shift-Down / Shift-Up: the cursor to the start of the next program starting after it (dir 1), or of the closest
   *  program starting before it (dir -1: inside a program that is its own start). Stays put at the ends. Always
   *  handled, so the default "extend the selection by a line" never runs here (selection is the Emacs mark's). */
  moveToProgram(dir) {
    const starts = [];
    for (const p of this.programs) {
      const at2 = this.spanNow(p);
      if (at2 !== null) starts.push(at2.from);
    }
    if (starts.length === 0) {
      this.say("no program spans from the language service yet: use the program list");
      return true;
    }
    starts.sort((a, b) => a - b);
    const pos = this.core.view.state.selection.main.head;
    const to = dir === 1 ? starts.find((s2) => s2 > pos) : [...starts].reverse().find((s2) => s2 < pos);
    if (to !== void 0) this.core.view.dispatch({ selection: { anchor: to }, scrollIntoView: true });
    return true;
  }
  commitAtCursor(at2) {
    const p = this.programAtCursor();
    if (p === null) this.say(this.programs.some((x) => x.span !== void 0) ? "no program under the cursor" : "no program spans from the language service yet: use the program list");
    else if (at2 === "cycle" && p.map === null) this.say(`${p.name} runs on no tempo map: no "next cycle"`);
    else if (!this.commit(p.name, at2)) this.say(`${p.name} does not compile (${p.diag ?? "no id"}): not committed`);
    return true;
  }
  /** Commit program `name` at a boundary: flush the edit, then the intent. Refused here only when the program does
   *  not compile (no id): the director refuses everything else. `cycle` is the next cycle of the tempo map the
   *  program runs on (`programs[].map`, L30a); a program on no tempo map has no `cycle` (refused here). An old
   *  service without `map`: @music. */
  commit(name2, at2, mapIn) {
    const p = this.programs.find((x) => x.name === name2);
    if (p === void 0 || p.id === null) return false;
    if (at2 === "cycle" && p.map === null) return false;
    const map = mapIn ?? (at2 === "cycle" ? p.map ?? 1 : 0);
    const span = this.spanNow(p);
    this.core.flush();
    const version = this.core.version;
    const prev = this.committed.get(name2);
    if (prev !== void 0) this.core.log.release(prev.version);
    this.core.log.retain(version);
    this.committed.set(name2, { name: name2, version, span });
    this.states.delete(name2);
    this.clearRefusal(name2);
    this.note = "";
    this.sendMusic();
    this.opts.intent({ doc: this.opts.doc, version, name: name2, at: at2, map });
    this.repaint();
    return true;
  }
  /** P5 §8.4: the `tempo` anchor (and the `beats` one) of the newest `lang` result, from the language service, not
   *  from the text. An anchor an edit touched since that result is not sent (its value is no longer known, S1). The
   *  `music` intent goes before the commit, so a `beats` change reaches the music tempo setter first. */
  /** The `beats` last sent (null: none yet), so an unchanged cycle is not sent (it would be a HARD each commit). */
  sentBeats = null;
  sendMusic() {
    const send = this.opts.music;
    const l = this.lang;
    if (send === void 0 || l === null) return;
    const val = (a) => this.core.log.mapSpan(l.version, { from: a.span[0], to: a.span[1] }) !== null && typeof a.value === "number" ? a.value : null;
    let bpm = null;
    let beats = null;
    for (const a of l.anchors) {
      if (!isAnchor(a)) continue;
      if (a.kind === "tempo" && a.binding.kind === "tempo") bpm = val(a);
      else if (a.kind === "number" && a.ctx === "tempo" && a.binding.kind === "literal") beats = val(a);
    }
    if (bpm === null) return;
    if (beats !== null && beats !== this.sentBeats) {
      send({ beats, anchor: "beat" });
      this.sentBeats = beats;
    }
    send({ bpm, anchor: "beat" });
  }
  /** A cstate record. Only records for our newest commit of a program mark it; playing / adopted records of this
   *  document (any version) say what is on the balls. */
  applyCState(c) {
    if (c.doc !== this.opts.doc) return;
    if (c.state === "playing" || c.state === "adopted") this.onBalls = c;
    const k = this.committed.get(c.name);
    if (k === void 0 || k.version !== c.version) {
      this.repaint();
      return;
    }
    const prev = this.states.get(c.name);
    if (c.commit_seq !== void 0) {
      if (prev === void 0 || prev.commit_seq === void 0 || c.commit_seq >= prev.commit_seq) this.states.set(c.name, c);
    } else if (c.state !== "superseded") this.states.set(c.name, c);
    if (this.states.get(c.name) === c) {
      this.clearRefusal(c.name);
      if (c.state === "refused") void this.place(c);
    }
    this.repaint();
  }
  /** A new take or load: the marks and what is on the balls belong to the take that ended. */
  reset() {
    this.states.clear();
    this.onBalls = null;
    this.unplaced.clear();
    this.repaint();
  }
  clearRefusal(name2) {
    this.unplaced.delete(name2);
    this.core.view.dispatch({ effects: setRefusal.of({ name: name2, deco: Decoration.none }) });
  }
  /** N510: place a refusal at a blob position on the span the language service maps it to. */
  async place(c) {
    const ask = this.opts.mapPos;
    if (ask === void 0) return;
    if (typeof c.pos !== "number" || typeof c.id !== "string") {
      this.unplaced.set(c.name, "refused without a blob position: not placed");
      return;
    }
    let r;
    try {
      r = await ask({ doc: c.doc, name: c.name, id: c.id, pos: c.pos });
    } catch {
      r = { unavailable: "no answer" };
    }
    if (this.dead || this.states.get(c.name) !== c) return;
    let why = "";
    if (!isMapPosAnswer(r)) why = "a malformed map_pos answer";
    else if ("unavailable" in r) why = r.unavailable;
    else if (r.doc !== c.doc || r.name !== c.name) why = "map_pos answered another program";
    else if (r.version < c.version || r.version > this.core.version) why = `map_pos answered version ${r.version}, outside ${c.version}\u2013${this.core.version}`;
    else if (this.core.log.composedFrom(r.version) === null) why = `version ${r.version} is no longer mappable`;
    else {
      const at2 = this.core.log.mapSpan(r.version, { from: r.span[0], to: r.span[1] });
      if (at2 === null) why = "its span was edited since";
      else if (at2.from >= this.core.view.state.doc.length && at2.to <= at2.from) why = "at the end of the document";
      else {
        const title = `N510: the lead refused ${c.name}${c.code === void 0 || c.code === null ? "" : ` (code ${String(c.code)})`} at blob position ${c.pos}${c.node === void 0 || c.node === null ? "" : ` on node ${c.node}`}`;
        const to = at2.to > at2.from ? at2.to : Math.min(at2.from + 1, this.core.view.state.doc.length);
        const deco = Decoration.set(at2.from < to ? [Decoration.mark({ class: "diag error n510", name: c.name, attributes: { title } }).range(at2.from, to)] : []);
        this.unplaced.delete(c.name);
        this.core.view.dispatch({ effects: setRefusal.of({ name: c.name, deco }) });
        this.repaint();
        return;
      }
    }
    this.unplaced.set(c.name, `N510 not placed: ${why}`);
    this.repaint();
  }
  /** Repaint the header (the shown tempo changed). */
  refresh() {
    this.repaint();
  }
  say(text) {
    this.note = text;
    this.repaint();
  }
  repaint() {
    const v = this.core.view;
    const marks2 = [];
    let worst = "none";
    let edited = false;
    for (const [name2, k] of this.committed) {
      const c = this.states.get(name2) ?? null;
      let ed = null;
      let line = null;
      if (k.span !== null) {
        const cs = this.core.log.composedFrom(k.version);
        if (cs !== null) {
          ed = cs.touchesRange(k.span.from, k.span.to) !== false;
          line = v.state.doc.lineAt(Math.min(cs.mapPos(k.span.from, 1), v.state.doc.length)).from;
        }
      }
      const kind = markFor(c, ed);
      if (kind === "edited") edited = true;
      if (line !== null && kind !== "none") marks2.push({ line, kind });
      if (c !== null && kind !== "none") worst = kind;
    }
    const set = RangeSet.of(marks2.sort((a, b) => a.line - b.line).map((m) => new Play(m.kind).range(m.line)), true);
    v.dispatch({ effects: setMark.of(set) });
    const latestOther = [...this.states.values()].filter((c) => c !== this.onBalls && c.state !== "playing" && c.state !== "adopted");
    const pending = latestOther.at(-1) ?? null;
    let text = headerText(this.onBalls, this.core.version, edited);
    if (pending !== null) text += ` \xB7 commit ${pending.name}: ${pending.state}${pending.why ? ` (${pending.why})` : ""}`;
    if (this.waitingForTempo()) text += " \xB7 waiting for @music tempo: set bpm on the @music line (or tap one)";
    for (const u of this.unplaced.values()) text += ` \xB7 ${u}`;
    if (this.note !== "") text += ` \xB7 ${this.note}`;
    this.opts.onHeader?.(text, worst);
  }
  /** UI22 (bug 5b): a program we committed runs on `@music` (`programs[].map` 1, L30a) but the source has no
   *  `@music = tempo(…)` (no `tempo` anchor in the newest `lang`): no `@music` map ever arrives, so it is dark by
   *  design (P5 §8.4). The director's cstate carries no such reason (its `why` is for refusals), so the pane says it.
   *  A refused or superseded commit says nothing of it. */
  waitingForTempo() {
    const l = this.lang;
    if (this.opts.tempoKnown?.() === true) return false;
    if (l === null || l.anchors.some((a) => isAnchor(a) && a.kind === "tempo")) return false;
    for (const name2 of this.committed.keys()) {
      const st = this.states.get(name2)?.state;
      if (st === "refused" || st === "superseded") continue;
      if (this.programs.find((p) => p.name === name2)?.map === 1) return true;
    }
    return false;
  }
  /** The gutter mark of a program (for tests and the program list). */
  markOf(name2) {
    const k = this.committed.get(name2);
    if (k === void 0) return "none";
    const c = this.states.get(name2) ?? null;
    if (k.span === null) return markFor(c, null);
    const cs = this.core.log.composedFrom(k.version);
    return markFor(c, cs === null ? null : cs.touchesRange(k.span.from, k.span.to) !== false);
  }
  destroy() {
    this.dead = true;
    for (const k of this.committed.values()) this.core.log.release(k.version);
    this.committed.clear();
  }
};
function headerText(onBalls, editorVersion, edited) {
  if (onBalls === null) return `on balls: nothing committed \xB7 editor v${editorVersion}`;
  return `on balls: ${onBalls.name} blob ${onBalls.id ?? "\u2014"} \xB7 ${onBalls.state} \xB7 committed v${onBalls.version} \xB7 editor v${editorVersion}${edited ? " (differs)" : ""}`;
}

// src/panes/editor/complete.ts
function placeCompletion(a, log) {
  const at2 = log.mapSpan(a.version, { from: a.from, to: a.to });
  return at2 === null ? null : { at: at2, items: a.items };
}
var Completion = class {
  constructor(doc2, log, ask, flush = () => void 0, autoMs = null) {
    this.doc = doc2;
    this.log = log;
    this.ask = ask;
    this.flush = flush;
    this.autoMs = autoMs;
  }
  box = null;
  items = [];
  at = null;
  sel = 0;
  seq = 0;
  timer = null;
  bad = 0;
  extensions() {
    return [
      // P5 §4.4 says Mod-Space; on a Mac that is Cmd-Space (Spotlight) and Ctrl-Space is the mark, so Alt-/ too
      keymap.of([
        { key: "Mod-Space", run: (v) => (this.open(v), true) },
        { key: "Alt-/", run: (v) => (this.open(v), true) }
      ]),
      // while the list is open its keys come before the editor's own (Enter must not insert a newline)
      Prec.highest(
        keymap.of(
          [
            ...["Escape", "ArrowDown", "ArrowUp", "Enter", "Tab"].map((key) => ({ key, run: (v) => this.key(key, v) })),
            { mac: "Ctrl-g", run: (v) => this.key("Ctrl-g", v) }
            // Emacs keys are the Mac's only (emacs.ts)
          ]
        )
      ),
      EditorView.domEventHandlers({ blur: () => (this.close(), false) }),
      EditorView.updateListener.of((u) => {
        if (u.docChanged && this.box !== null) this.close();
        else if ((u.docChanged || u.selectionSet) && this.box === null) this.seq += 1;
        if (this.autoMs === null || !u.docChanged && !u.selectionSet) return;
        this.cancelAuto();
        if (!u.transactions.some((tr) => tr.isUserEvent("input.type"))) return;
        if (!u.state.selection.main.empty) return;
        const view = u.view;
        this.timer = setTimeout(() => {
          this.timer = null;
          this.open(view, true);
        }, this.autoMs);
      })
    ];
  }
  isOpen() {
    return this.box !== null;
  }
  shown() {
    return this.items.map((i) => i.label);
  }
  /** Ask at the cursor; `auto` (asked after a typing pause): shown only for a non-empty span. */
  open(view, auto = false) {
    this.close();
    this.flush();
    const mine = ++this.seq;
    const version = this.log.version;
    const pos = view.state.selection.main.head;
    this.ask({ doc: this.doc, version, pos }).then(
      (r) => {
        if (mine !== this.seq || !view.hasFocus) return;
        if (!isCompleteAnswer(r)) {
          this.bad += 1;
          return;
        }
        const placed = placeCompletion(r, this.log);
        if (placed === null || placed.items.length === 0 || auto && placed.at.from === placed.at.to) return;
        this.show(view, placed.at, placed.items);
      },
      () => void 0
    );
  }
  show(view, at2, items) {
    this.at = at2;
    this.items = items;
    this.sel = Math.max(0, items.findIndex((i) => i.avail === "ok"));
    const box = document.createElement("ul");
    box.className = "ed-complete";
    box.setAttribute("role", "listbox");
    items.forEach((it, i) => {
      const li = document.createElement("li");
      li.className = `ed-complete-item${it.avail === "ok" ? "" : " unavailable"}`;
      li.setAttribute("role", "option");
      const label = document.createElement("span");
      label.textContent = it.label;
      const detail = document.createElement("span");
      detail.className = "ed-complete-detail";
      detail.textContent = `${it.kind}${it.detail === null ? "" : ` \xB7 ${it.detail}`}${it.avail === "ok" ? "" : ` \xB7 from ${it.avail}`}`;
      li.append(label, detail);
      if (it.avail !== "ok") li.title = `not available yet: ${it.avail}`;
      li.addEventListener("mousedown", (e) => {
        e.preventDefault();
        if (it.avail !== "ok") return;
        this.sel = i;
        this.accept(view);
      });
      box.append(li);
    });
    const c = view.coordsAtPos(at2.from);
    const host = view.dom.getBoundingClientRect();
    box.style.position = "absolute";
    box.style.left = `${(c?.left ?? host.left) - host.left}px`;
    box.style.top = `${(c?.bottom ?? host.top) - host.top}px`;
    view.dom.style.position = "relative";
    view.dom.append(box);
    this.box = box;
    this.mark();
  }
  mark() {
    this.box?.querySelectorAll("li").forEach((li, i) => li.setAttribute("aria-selected", String(i === this.sel)));
  }
  key(key, view) {
    if (this.box === null) {
      if (key === "Escape" || key === "Ctrl-g") this.close();
      return false;
    }
    if (key === "Escape") this.close();
    else if (key === "Ctrl-g") {
      this.close();
      return false;
    } else if (key === "ArrowDown") this.sel = Math.min(this.items.length - 1, this.sel + 1);
    else if (key === "ArrowUp") this.sel = Math.max(0, this.sel - 1);
    else if (key === "Enter" && this.nothingNew(view)) {
      this.close();
      return false;
    } else this.accept(view);
    this.mark();
    return true;
  }
  /** The selected item is already the text under the answer's span. */
  nothingNew(view) {
    const it = this.items[this.sel];
    return it !== void 0 && this.at !== null && view.state.sliceDoc(this.at.from, this.at.to) === it.label;
  }
  /** Insert the selected item over the answer's span (only an available one). */
  accept(view) {
    const it = this.items[this.sel];
    const at2 = this.at;
    if (it === void 0 || at2 === null || it.avail !== "ok") return;
    this.close();
    view.dispatch({ changes: { from: at2.from, to: at2.to, insert: it.label }, selection: { anchor: at2.from + it.label.length } });
  }
  cancelAuto() {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }
  close() {
    this.cancelAuto();
    this.seq += 1;
    this.box?.remove();
    this.box = null;
    this.items = [];
    this.at = null;
  }
  destroy() {
    this.close();
  }
};

// src/panes/editor/emacs.ts
var setMark2 = StateEffect.define();
var markField2 = StateField.define({
  create: () => false,
  update(on, tr) {
    for (const e of tr.effects) if (e.is(setMark2)) return e.value;
    if (tr.docChanged || tr.isUserEvent("select.pointer")) return false;
    return on;
  }
});
var markOn = (s2) => s2.field(markField2, false) === true;
var ringOwn = Annotation.define();
var ringField = StateField.define({
  create: () => false,
  update(own, tr) {
    if (!tr.docChanged && !tr.selection) return own;
    return tr.annotation(ringOwn) === true;
  }
});
var ringLast = (s2) => s2.field(ringField, false) === true;
var KillRing = class {
  constructor(max = 30) {
    this.max = max;
  }
  entries = [];
  at = 0;
  // the entry a yank inserts (counted back from the newest)
  /** Where the last kill left the text and cursor (a kill from there appends). */
  lastKill = null;
  /** The last yank's text and span (M-y replaces it while nothing happened since). */
  lastYank = null;
  list() {
    return this.entries;
  }
  /** The entry C-y inserts now. */
  current() {
    return this.entries[this.entries.length - 1 - this.at];
  }
  /** Add killed text: appended to the newest entry when `append` (before it when `before`), else a new entry. */
  add(text, append2, before = false) {
    this.at = 0;
    const n = this.entries.length;
    if (append2 && n > 0) this.entries[n - 1] = before ? text + this.entries[n - 1] : this.entries[n - 1] + text;
    else {
      this.entries.push(text);
      if (this.entries.length > this.max) this.entries.shift();
    }
  }
  /** Kill [from, to) of the state: into the ring (appending when the last kill left the state exactly here). */
  kill(t2, from, to) {
    const s2 = t2.state;
    if (to <= from) return true;
    const last = this.lastKill;
    const append2 = last !== null && ringLast(s2) && last.doc === s2.doc && last.pos === s2.selection.main.head;
    this.add(s2.sliceDoc(from, to), append2, append2 && to <= s2.selection.main.head);
    t2.dispatch(s2.update({ changes: { from, to }, selection: { anchor: from }, userEvent: "delete.cut", scrollIntoView: true, annotations: ringOwn.of(true) }));
    this.lastKill = { doc: t2.state.doc, pos: from };
    this.lastYank = null;
    return true;
  }
  /** M-w: the region into the ring, nothing deleted; the mark ends. */
  copy(t2, from, to) {
    if (to > from) this.add(t2.state.sliceDoc(from, to), false);
    this.lastKill = null;
    const head = t2.state.selection.main.head;
    t2.dispatch(t2.state.update({ selection: { anchor: head }, effects: setMark2.of(false) }));
    return true;
  }
  /** C-y: the current entry at the cursor. */
  yank(t2) {
    const text = this.current();
    if (text === void 0) return true;
    const head = t2.state.selection.main.head;
    this.put(t2, head, head, text);
    return true;
  }
  /** M-y: only right after a yank (same text, cursor at its end): the entry before replaces it. */
  yankPop(t2) {
    const y = this.lastYank;
    const s2 = t2.state;
    if (y === null || !ringLast(s2) || y.doc !== s2.doc || !s2.selection.main.empty || s2.selection.main.head !== y.to || this.entries.length < 2) return true;
    this.at = (this.at + 1) % this.entries.length;
    this.put(t2, y.from, y.to, this.current() ?? "");
    return true;
  }
  put(t2, from, to, text) {
    const tr = t2.state.update({ changes: { from, to, insert: text }, selection: { anchor: from + text.length }, userEvent: "input.paste", scrollIntoView: true, effects: setMark2.of(false), annotations: ringOwn.of(true) });
    t2.dispatch(tr);
    this.lastYank = { doc: t2.state.doc, from, to: from + text.length };
    this.lastKill = null;
  }
};
function killLine(ring) {
  return (t2) => {
    const head = t2.state.selection.main.head;
    const line = t2.state.doc.lineAt(head);
    const to = head < line.to ? line.to : Math.min(t2.state.doc.length, line.to + 1);
    return ring.kill(t2, head, to);
  };
}
function killRegion(ring) {
  return (t2) => {
    const { from, to } = t2.state.selection.main;
    return from === to ? true : ring.kill(t2, from, to);
  };
}
function copyRegion(ring) {
  return (t2) => ring.copy(t2, t2.state.selection.main.from, t2.state.selection.main.to);
}
var setMarkCmd = (t2) => {
  const head = t2.state.selection.main.head;
  t2.dispatch(t2.state.update({ selection: EditorSelection.cursor(head), effects: setMark2.of(true) }));
  return true;
};
var cancelMark = (t2) => {
  const head = t2.state.selection.main.head;
  const spec = { selection: EditorSelection.cursor(head), effects: setMark2.of(false) };
  t2.dispatch(t2.state.update(spec));
  return true;
};
var motion = (move, select) => (v) => markOn(v.state) ? select(v) : move(v);
function emacsKeymap(ring) {
  const mv = (mac2, move, select) => ({ mac: mac2, run: motion(move, select), shift: select, preventDefault: true });
  return [
    mv("Ctrl-a", cursorLineStart, selectLineStart),
    mv("Ctrl-e", cursorLineEnd, selectLineEnd),
    mv("Ctrl-f", cursorCharRight, selectCharRight),
    mv("Ctrl-b", cursorCharLeft, selectCharLeft),
    mv("Ctrl-n", cursorLineDown, selectLineDown),
    mv("Ctrl-p", cursorLineUp, selectLineUp),
    // with the mark on, the arrows and Home / End extend too
    mv("ArrowLeft", cursorCharLeft, selectCharLeft),
    mv("ArrowRight", cursorCharRight, selectCharRight),
    mv("ArrowUp", cursorLineUp, selectLineUp),
    mv("ArrowDown", cursorLineDown, selectLineDown),
    mv("Home", cursorLineBoundaryBackward, selectLineBoundaryBackward),
    mv("End", cursorLineBoundaryForward, selectLineBoundaryForward),
    { mac: "Ctrl-k", run: killLine(ring), preventDefault: true },
    { mac: "Ctrl-w", run: killRegion(ring), preventDefault: true },
    { mac: "Alt-w", run: copyRegion(ring), preventDefault: true },
    { mac: "Ctrl-y", run: (v) => ring.yank(v), preventDefault: true },
    { mac: "Alt-y", run: (v) => ring.yankPop(v), preventDefault: true },
    { mac: "Ctrl-Space", run: setMarkCmd, preventDefault: true },
    { mac: "Ctrl-g", run: cancelMark, preventDefault: true },
    // Escape ends the mark too, then CodeMirror's own Escape runs (false: not handled)
    {
      mac: "Escape",
      run: (v) => {
        if (markOn(v.state)) v.dispatch({ effects: setMark2.of(false) });
        return false;
      }
    }
  ];
}
function emacsExtensions(ring = new KillRing()) {
  return [markField2, ringField, Prec.high(keymap.of(emacsKeymap(ring))), EditorView.editorAttributes.of((v) => markOn(v.state) ? { class: "ed-mark-on" } : null)];
}

// src/panes/editor/pane.ts
var NO_BPM = "\u2014";
var AUTO_COMPLETE_MS = 250;
var WRAP_KEY = "studio.wrap";
function editorWrapOn() {
  try {
    return localStorage.getItem(WRAP_KEY) !== "0";
  } catch {
    return true;
  }
}
function editJson(b) {
  if ("text" in b) return { doc: b.doc, version: b.version, text: b.text };
  return { doc: b.doc, version: b.version, changes: b.changes.map((c) => ({ from: c.from, to: c.to, insert: c.insert })) };
}
function liveRunning(t2) {
  return t2 !== null && (t2.state === "run" || t2.state === "pause") && t2.inputs === "live";
}
function el3(tag, cls, text = "") {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== "") e.textContent = text;
  return e;
}
function newSince(xs, last) {
  if (last === null) return xs;
  const i = xs.lastIndexOf(last);
  return i < 0 ? xs : xs.slice(i + 1);
}
function editorPane(opts) {
  return {
    id: "editor",
    title: "Program",
    region: "left",
    order: 5,
    mount: (host) => {
      const root2 = el3("div", "ed-pane");
      const header = el3("div", "ed-header", "on balls: nothing committed");
      const wrapOn = editorWrapOn();
      const wrapInput = document.createElement("input");
      wrapInput.type = "checkbox";
      wrapInput.className = "ed-wrap-box";
      wrapInput.checked = wrapOn;
      wrapInput.title = "wrap long lines";
      const wrapLabel = el3("label", "ed-wrap");
      wrapLabel.append(wrapInput, document.createTextNode(" wrap"));
      const top2 = el3("div", "ed-top");
      top2.append(header, wrapLabel);
      const bar = el3("div", "ed-bar");
      const commitBtn = el3("button", "ed-commit", "Commit at next beat");
      const target = el3("select", "ed-target");
      target.setAttribute("aria-label", "program Commit sends");
      target.title = "the program Commit sends: the last one of the source unless you pick another (Shift-Enter or Mod-Enter commits the program under the cursor; Shift-Up / Shift-Down move between programs)";
      const note = el3("span", "ed-note");
      const openBtn = el3("button", "ed-open", "Open source");
      openBtn.title = "put a .jggl file of the workspace's sources folder in the editor (Mod-Z takes it back)";
      openBtn.setAttribute("aria-haspopup", "listbox");
      openBtn.setAttribute("aria-expanded", "false");
      const srcList = el3("ul", "ed-sources");
      srcList.setAttribute("role", "listbox");
      srcList.setAttribute("aria-label", "sources");
      srcList.hidden = true;
      const fileLabel = el3("span", "ed-file");
      const openWrap = el3("span", "ed-open-wrap");
      openWrap.append(openBtn, srcList);
      openWrap.hidden = opts.sources === void 0;
      bar.append(openWrap, fileLabel, target, commitBtn, note);
      let picked = "";
      const box = el3("div", "ed-box");
      const status = el3("div", "ed-status");
      root2.append(top2, bar, box, status);
      host.append(root2);
      const canSend = () => liveRunning(opts.transport.get()) && opts.conn.get().state === "open";
      let live = canSend();
      const takeKey = () => opts.conn.get().welcome?.take?.id ?? null;
      let sentKey = takeKey();
      let fullSent = false;
      let failed = false;
      const ed = new EditorCore(box, {
        doc: opts.doc,
        text: opts.text,
        wrap: wrapOn,
        sendEdit: (b) => {
          if (!live) return;
          if (!("text" in b) && !fullSent) {
            queueMicrotask(() => {
              if (live && !fullSent) ed.resend();
            });
            return;
          }
          try {
            opts.sendEdit(b);
            if ("text" in b) fullSent = true;
          } catch {
            failed = true;
            live = false;
            paintBar();
          }
        },
        onApplied: (a) => status.textContent = statusText(a),
        ...opts.widgetEdit === void 0 ? {} : { widgetEdit: opts.widgetEdit }
      });
      wrapInput.addEventListener("change", () => {
        const on = wrapInput.checked;
        ed.setWrapping(on);
        try {
          localStorage.setItem(WRAP_KEY, on ? "1" : "0");
        } catch {
        }
      });
      const cc = new CommitController(ed, {
        doc: opts.doc,
        intent: opts.commit,
        ...opts.music === void 0 ? {} : { music: opts.music },
        onHeader: (t2, k) => {
          header.textContent = t2;
          header.dataset["mark"] = k;
        },
        ...opts.mapPos === void 0 ? {} : { mapPos: opts.mapPos },
        ...opts.musicBpm === void 0 ? {} : { tempoKnown: () => (opts.musicBpm?.get() ?? NO_BPM) !== NO_BPM }
      });
      const offBpm = opts.musicBpm?.listen(() => cc.refresh());
      const completion = opts.complete === void 0 ? null : new Completion(opts.doc, ed.log, opts.complete, () => ed.flush(), AUTO_COMPLETE_MS);
      ed.view.dispatch({ effects: StateEffect.appendConfig.of([...emacsExtensions(new KillRing()), ...completion?.extensions() ?? []]) });
      const sources = opts.sources;
      let listGen = 0;
      const closeList = () => {
        listGen += 1;
        srcList.hidden = true;
        openBtn.setAttribute("aria-expanded", "false");
      };
      const openSource = async (name2) => {
        closeList();
        if (sources === void 0) return;
        const mine = listGen;
        const was = ed.view.state.doc;
        try {
          const text = await sources.read(name2);
          if (mine !== listGen) return;
          if (ed.view.state.doc !== was) {
            note.textContent = `not opened ${name2}: the text was edited while it was read`;
            return;
          }
          ed.view.dispatch({ changes: { from: 0, to: ed.view.state.doc.length, insert: text }, selection: { anchor: 0 }, userEvent: "input.open", scrollIntoView: true });
          fileLabel.textContent = name2;
          note.textContent = `opened sources/${name2}`;
          ed.view.focus();
        } catch (e) {
          if (mine === listGen) note.textContent = `open ${name2}: ${e instanceof Error ? e.message : String(e)}`;
        }
      };
      openBtn.addEventListener("click", () => {
        if (!srcList.hidden || sources === void 0) {
          closeList();
          return;
        }
        const mine = ++listGen;
        srcList.hidden = false;
        openBtn.setAttribute("aria-expanded", "true");
        srcList.replaceChildren(el3("li", "ed-sources-none", "listing\u2026"));
        sources.list().then(
          (names) => {
            if (mine !== listGen) return;
            srcList.replaceChildren(
              ...names.length === 0 ? [el3("li", "ed-sources-none", "no .jggl files in sources/")] : names.map((n) => {
                const li = el3("li", "");
                li.setAttribute("role", "option");
                const b = el3("button", "ed-source", n);
                b.dataset["name"] = n;
                b.addEventListener("click", () => void openSource(n));
                li.append(b);
                return li;
              })
            );
            srcList.querySelector("button.ed-source")?.focus();
          },
          (e) => {
            if (mine !== listGen) return;
            srcList.replaceChildren(el3("li", "ed-sources-none", `files.list sources: ${e instanceof Error ? e.message : String(e)}`));
          }
        );
      });
      srcList.addEventListener("keydown", (e) => {
        if (e.key !== "Escape") return;
        closeList();
        openBtn.focus();
      });
      const commitTarget = () => {
        const ps = cc.programList();
        if (picked !== "" && !ps.some((p) => p.name === picked)) picked = "";
        return ps.find((p) => p.name === picked)?.name ?? ps.at(-1)?.name ?? null;
      };
      const paintTarget = () => {
        const ps = cc.programList();
        const cur = commitTarget();
        target.replaceChildren(...ps.map((p) => {
          const o = document.createElement("option");
          o.value = p.name;
          o.textContent = p.name;
          return o;
        }));
        if (cur !== null) target.value = cur;
        target.hidden = ps.length < 2;
        commitBtn.textContent = cur === null ? "Commit at next beat" : `Commit: ${cur}`;
        commitBtn.title = !live ? TAKE_HINT : cur === null ? "no program in the source yet" : `commit ${cur} at the next beat (the last program unless picked; Shift-Enter or Mod-Enter commits the program under the cursor, Shift-Mod-Enter now)`;
      };
      target.addEventListener("change", () => {
        picked = target.value;
        paintTarget();
      });
      const paintBar = () => {
        commitBtn.disabled = !live;
        if (!live) {
          note.textContent = `${TAKE_HINT} Edits are kept until then.`;
          commitBtn.title = TAKE_HINT;
        } else if (note.textContent?.includes(TAKE_HINT) === true || note.textContent?.startsWith("no live take") === true) note.textContent = "";
      };
      paintBar();
      let lastLang = null;
      let lastCs = null;
      const takeLang = (xs) => {
        for (const r of newSince(xs, lastLang)) if (isLangBody(r.b) && ed.applyLang(r.b)) cc.takeLang(r.b);
        lastLang = xs.at(-1) ?? lastLang;
        paintTarget();
      };
      const takeCs = (xs) => {
        const replay = opts.transport.get()?.inputs === "log";
        for (const r of newSince(xs, lastCs)) if (!replay && isCState(r.b)) cc.applyCState(r.b);
        lastCs = xs.at(-1) ?? lastCs;
      };
      const refresh = () => {
        const was = live;
        live = canSend();
        const key = takeKey();
        const newTake = key !== sentKey;
        sentKey = key;
        if (!live) fullSent = false;
        else if (!was || failed || newTake || !fullSent) {
          failed = false;
          if (!was || newTake) cc.reset();
          fullSent = false;
          ed.resend();
        }
        paintBar();
      };
      refresh();
      paintTarget();
      takeLang(opts.lang.get());
      takeCs(opts.cstate.get());
      const offs = [
        opts.lang.listen(takeLang),
        opts.cstate.listen(takeCs),
        opts.transport.listen(refresh),
        opts.conn.listen(refresh)
      ];
      commitBtn.addEventListener("click", () => {
        const name2 = commitTarget();
        if (name2 === null) note.textContent = "no program in the source";
        else if (!cc.commit(name2, "beat")) note.textContent = `${name2} does not compile: not committed`;
        else note.textContent = `committed ${name2} v${ed.version} at the next beat`;
      });
      return () => {
        for (const f of offs) f();
        offBpm?.();
        closeList();
        completion?.destroy();
        cc.destroy();
        ed.destroy();
        root2.remove();
      };
    }
  };
}

// src/store/module_log.ts
var ModuleLog = class extends Observable {
  constructor(client, graph, src, cap = 200) {
    super([]);
    this.client = client;
    this.src = src;
    this.cap = cap;
    this.module = src.slice(0, src.indexOf("."));
    graph.listen((g) => this.rebind(g));
    client.onProblem((p) => {
      if (this.sub !== null && p.code === "refused" && p.text.startsWith(`subscription ${this.sub.sid} refused`)) this.sub = null;
    });
    this.rebind(graph.get());
  }
  sub = null;
  module;
  rebind(g) {
    const has = g !== null && g.modules.some((m) => m.name === this.module);
    if (!has) {
      this.sub?.close();
      this.sub = null;
      return;
    }
    if (this.sub !== null) return;
    const s2 = new SubscriptionStore(this.client, { src: this.src, agg: "none" }, [], (_, d) => d.recs);
    s2.listen((recs) => {
      if (this.sub === s2 && recs.length > 0) this.set([...this.value, ...recs].slice(-this.cap));
    });
    this.sub = s2;
  }
};

// src/store/view/window.ts
function refusedWindow(e) {
  if (!(e instanceof ClientError) || e.body.code !== "outside_window") return null;
  const b = { ...e.body };
  const from_h = b["from_h"], window_us = b["window_us"];
  return typeof from_h === "number" && typeof window_us === "number" ? { from_h, window_us } : null;
}
function answerWindow(a) {
  return a.window_from === void 0 || a.window_us === void 0 ? null : { from_h: a.window_from, window_us: a.window_us };
}
function outsideText(w) {
  const min = w.window_us / 6e7;
  const len = Number.isInteger(min) ? `${min}-minute` : `${w.window_us / 1e6} s`;
  return `outside the ${len} window`;
}
function clipToWindow(span, w, colUs) {
  if (w === null || span.from_h >= w.from_h) return { from_h: span.from_h, to_h: span.to_h };
  const from_h = Math.ceil(w.from_h / colUs) * colUs;
  return from_h < span.to_h ? { from_h, to_h: span.to_h } : null;
}

// src/store/view/paint.ts
var TRAIL_US = 5e5;
var MIN_GAP_MS = 1e3 / 60;
var PaintStore = class extends Observable {
  constructor(client, viewFeed, mainSet2 = () => null) {
    super({ samples: [], bad: 0 });
    this.mainSet = mainSet2;
    this.q = new LatestQuery(client, viewFeed, "paint");
  }
  q;
  lastAsk = -Infinity;
  gen = 0;
  /** Called once per paint; skipped within 1/60 s of the last ask (and LatestQuery keeps one outstanding). */
  ask(at2 = {}, now = performance.now()) {
    if (now - this.lastAsk < MIN_GAP_MS) return;
    this.lastAsk = now;
    const gen = this.gen;
    const set = this.mainSet();
    const body = {
      ...set === null ? {} : { set },
      ...at2.cut === void 0 ? {} : { cut: at2.cut },
      ...at2.times === void 0 ? {} : { times: [...at2.times] },
      ...at2.exposure_us === void 0 ? {} : { exposure_us: at2.exposure_us }
    };
    void this.q.ask(body).then((r) => {
      if (gen !== this.gen) return;
      const w = r.kind === "error" ? refusedWindow(r.cause) : null;
      if (w !== null) {
        this.set({ samples: [], bad: this.value.bad, outside: `the playhead is ${outsideText(w)}` });
        return;
      }
      if (r.kind !== "result") return;
      if (!isPaintAnswer(r.r)) {
        this.set({ samples: this.value.samples, bad: this.value.bad + 1 });
        return;
      }
      this.take(r.r.samples);
    });
  }
  /** Keep received samples (ascending, one per h_g, the newest answer wins) within TRAIL_US of the newest. */
  take(fresh) {
    const newestCut = this.value.samples.reduce((m, s2) => Math.max(m, s2.cut), -Infinity);
    const back = fresh.some((s2) => s2.cut < newestCut);
    const byH = new Map(back ? [] : this.value.samples.map((s2) => [s2.h_g, s2]));
    for (const s2 of fresh) byH.set(s2.h_g, s2);
    const all = [...byH.values()].sort((a, b) => a.h_g - b.h_g);
    const newest = fresh.length === 0 ? all.at(-1)?.h_g ?? 0 : fresh.reduce((m, s2) => Math.max(m, s2.h_g), -Infinity);
    this.set({ samples: all.filter((s2) => s2.h_g >= newest - TRAIL_US), bad: this.value.bad });
  }
  /** A scrub or a jump: the trails are dropped, and answers already asked are ignored. */
  clear() {
    this.gen += 1;
    this.set({ samples: [], bad: this.value.bad });
  }
};

// src/store/view/tiles.ts
var trackKey = (track, node, set) => `${set}/${track}#${node}`;
function tileOf(cache, track, node, set) {
  if (set !== null) return cache.get(trackKey(track, node, set));
  let got;
  for (const t2 of cache.values()) {
    if (t2.track !== track || t2.node !== node) continue;
    if (got !== void 0) return void 0;
    got = t2;
  }
  return got;
}
function setOfNode(cache, node) {
  const sets = new Set([...cache.values()].filter((t2) => t2.node === node && (t2.track === "light.predicted" || t2.track === "light.observed")).map((t2) => t2.set));
  return sets.size === 1 ? [...sets][0] : void 0;
}
function settledBound(w, f) {
  if (w === null && f === null) return null;
  if (w === null) return f;
  if (f === null) return w;
  return Math.min(w, f);
}
function mergeTiles(cache, a, window2) {
  const out = new Map(cache);
  for (const inv of a.invalidate) {
    for (const [k, t2] of out) {
      if (t2.track !== inv.track || t2.node !== inv.node) continue;
      const settled = new Map([...t2.settled].filter(([, c]) => c.to_h <= inv.from_h || c.from_h >= inv.to_h));
      out.set(k, { ...t2, settled, refetch: [...t2.refetch, { from_h: inv.from_h, to_h: inv.to_h }] });
    }
  }
  for (const t2 of a.tracks) {
    const k = trackKey(t2.track, t2.node, t2.set);
    const prev0 = out.get(k);
    const prev = prev0 !== void 0 && prev0.colUs === window2.col_us ? prev0 : void 0;
    const bound = settledBound(t2.watermark_h, t2.firm_h);
    const settled = new Map(prev?.settled ?? []);
    const inWindow = (c) => c.from_h < window2.to_h && c.to_h > window2.from_h;
    const unsettled = (prev?.unsettled ?? []).filter((c) => !inWindow(c));
    for (const c of t2.columns) {
      if (bound !== null && c.to_h <= bound) settled.set(c.from_h, c);
      else unsettled.push(c);
    }
    unsettled.sort((x, y) => x.from_h - y.from_h);
    const settledTo = prev?.settledTo === null || prev?.settledTo === void 0 ? bound : bound === null ? prev.settledTo : Math.max(prev.settledTo, bound);
    const refetch = (prev?.refetch ?? []).flatMap((s2) => {
      if (s2.to_h <= window2.from_h || s2.from_h >= window2.to_h) return [s2];
      const r = [];
      if (s2.from_h < window2.from_h) r.push({ from_h: s2.from_h, to_h: window2.from_h });
      if (s2.to_h > window2.to_h) r.push({ from_h: window2.to_h, to_h: s2.to_h });
      return r;
    });
    out.set(k, { track: t2.track, node: t2.node, set: t2.set, colUs: window2.col_us, settled, unsettled, settledTo, refetch });
  }
  return out;
}
function evictTiles(cache, keep) {
  const out = /* @__PURE__ */ new Map();
  for (const [k, t2] of cache) {
    const inside2 = (c) => c.to_h > keep.from_h && c.from_h < keep.to_h;
    out.set(k, { ...t2, settled: new Map([...t2.settled].filter(([, c]) => inside2(c))), unsettled: t2.unsettled.filter(inside2) });
  }
  return out;
}
function dropBefore(cache, from_h) {
  const out = /* @__PURE__ */ new Map();
  for (const [k, t2] of cache) {
    const after = (c) => c.to_h > from_h;
    const refetch = t2.refetch.flatMap((s2) => s2.to_h <= from_h ? [] : [{ from_h: Math.max(s2.from_h, from_h), to_h: s2.to_h }]);
    out.set(k, { ...t2, settled: new Map([...t2.settled].filter(([, c]) => after(c))), unsettled: t2.unsettled.filter(after), refetch });
  }
  return out;
}
var TileStore = class extends Observable {
  // the cut of the newest applied answer (L87 (1)); null after a drop
  constructor(client, viewFeed, cut = () => null) {
    super(/* @__PURE__ */ new Map());
    this.client = client;
    this.viewFeed = viewFeed;
    this.cut = cut;
  }
  bad = 0;
  /** SIM6: the view feed's window, as its newest answer or refusal gave it (null: none heard). */
  window = null;
  seq = 0;
  applied = 0;
  since = null;
  /** Ask for a window (the newly settled delta, the unsettled region, or a refetch); merged when answered, unless a
   *  later request was answered first or the cache was dropped meanwhile. Resolves true when the answer was applied
   *  (rejects when the query failed). */
  async fetch(body) {
    const mine = ++this.seq;
    const cut = this.cut();
    const since = this.since;
    let r;
    try {
      r = await this.client.query(this.viewFeed, "tiles", { ...body, tracks: [...body.tracks], nodes: [...body.nodes], ...cut === null ? {} : { cut }, ...since === null ? {} : { since } });
    } catch (e) {
      const w = refusedWindow(e);
      if (w !== null && mine >= this.applied) this.learn(w, this.value);
      throw e;
    }
    if (mine < this.applied) return false;
    if (!isTilesAnswer(r)) {
      this.bad += 1;
      return false;
    }
    this.applied = mine;
    this.since = r.cut;
    this.learn(answerWindow(r), mergeTiles(this.value, r, body));
    return true;
  }
  learn(w, cache) {
    if (w !== null) this.window = w;
    this.set(this.window === null ? cache : dropBefore(cache, this.window.from_h));
  }
  evict(keep) {
    this.set(evictTiles(this.value, keep));
  }
  /** A change of knowledge mode or a jump of the cut. */
  drop() {
    this.applied = ++this.seq;
    this.since = null;
    this.window = null;
    this.set(/* @__PURE__ */ new Map());
  }
};

// src/store/view/marks.ts
var SPAN_KINDS = ["shown", "annot", "map"];
function meets(m, s2, heldCut = null) {
  if (m.h >= s2.to_h) return false;
  if (m.to_h !== void 0) return m.to_h > s2.from_h || m.h >= s2.from_h || heldCut !== null && m.to_h >= heldCut;
  return SPAN_KINDS.includes(m.kind) || m.h >= s2.from_h;
}
var MarkStore = class extends Observable {
  constructor(client, viewFeed, askCut = () => null) {
    super({ marks: [], window: null, cut: null });
    this.client = client;
    this.viewFeed = viewFeed;
    this.askCut = askCut;
  }
  bad = 0;
  failed = 0;
  // asks that failed or were refused, in a row (the view backs off)
  /** SIM6: the view feed's window, as its newest answer or refusal gave it (null: none heard). */
  viewWindow = null;
  inflight = false;
  gen = 0;
  busy() {
    return this.inflight;
  }
  /** Ask for a span's marks (skipped while one is outstanding). */
  fetch(body) {
    if (this.inflight) return;
    this.inflight = true;
    const gen = this.gen;
    const cut = this.askCut();
    this.client.query(this.viewFeed, "marks", { ...body, tracks: [...body.tracks], nodes: [...body.nodes], ...cut === null ? {} : { cut } }).then(
      (r) => {
        if (gen !== this.gen) return;
        this.inflight = false;
        if (!isMarksAnswer(r)) {
          this.bad += 1;
          this.failed += 1;
          return;
        }
        this.failed = 0;
        const v = this.value;
        const same = v.window !== null && v.window.col_us === body.col_us && body.from_h <= v.window.to_h && body.to_h >= v.window.from_h;
        let kept = same ? v.marks.filter((m) => !meets(m, body, v.cut)) : [];
        for (const inv of r.invalidate) kept = kept.filter((m) => !(meets(m, inv) && (m.node ?? -1) === inv.node && m.track === inv.track));
        const marks2 = [...kept, ...r.marks].sort((a, b) => a.h - b.h);
        const window2 = same && v.window !== null ? { from_h: Math.min(v.window.from_h, body.from_h), to_h: Math.max(v.window.to_h, body.to_h), col_us: body.col_us } : { from_h: body.from_h, to_h: body.to_h, col_us: body.col_us };
        this.set({ marks: marks2, window: window2, cut: r.cut });
        this.learn(answerWindow(r));
      },
      (e) => {
        if (gen !== this.gen) return;
        this.inflight = false;
        const w = refusedWindow(e);
        if (w === null) this.failed += 1;
        else this.learn(w);
      }
    );
  }
  /** SIM1: drop the marks outside the keep span (the timeline's, as the tile store's evict), so a live take that
   *  runs for hours holds a bounded set; the held window shrinks to the part of it inside the span. */
  evict(keep) {
    const v = this.value;
    if (v.window === null) return;
    const marks2 = v.marks.filter((m) => meets(m, keep, v.cut));
    const from_h = Math.max(v.window.from_h, keep.from_h);
    const to_h = Math.min(v.window.to_h, keep.to_h);
    if (marks2.length === v.marks.length && from_h === v.window.from_h && to_h === v.window.to_h) return;
    this.set({ marks: marks2, window: from_h < to_h ? { from_h, to_h, col_us: v.window.col_us } : null, cut: v.cut });
  }
  /** SIM6: the view feed's window: the marks that end before its start go (the feed no longer answers them). */
  learn(w) {
    if (w === null) return;
    this.viewWindow = w;
    const v = this.value;
    if (v.window === null || v.window.from_h >= w.from_h) return;
    this.set({ marks: v.marks.filter((m) => meets(m, { from_h: w.from_h, to_h: Infinity }, v.cut)), window: w.from_h < v.window.to_h ? { ...v.window, from_h: w.from_h } : null, cut: v.cut });
  }
  drop() {
    this.viewWindow = null;
    this.gen += 1;
    this.inflight = false;
    this.set({ marks: [], window: null, cut: null });
  }
};

// src/store/view/probe.ts
var ProbeStore = class extends Observable {
  constructor(client, viewFeed, cut = () => null) {
    super(null);
    this.client = client;
    this.viewFeed = viewFeed;
    this.cut = cut;
  }
  bad = 0;
  inflight = false;
  next = null;
  gen = 0;
  /** Probe a node at a studio time; `set`: its ball set when known (absent: none sent). */
  ask(node, h2, set) {
    const a = set === void 0 ? { node, h: h2 } : { node, h: h2, set };
    if (this.inflight) {
      this.next = a;
      return;
    }
    this.send(a);
  }
  /** Forget the shown answer and any ask on its way (a jump of the cut, a knowledge-mode change). */
  clear() {
    this.gen += 1;
    this.inflight = false;
    this.next = null;
    this.set(null);
  }
  send(a) {
    this.inflight = true;
    const gen = this.gen;
    const cut = this.cut();
    const done = (r) => {
      if (gen !== this.gen) return;
      this.inflight = false;
      if (r !== void 0) {
        if (isProbeAnswer(r) && r.node === a.node && r.h === a.h && (a.set === void 0 || r.set === a.set)) this.set(r);
        else this.bad += 1;
      }
      const n = this.next;
      this.next = null;
      if (n !== null) this.send(n);
    };
    this.client.query(this.viewFeed, "probe", { node: a.node, h: a.h, ...a.set === void 0 ? {} : { set: a.set }, ...cut === null ? {} : { cut } }).then(done, () => done(void 0));
  }
};

// src/panes/inspector/p6probe.ts
var probeTitle = (a) => `probe n${a.node}${a.set === "" ? "" : ` \xB7 ${a.set}`} @ ${(a.h / 1e6).toFixed(3)} s`;
function p6probe(probe, inspector) {
  return probe.listen((a) => {
    if (a !== null) inspector.show(probeTitle(a), a.rows);
    else if (inspector.get()?.title.startsWith("probe ") === true) inspector.clear();
  });
}

// src/store/view/step.ts
var StepStore = class {
  constructor(client, viewFeed, cut = () => null) {
    this.client = client;
    this.viewFeed = viewFeed;
    this.cut = cut;
  }
  bad = 0;
  inflight = false;
  busy() {
    return this.inflight;
  }
  /** `set`: the track's ball set (as `tiles` and `paint` answers carry it); absent: none sent (the view feed refuses
   *  a node with light in several sets). */
  async step(node, h2, dir, set) {
    if (this.inflight) return { kind: "busy" };
    this.inflight = true;
    try {
      const cut = this.cut();
      const r = await this.client.query(this.viewFeed, "step", { node, h: h2, dir, ...set === void 0 ? {} : { set }, ...cut === null ? {} : { cut } });
      if (!isStepAnswer(r) || set !== void 0 && r.set !== set) {
        this.bad += 1;
        return { kind: "failed" };
      }
      return r.h === null ? { kind: "none" } : { kind: "at", h: r.h, set: r.set };
    } catch (e) {
      const w = refusedWindow(e);
      return w === null ? { kind: "failed" } : { kind: "outside", text: `${(h2 / 1e6).toFixed(1)} s is ${outsideText(w)}` };
    } finally {
      this.inflight = false;
    }
  }
};

// src/store/view/selection.ts
var SelectionStore = class extends Observable {
  constructor() {
    super(null);
  }
  select(s2) {
    const v = s2 === null || s2.to_h <= s2.from_h ? null : { from_h: s2.from_h, to_h: s2.to_h };
    const o = this.value;
    if (v === o || v !== null && o !== null && v.from_h === o.from_h && v.to_h === o.to_h) return;
    this.set(v);
  }
};

// src/panes/timeline/layout.ts
var NODE_TRACKS = ["light.predicted", "light.observed", "cmp", "envl"];
var TAKE_MARK_TRACKS = ["ruler", "beat.juggle", "beat.music", "beat_est", "pattern", "commands", "commits", "annot"];
var NODE_MARK_TRACKS = ["evt", "strip"];
var isTileTrack = (t2) => NODE_TRACKS.includes(t2);
var TRACK_TITLE = {
  ruler: "lead time \xB7 epochs",
  "light.predicted": "predicted",
  "light.observed": "observed",
  cmp: "comparison",
  envl: "motion envelope",
  "beat.juggle": "@juggle beat marks",
  "beat.music": "@music beat marks",
  beat_est: "beat estimate",
  pattern: "pattern",
  commands: "commands",
  commits: "commits",
  annot: "annotations",
  evt: "juggle events",
  strip: "link / sync"
};
var TRACK_H = { ruler: 14, "light.predicted": 14, "light.observed": 14, cmp: 8, envl: 20, "beat.juggle": 14, "beat.music": 14, beat_est: 12, pattern: 14, commands: 14, commits: 12, annot: 12, evt: 14, strip: 10 };
var PER_NODE = ["light.predicted", "light.observed", "cmp", "evt", "envl", "strip"];
var RULER_H = 22;
var GAP = 2;
var NODE_GAP = 6;
var COMMAND_ROWS = [
  { id: "tempo0", title: "tempo 0", classes: ["tempo.juggle"] },
  { id: "tempo1", title: "tempo 1", classes: ["tempo.music"] },
  { id: "slot", title: "pattern colour slot", classes: ["slot.pattern"] },
  { id: "director", title: "program director", classes: ["program", "slot.other", "dim"] }
];
var commandRowKey = (cls) => {
  const r = cls === void 0 ? void 0 : COMMAND_ROWS.find((x) => x.classes.includes(cls));
  return r === void 0 ? null : `commands.${r.id}`;
};
function layoutRows(nodes, hidden = /* @__PURE__ */ new Set()) {
  const rows = [];
  let y = RULER_H;
  for (const track of TAKE_MARK_TRACKS) {
    if (hidden.has(track)) continue;
    if (track === "commands") {
      for (const c of COMMAND_ROWS) {
        rows.push({ key: `commands.${c.id}`, track, node: null, y, h: TRACK_H[track], sub: c.title });
        y += TRACK_H[track] + GAP;
      }
      continue;
    }
    rows.push({ key: track, track, node: null, y, h: TRACK_H[track] });
    y += TRACK_H[track] + GAP;
  }
  y += NODE_GAP;
  for (const node of [...nodes].sort((a, b) => a - b)) {
    for (const track of PER_NODE) {
      if (hidden.has(track)) continue;
      rows.push({ key: `${track}#${node}`, track, node, y, h: TRACK_H[track] });
      y += TRACK_H[track] + GAP;
    }
    y += NODE_GAP;
  }
  return { rows, height: y };
}
var ZOOM_STEPS = [2e3, 5e3, 1e4, 2e4, 5e4, 1e5, 2e5, 5e5, 1e6, 2e6, 5e6, 1e7, 2e7];
var FOLLOW_AT = 0.8;
var hAt = (vp, x) => (vp.left + x) * vp.colUs;
var windowOf = (vp) => ({ from_h: vp.left * vp.colUs, to_h: (vp.left + vp.width) * vp.colUs });
function follow(colUs, width, liveH) {
  return { colUs, width, left: Math.floor(liveH / colUs) - Math.floor(width * FOLLOW_AT) };
}
function zoomAbout(vp, steps, x) {
  const i = ZOOM_STEPS.indexOf(vp.colUs);
  const j = Math.max(0, Math.min(ZOOM_STEPS.length - 1, (i < 0 ? 0 : i) + steps));
  const colUs = ZOOM_STEPS[j] ?? vp.colUs;
  if (colUs === vp.colUs) return vp;
  const h2 = hAt(vp, x);
  return { colUs, width: vp.width, left: Math.round(h2 / colUs - x) };
}
var pan = (vp, dx) => ({ ...vp, left: vp.left - Math.round(dx) });
function settledFrom(cache, vp) {
  let m = null;
  for (const t2 of cache.values()) if (t2.colUs === vp.colUs && t2.settledTo !== null) m = m === null ? t2.settledTo : Math.min(m, t2.settledTo);
  return m;
}
var UNSETTLED_MS = 500;
var newPlan = (colUs) => ({ asked: [], colUs, unsettledAt: -Infinity, deltaTo: null, refetching: [] });
function keepSpan(vp) {
  const w = windowOf(vp);
  const span = w.to_h - w.from_h;
  return { from_h: w.from_h - span, to_h: w.to_h + span };
}
function subtract(want, have) {
  let out = [want];
  for (const h2 of have) {
    out = out.flatMap((s2) => {
      if (h2.to_h <= s2.from_h || h2.from_h >= s2.to_h) return [s2];
      const r = [];
      if (h2.from_h > s2.from_h) r.push({ from_h: s2.from_h, to_h: h2.from_h });
      if (h2.to_h < s2.to_h) r.push({ from_h: h2.to_h, to_h: s2.to_h });
      return r;
    });
  }
  return out;
}
function union(spans) {
  const s2 = [...spans].sort((a, b) => a.from_h - b.from_h);
  const out = [];
  for (const x of s2) {
    const last = out.at(-1);
    if (last !== void 0 && x.from_h <= last.to_h) out[out.length - 1] = { from_h: last.from_h, to_h: Math.max(last.to_h, x.to_h) };
    else out.push(x);
  }
  return out;
}
var clip2 = (s2, k) => ({ from_h: Math.max(s2.from_h, k.from_h), to_h: Math.min(s2.to_h, k.to_h) });
var snap = (h2, colUs, up) => (up ? Math.ceil(h2 / colUs) : Math.floor(h2 / colUs)) * colUs;
function planFetch(cache, vp, st, nowMs, liveH) {
  const w0 = windowOf(vp);
  const win = { from_h: Math.max(0, w0.from_h), to_h: Math.max(0, w0.to_h) };
  const keep = keepSpan(vp);
  const s0 = st.colUs === vp.colUs ? st : newPlan(vp.colUs);
  const kept = s0.asked.map((s2) => clip2(s2, keep)).filter((s2) => s2.to_h > s2.from_h);
  const spans = [];
  spans.push(...subtract(win, kept));
  const refetch = [];
  for (const t2 of cache.values()) if (t2.colUs === vp.colUs) refetch.push(...t2.refetch);
  const listed = (r) => refetch.some((x) => x.from_h === r.from_h && x.to_h === r.to_h);
  const refetching = s0.refetching.filter(listed);
  for (const r of refetch) {
    if (refetching.some((x) => x.from_h === r.from_h && x.to_h === r.to_h)) continue;
    spans.push(r);
    refetching.push(r);
  }
  const from = settledFrom(cache, vp);
  let unsettledAt = kept.length === 0 ? nowMs : s0.unsettledAt;
  let deltaTo = s0.deltaTo;
  if (liveH !== null) {
    const start = deltaTo === null ? from : from === null ? deltaTo : Math.max(from, deltaTo);
    if (start !== null && liveH > start) spans.push({ from_h: start, to_h: liveH });
    deltaTo = liveH;
  } else deltaTo = null;
  if (nowMs - unsettledAt >= UNSETTLED_MS && hasUnsettled(cache, vp)) {
    spans.push({ from_h: from ?? win.from_h, to_h: win.to_h });
    unsettledAt = nowMs;
  }
  const clipped = union(
    spans.map((s2) => ({ from_h: snap(Math.max(s2.from_h, win.from_h), vp.colUs, false), to_h: snap(Math.min(s2.to_h, win.to_h), vp.colUs, true) })).filter((s2) => s2.to_h > s2.from_h)
  );
  const asked = union([...kept, ...clipped]);
  return { spans: clipped, state: { asked, colUs: vp.colUs, unsettledAt, deltaTo, refetching } };
}
function forget(st, s2, colUs) {
  if (st.colUs !== colUs) return st;
  return { ...st, asked: st.asked.flatMap((a) => subtract(a, [s2])), refetching: st.refetching.filter((r) => r.to_h <= s2.from_h || r.from_h >= s2.to_h) };
}
function hasUnsettled(cache, vp) {
  const win = windowOf(vp);
  for (const t2 of cache.values()) if (t2.colUs === vp.colUs && (t2.settledTo === null || t2.settledTo < win.to_h)) return true;
  return false;
}
var MARKS_REFRESH_MS = 500;
function marksPlan(vp, held, lastAskMs, failed, nowMs, liveH) {
  const backoff = Math.min(4e3, 250 * 2 ** Math.min(failed, 4));
  if (nowMs - lastAskMs < (failed > 0 ? backoff : 0)) return null;
  const w = windowOf(vp);
  const from = Math.max(0, w.from_h);
  const covered = held !== null && held.col_us === vp.colUs && held.from_h <= from && held.to_h >= w.to_h;
  if (!covered) {
    if (nowMs - lastAskMs < 250) return null;
    const half = Math.floor(vp.width / 2) * vp.colUs;
    return { from_h: Math.max(0, w.from_h - half), to_h: w.to_h + half };
  }
  if (liveH !== null && nowMs - lastAskMs >= MARKS_REFRESH_MS) return { from_h: Math.max(from, liveH - 1e6), to_h: w.to_h };
  return null;
}

// src/panes/timeline/render.ts
var colPx = (dpr) => Math.max(1, Math.round(dpr));
var columnsFor = (devWidth, dpr) => Math.max(1, Math.floor(devWidth / colPx(dpr)));
var cssXOf = (vp, h2, dpr) => (h2 / vp.colUs - vp.left) * colPx(dpr) / dpr;
var columnAtCss = (x, dpr) => Math.floor(x * dpr / colPx(dpr));
function rowState(w) {
  return { ref: null, idx: new Float64Array(w).fill(Number.NaN), col: new Array(w).fill(null), settled: new Uint8Array(w), seen: new Uint32Array(w), dirty: new Uint8Array(w), want: new Array(w).fill(null), wantSet: new Uint8Array(w) };
}
var VERDICT_STYLE = /* @__PURE__ */ new Map([
  ["late", { kind: "hatch", tok: "warn" }],
  ["stale", { kind: "dots", tok: "warn" }],
  ["uncovered", { kind: "dots", tok: "muted" }],
  ["missing", { kind: "outline", tok: "bad" }],
  ["other owner", { kind: "solid", tok: "other" }],
  ["commit_stop", { kind: "dots", tok: "warn" }],
  ["differ", { kind: "solid", tok: "bad" }]
]);
var ENV_MAX_G = 8;
var TimelineRenderer = class {
  constructor(canvas) {
    this.canvas = canvas;
  }
  rows = [];
  states = [];
  vp = null;
  key = "";
  // size, DPR, tokens and rows: a change repaints everything
  gen = 0;
  scratch = document.createElement("canvas");
  img = null;
  words = new Uint32Array(0);
  wordOf = /* @__PURE__ */ new Map();
  patterns = /* @__PURE__ */ new Map();
  /** Set to repaint everything on the next paint (a theme change, a reset). */
  stale = true;
  /** Paint `cache` for `rows` in `vp`; `vp.width` must be columnsFor(canvas.width, dpr). A row shows its track and
   *  node in `opts.set` (absent or null: the one set held, tiles.ts `tileOf`). */
  paint(dpr, t2, cache, rows, vp, opts = {}) {
    const ctx = this.canvas.getContext("2d");
    if (ctx === null) throw new Error("no 2d context");
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.imageSmoothingEnabled = false;
    const cp = colPx(dpr);
    const key = `${this.canvas.width}x${this.canvas.height}@${dpr}|${Object.values(t2).join(",")}|${rows.map((r) => `${r.key}:${r.y}:${r.h}`).join(";")}|${vp.width}|${vp.colUs}`;
    const prev = this.vp;
    let full = this.stale || opts.full === true || key !== this.key || prev === null;
    let blit = 0;
    if (!full && prev !== null && prev.left !== vp.left) {
      const d = vp.left - prev.left;
      if (Math.abs(d) >= vp.width) full = true;
      else blit = d;
    }
    if (full) {
      this.key = key;
      this.rows = rows;
      this.states = rows.map(() => rowState(vp.width));
      this.wordOf.clear();
      this.patterns.clear();
      this.scratch.width = vp.width * cp;
      this.scratch.height = Math.max(1, rows.length);
      this.img = new ImageData(vp.width * cp, 1);
      this.words = new Uint32Array(this.img.data.buffer);
      ctx.fillStyle = t2.bg;
      ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
      this.stale = false;
    } else if (blit !== 0) this.scroll(ctx, t2, blit, cp, vp.width);
    this.vp = vp;
    if (full || blit !== 0) this.ruler(ctx, this.canvas, t2, vp, dpr);
    let columns = 0;
    for (let i = 0; i < this.rows.length; i++) {
      const row = this.rows[i];
      const st = this.states[i];
      if (row === void 0 || st === void 0) continue;
      const ct = row.node === null ? void 0 : tileOf(cache, row.track, row.node, opts.set ?? null);
      const tr = ct !== void 0 && ct.colUs === vp.colUs ? ct : null;
      if (!full && blit === 0 && tr === st.ref) continue;
      st.ref = tr;
      columns += this.paintRow(ctx, t2, i, row, st, tr, vp, dpr);
    }
    return { columns, full, blit };
  }
  /** Move the bitmap and the per-column state by d columns (d > 0: the view moved right, the content moves left). */
  scroll(ctx, t2, d, cp, w) {
    const W = w * cp;
    const H = this.canvas.height;
    const dx = d * cp;
    if (d > 0) ctx.drawImage(this.canvas, dx, 0, W - dx, H, 0, 0, W - dx, H);
    else ctx.drawImage(this.canvas, 0, 0, W + dx, H, -dx, 0, W + dx, H);
    ctx.fillStyle = t2.bg;
    if (d > 0) ctx.fillRect(W - dx, 0, this.canvas.width - (W - dx), H);
    else ctx.fillRect(0, 0, -dx, H);
    for (const st of this.states) {
      shiftArr(st.idx, d, w);
      shiftArr(st.settled, d, w);
      shiftArr(st.col, d, w);
      for (let s2 = 0; s2 < w; s2++) {
        if (d > 0 ? s2 >= w - d : s2 < -d) {
          st.idx[s2] = Number.NaN;
          st.col[s2] = null;
          st.settled[s2] = 0;
        }
      }
    }
  }
  paintRow(ctx, t2, i, row, st, tr, vp, dpr) {
    const w = vp.width;
    const g = ++this.gen;
    const mark2 = (c, settled) => {
      const k = Math.round(c.from_h / vp.colUs);
      const s3 = k - vp.left;
      if (s3 < 0 || s3 >= w) return;
      st.seen[s3] = g;
      st.want[s3] = c;
      st.wantSet[s3] = settled;
      if (st.idx[s3] !== k || st.col[s3] !== c || st.settled[s3] !== settled) st.dirty[s3] = 1;
    };
    if (tr !== null) {
      for (const c of tr.settled.values()) mark2(c, 1);
      for (const c of tr.unsettled) mark2(c, 0);
    }
    let n = 0;
    for (let s3 = 0; s3 < w; s3++) {
      if (st.seen[s3] !== g) {
        st.want[s3] = null;
        st.wantSet[s3] = 0;
        if (st.col[s3] !== null || st.idx[s3] !== vp.left + s3) st.dirty[s3] = 1;
      }
    }
    let s2 = 0;
    while (s2 < w) {
      if (st.dirty[s2] !== 1) {
        s2++;
        continue;
      }
      let e = s2;
      while (e < w && st.dirty[e] === 1) {
        st.dirty[e] = 0;
        st.idx[e] = vp.left + e;
        st.col[e] = st.want[e] ?? null;
        st.settled[e] = st.wantSet[e] ?? 0;
        e++;
      }
      this.paintRun(ctx, t2, i, row, st, s2, e, vp, dpr);
      n += e - s2;
      s2 = e;
    }
    return n;
  }
  paintRun(ctx, t2, i, row, st, s0, s1, vp, dpr) {
    const cp = colPx(dpr);
    const x0 = s0 * cp;
    const len = (s1 - s0) * cp;
    const y = Math.round(row.y * dpr);
    const h2 = Math.round((row.y + row.h) * dpr) - y;
    if (row.track === "light.predicted" || row.track === "light.observed") {
      const bg = this.word(t2.bg);
      for (let s2 = s0; s2 < s1; s2++) {
        const c = st.col[s2];
        const v = c === null || c === void 0 || c.colour === null || c.colour === void 0 ? bg : this.word(c.colour);
        this.words.fill(v, s2 * cp, (s2 + 1) * cp);
      }
      if (this.img !== null) {
        const sc = this.scratch.getContext("2d");
        if (sc === null) throw new Error("no 2d context");
        sc.putImageData(this.img, 0, i, x0, 0, len, 1);
        ctx.drawImage(this.scratch, x0, i, len, 1, x0, y, len, h2);
      }
      this.runs(st, s0, s1, (c) => c !== null && c.colour === null ? "hatch" : null, (a, b) => {
        ctx.fillStyle = this.pattern(ctx, "hatch", t2.axis, vp, cp);
        ctx.fillRect(a * cp, y, (b - a) * cp, h2);
      });
    } else {
      ctx.fillStyle = t2.bg;
      ctx.fillRect(x0, y, len, h2);
      if (row.track === "envl") this.envelope(ctx, t2, st, s0, s1, cp, y, h2);
      else
        this.runs(st, s0, s1, (c) => c === null || c.verdict === null || c.verdict === void 0 ? null : c.verdict, (a, b, v) => {
          const sty = VERDICT_STYLE.get(v);
          if (sty === void 0) return;
          const col = t2[sty.tok];
          if (sty.kind === "outline") {
            ctx.fillStyle = col;
            ctx.fillRect(a * cp, y, (b - a) * cp, 1);
            ctx.fillRect(a * cp, y + h2 - 1, (b - a) * cp, 1);
          } else {
            ctx.fillStyle = sty.kind === "solid" ? col : this.pattern(ctx, sty.kind, col, vp, cp);
            ctx.fillRect(a * cp, y, (b - a) * cp, h2);
          }
        });
    }
    this.runs(st, s0, s1, (c, settled) => c !== null && settled === 0 ? "u" : null, (a, b) => {
      ctx.fillStyle = t2.unsettled;
      ctx.fillRect(a * cp, y, (b - a) * cp, h2);
    });
  }
  /** min..max |a| per column on a log scale 0–8 g (log1p, so 0 g is the track's floor), one path, and the 1 g line. */
  envelope(ctx, t2, st, s0, s1, cp, y, h2) {
    const yOf = (a) => y + h2 - Math.log1p(Math.max(0, Math.min(ENV_MAX_G, a))) / Math.log1p(ENV_MAX_G) * h2;
    ctx.beginPath();
    for (let s2 = s0; s2 < s1; s2++) {
      const e = st.col[s2]?.env;
      if (e === void 0) continue;
      const top2 = Math.round(yOf(e.max));
      ctx.rect(s2 * cp, top2, cp, Math.max(1, Math.round(yOf(e.min)) - top2));
    }
    ctx.fillStyle = t2.muted;
    ctx.fill();
    ctx.fillStyle = t2.grid;
    ctx.fillRect(s0 * cp, Math.round(yOf(1)), (s1 - s0) * cp, 1);
  }
  /** Calls draw(a, b, key) for each maximal run [a, b) of equal non-null keys inside [s0, s1). */
  runs(st, s0, s1, keyOf2, draw) {
    let a = s0;
    let cur = null;
    for (let s2 = s0; s2 <= s1; s2++) {
      const k = s2 < s1 ? keyOf2(st.col[s2] ?? null, st.settled[s2] ?? 0) : null;
      if (k === cur) continue;
      if (cur !== null) draw(a, s2, cur);
      cur = k;
      a = s2;
    }
  }
  /** Colours that were not "#rrggbb" (a theme token in another form): painted mid grey and counted, not hidden. */
  badColours = 0;
  word(hex) {
    let v = this.wordOf.get(hex);
    if (v === void 0) {
      try {
        v = rgbaWord(hex);
      } catch {
        this.badColours += 1;
        v = rgbaWord("#808080");
      }
      this.wordOf.set(hex, v);
    }
    return v;
  }
  /** A hatch or dot pattern in `ink` on transparent, anchored to the absolute column grid (so a blit and a full
   *  repaint give the same pixels). */
  pattern(ctx, kind, ink2, vp, cp) {
    const key = `${kind}|${ink2}`;
    let p = this.patterns.get(key);
    if (p === void 0) {
      const c = document.createElement("canvas");
      c.width = 8;
      c.height = 8;
      const g = c.getContext("2d");
      if (g !== null) {
        g.strokeStyle = ink2;
        g.fillStyle = ink2;
        if (kind === "hatch") {
          g.lineWidth = 2;
          g.beginPath();
          g.moveTo(-1, 9);
          g.lineTo(9, -1);
          g.stroke();
        } else {
          g.fillRect(1, 1, 2, 2);
          g.fillRect(5, 5, 2, 2);
        }
      }
      p = ctx.createPattern(c, "repeat");
      this.patterns.set(key, p);
    }
    if (p === null) return ink2;
    p.setTransform(new DOMMatrix([1, 0, 0, 1, -(vp.left * cp % 8 + 8) % 8, 0]));
    return p;
  }
  /** The seconds strip, on its own canvas so it can stay pinned while the lanes scroll. */
  paintRuler(canvas, dpr, t2, vp) {
    const ctx = canvas.getContext("2d");
    if (ctx === null || canvas.width === 0) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.imageSmoothingEnabled = false;
    this.ruler(ctx, canvas, t2, vp, dpr);
  }
  /** The ruler: studio time in seconds, a tick at least 80 CSS px apart. */
  ruler(ctx, canvas, t2, vp, dpr) {
    const cp = colPx(dpr);
    const W = vp.width * cp;
    const H = Math.round(RULER_H * dpr);
    ctx.fillStyle = t2.bg;
    ctx.fillRect(0, 0, canvas.width, H);
    ctx.fillStyle = t2.axis;
    ctx.fillRect(0, H - 1, W, 1);
    const minUs = 80 * dpr / cp * vp.colUs;
    let step = 1;
    for (const m of [1, 2, 5]) for (let e = 0; e < 12; e++) if (m * 10 ** e >= minUs && (step === 1 || m * 10 ** e < step)) step = m * 10 ** e;
    const decimals = Math.max(0, 6 - Math.floor(Math.log10(step)));
    ctx.font = `${Math.round(10 * dpr)}px ui-monospace, monospace`;
    ctx.textBaseline = "top";
    ctx.textAlign = "left";
    const from = vp.left * vp.colUs;
    const to = (vp.left + vp.width) * vp.colUs;
    for (let h2 = Math.max(0, Math.ceil(from / step) * step); h2 < to; h2 += step) {
      const x = Math.round((h2 / vp.colUs - vp.left) * cp);
      ctx.fillStyle = t2.axis;
      ctx.fillRect(x, H - Math.round(6 * dpr), 1, Math.round(6 * dpr));
      ctx.fillStyle = t2.text;
      ctx.fillText((h2 / 1e6).toFixed(decimals), x + Math.round(3 * dpr), Math.round(3 * dpr));
    }
  }
};
function shiftArr(a, d, w) {
  if (d > 0) a.copyWithin(0, d, w);
  else a.copyWithin(-d, 0, w + d);
}

// src/panes/timeline/marks.ts
var rowKey = (m) => m.track === "commands" ? commandRowKey(m.cls) : m.node === null ? m.track : `${m.track}#${m.node}`;
var BEAT_TRACKS = ["beat.juggle", "beat.music"];
var isStepBeat = (m) => BEAT_TRACKS.includes(m.track) && m.kind === "beat" && m.style !== "truth";
function beatStep(marks2, at2, dir) {
  let best = null;
  for (const m of marks2) {
    if (!isStepBeat(m)) continue;
    if (dir === 1 ? m.h > at2 && (best === null || m.h < best) : m.h < at2 && (best === null || m.h > best)) best = m.h;
  }
  return best;
}
function markAt(marks2, row, vp, x, dpr) {
  let best = null;
  for (const m of marks2) {
    if (rowKey(m) !== row.key) continue;
    const x1 = cssXOf(vp, m.h, dpr);
    const x2 = m.to_h === void 0 ? x1 : cssXOf(vp, m.to_h, dpr);
    const d = x < x1 ? x1 - x : x > x2 ? x - x2 : 0;
    if (d <= 4 && (best === null || d < best.d)) best = { m, d };
  }
  return best?.m ?? null;
}
function commandChains(marks2) {
  const out = /* @__PURE__ */ new Map();
  for (const m of marks2) {
    const k = m.track === "commands" && m.cmd_seq !== void 0 ? commandRowKey(m.cls) : null;
    if (k === null || m.cmd_seq === void 0) continue;
    const key = `${k}|${m.cls ?? ""}|${m.cmd_seq}`;
    const c = out.get(key);
    if (c === void 0) out.set(key, [m]);
    else c.push(m);
  }
  for (const c of out.values()) c.sort((a, b) => a.h - b.h);
  return out;
}
var isHard = (m) => m.style === "hard" || m.kind === "mapupd" && m.style === "hollow";
function ink(t2, m) {
  if (m.provisional || m.style === "truth") return t2.muted;
  if (isHard(m)) return t2.bad;
  if (m.style === "continuous") return t2.warn;
  return t2.text;
}
function drawMarks(f, t2, vp, rows, marks2) {
  const ctx = f.ctx;
  ctx.clearRect(0, 0, f.cssWidth, f.cssHeight);
  const byKey = /* @__PURE__ */ new Map();
  for (const r of rows) byKey.set(r.key, r);
  ctx.font = "10px ui-monospace, monospace";
  ctx.textBaseline = "middle";
  let n = 0;
  ctx.lineWidth = 1;
  for (const [key, c] of commandChains(marks2)) {
    const r = byKey.get(key.slice(0, key.indexOf("|")));
    const a = c[0];
    const z = c.at(-1);
    if (r === void 0 || a === void 0 || z === void 0 || c.length < 2) continue;
    const y = r.y + 2.5;
    ctx.strokeStyle = t2.muted;
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(cssXOf(vp, a.h, f.dpr), y);
    ctx.lineTo(cssXOf(vp, z.h, f.dpr), y);
    ctx.stroke();
  }
  for (const m of marks2) {
    const k = rowKey(m);
    const r = k === null ? void 0 : byKey.get(k);
    if (r === void 0) continue;
    const x = cssXOf(vp, m.h, f.dpr);
    const x2 = m.to_h === void 0 ? x : cssXOf(vp, m.to_h, f.dpr);
    const xk = cssXOf(vp, m.known_h, f.dpr);
    if (Math.max(x2, xk) < 0 || x > f.cssWidth + 2) continue;
    const c = ink(t2, m);
    const mid = r.y + r.h / 2;
    if (m.track === "ruler" && m.kind === "epoch" && m.to_h === void 0) {
      const xs = Math.round(x) + 0.5;
      ctx.strokeStyle = t2.muted;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 2]);
      ctx.beginPath();
      ctx.moveTo(xs, 0);
      ctx.lineTo(xs, f.cssHeight);
      ctx.stroke();
    }
    ctx.strokeStyle = c;
    ctx.fillStyle = c;
    ctx.lineWidth = m.style === "cycle" ? 2 : 1;
    ctx.setLineDash(m.provisional ? [2, 2] : []);
    if (m.to_h !== void 0) {
      if (m.style === "hollow") ctx.strokeRect(x + 0.5, r.y + 1.5, Math.max(1, x2 - x - 1), r.h - 3);
      else {
        ctx.globalAlpha = 0.35;
        ctx.fillRect(x, r.y + 1, Math.max(1, x2 - x), r.h - 2);
        ctx.globalAlpha = 1;
      }
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, r.y, Math.max(0, x2 - x), r.h);
      ctx.clip();
      ctx.fillStyle = t2.text;
      ctx.fillText(m.text, x + 2, mid);
      ctx.restore();
    } else {
      const xs = Math.round(x) + 0.5;
      ctx.beginPath();
      ctx.moveTo(xs, r.y + 1);
      ctx.lineTo(xs, r.y + r.h - 1);
      ctx.stroke();
      if (m.style === "hollow") {
        ctx.strokeRect(xs - 2, mid - 2, 4, 4);
      }
      const label = m.n > 1 ? `${m.text} \xD7${m.n}` : m.text;
      if (label !== "") ctx.fillText(label, xs + 2, mid);
    }
    if (m.known_h > m.h) {
      ctx.setLineDash([]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, r.y + r.h - 1.5);
      ctx.lineTo(xk, r.y + r.h - 1.5);
      ctx.stroke();
    }
    n += 1;
  }
  ctx.setLineDash([]);
  return n;
}

// src/panes/timeline/compare.ts
function columnsOf(cache, node, colUs, set) {
  const t2 = tileOf(cache, "cmp", node, set);
  if (t2 === void 0 || t2.colUs !== colUs) return [];
  const byFrom = new Map(t2.settled);
  for (const c of t2.unsettled) if (!byFrom.has(c.from_h)) byFrom.set(c.from_h, c);
  return [...byFrom.values()].sort((a, b) => a.from_h - b.from_h);
}
function cmpSpans(cache, nodes, colUs, within, set = null) {
  const out = [];
  for (const node of nodes) {
    let cur = null;
    const close = () => {
      if (cur !== null && (within === void 0 || cur.to_h > within.from_h && cur.from_h < within.to_h)) out.push({ node, ...cur });
      cur = null;
    };
    for (const c of columnsOf(cache, node, colUs, set)) {
      const v = c.verdict ?? null;
      if (cur !== null && (v !== cur.verdict || c.from_h !== cur.to_h)) close();
      if (v === null || v === "equal") continue;
      if (cur === null) cur = { verdict: v, from_h: c.from_h, to_h: c.to_h };
      else cur.to_h = c.to_h;
    }
    close();
  }
  return out.sort((a, b) => a.from_h - b.from_h || a.node - b.node);
}
var ALWAYS = ["differ", "missing", "late", "uncovered"];
var SOMETIMES = ["stale", "other owner", "commit_stop", "edge"];
function cmpHeader(cache, nodes, colUs, window2, set = null) {
  if (!nodes.some((n2) => tileOf(cache, "cmp", n2, set)?.colUs === colUs)) return "";
  const n = /* @__PURE__ */ new Map();
  for (const s2 of cmpSpans(cache, nodes, colUs, window2, set)) n.set(s2.verdict, (n.get(s2.verdict) ?? 0) + 1);
  const parts = [...ALWAYS.map((v) => `${n.get(v) ?? 0} ${v}`), ...SOMETIMES.filter((v) => (n.get(v) ?? 0) > 0).map((v) => `${n.get(v) ?? 0} ${v === "commit_stop" ? "commit stop" : v}`)];
  return `cmp: ${parts.join(" \xB7 ")}`;
}
function nextCmp(cache, nodes, colUs, after, set = null) {
  return cmpSpans(cache, nodes, colUs, void 0, set).find((s2) => s2.verdict !== "edge" && s2.from_h > after) ?? null;
}

// src/panes/timeline/pane.ts
var MIN_PAINT_MS = 1e3 / 30;
var EVICT_MS = 1e3;
function timelinePane(store, opts) {
  return {
    id: "timeline",
    title: "Timeline",
    region: "bottom",
    order: 30,
    mount: (el5) => {
      const head = document.createElement("div");
      head.className = "timeline-head";
      const info = document.createElement("span");
      const cmpInfo = document.createElement("span");
      cmpInfo.className = "timeline-cmp";
      const navInfo = document.createElement("span");
      navInfo.className = "timeline-nav";
      const liveBtn = document.createElement("button");
      liveBtn.textContent = "LIVE";
      liveBtn.className = "timeline-live";
      const hoverInfo = document.createElement("span");
      hoverInfo.className = "timeline-hover";
      const outInfo = document.createElement("span");
      outInfo.className = "timeline-outside";
      head.append(info, outInfo, cmpInfo, navInfo, hoverInfo, liveBtn);
      const body = document.createElement("div");
      body.className = "timeline-body";
      const rulerBar = document.createElement("div");
      rulerBar.className = "timeline-ruler";
      rulerBar.style.height = `${RULER_H}px`;
      rulerBar.style.marginBottom = `-${RULER_H}px`;
      const rulerGap = document.createElement("div");
      rulerGap.className = "timeline-ruler-gap";
      const rulerCv = document.createElement("canvas");
      rulerCv.className = "timeline-ruler-cv";
      rulerBar.append(rulerGap, rulerCv);
      const lanes = document.createElement("div");
      lanes.className = "timeline-lanes";
      const gutter2 = document.createElement("div");
      gutter2.className = "timeline-gutter";
      const wrap = document.createElement("div");
      wrap.className = "timeline-canvas";
      const base2 = document.createElement("canvas");
      const marksCv = document.createElement("canvas");
      marksCv.className = "timeline-marks";
      const over = document.createElement("canvas");
      over.className = "timeline-overlay";
      wrap.append(base2, marksCv, over);
      lanes.append(gutter2, wrap);
      body.append(rulerBar, lanes);
      el5.classList.add("timeline");
      el5.append(head, body);
      el5.style.display = "flex";
      el5.style.flexDirection = "column";
      el5.style.overflow = "hidden";
      el5.style.height = "100%";
      el5.style.minHeight = "0";
      body.tabIndex = 0;
      const renderer = new TimelineRenderer(base2);
      let rows = [];
      let rowsKey = "";
      let rowsSet = null;
      const shownSet = () => opts.set?.() ?? null;
      let height = 0;
      let baseFit = null;
      let overFit = null;
      let stopFits = null;
      let rulerFit = null;
      let marksFit = null;
      let marksKey = "";
      let lastMarksAsk = -Infinity;
      let colUs = ZOOM_STEPS[0] ?? 2e3;
      let vp = null;
      let following = true;
      let prevTake = null;
      let plan = newPlan(colUs);
      let lastPaint = -Infinity;
      let lastEvict = -Infinity;
      let hover = null;
      let drag = null;
      let wheelAcc = 0;
      let panAcc = 0;
      let tokens = canvasTokens();
      const themeObs = new MutationObserver(() => {
        tokens = canvasTokens();
      });
      themeObs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class", "style"] });
      const scheme = matchMedia("(prefers-color-scheme: dark)");
      const onScheme = () => {
        tokens = canvasTokens();
      };
      scheme.addEventListener("change", onScheme);
      let raf = 0;
      let alive = true;
      let labelsKey = "";
      let cmpCache = null;
      let cmpKey = "";
      const refit = (h2) => {
        stopFits?.();
        const a = autoFit(base2, (f) => {
          baseFit = f;
          renderer.stale = true;
        }, { height: h2 });
        const b = autoFit(over, (f) => {
          overFit = f;
        }, { height: h2 });
        const m = autoFit(marksCv, (f) => {
          marksFit = f;
          marksKey = "";
        }, { height: h2 });
        const u = autoFit(rulerCv, (f) => {
          rulerFit = f;
        }, { height: RULER_H });
        stopFits = () => {
          a();
          b();
          m();
          u();
        };
      };
      const relayout = () => {
        const l = layoutRows(opts.nodes(), opts.hidden);
        const set = shownSet();
        const key = `${set ?? ""}|${l.rows.map((r) => r.key).join(",")}`;
        if (key === rowsKey && l.height === height) return;
        if (key !== rowsKey) plan = newPlan(colUs);
        if (set !== rowsSet) {
          store.drop();
          opts.marks?.drop();
        }
        rowsSet = set;
        rows = l.rows;
        rowsKey = key;
        if (l.height !== height) {
          height = l.height;
          refit(height);
        }
      };
      const labels = () => {
        const cache = store.get();
        const tileSet = (r) => r.node === null ? void 0 : tileOf(cache, r.track, r.node, rowsSet)?.set;
        const key = rows.map((r) => `${r.key}:${tileSet(r) ?? ""}`).join(",");
        if (key === labelsKey) return;
        labelsKey = key;
        gutter2.replaceChildren(
          ...rows.map((r) => {
            const d = document.createElement("div");
            d.className = "timeline-label";
            d.style.top = `${r.y}px`;
            d.style.height = `${r.h}px`;
            const set = tileSet(r);
            d.textContent = r.node === null ? `${TRACK_TITLE[r.track]}${r.sub === void 0 ? "" : ` \xB7 ${r.sub}`}` : `n${r.node} ${TRACK_TITLE[r.track]}${set === void 0 ? "" : ` \xB7 ${set}`}`;
            return d;
          })
        );
        gutter2.style.height = `${height}px`;
      };
      const paint = (now) => {
        const t0 = performance.now();
        relayout();
        const f = baseFit;
        if (f === null) return;
        const width = columnsFor(base2.width, f.dpr);
        const liveH = opts.live?.() ?? null;
        if (opts.transport !== void 0) {
          const st = opts.transport();
          if (st === "run" && prevTake !== "run" && prevTake !== "pause") following = true;
          prevTake = st;
        }
        if (following && liveH !== null) vp = follow(colUs, width, liveH);
        else if (vp === null) vp = { colUs, width, left: Math.floor((opts.playhead?.() ?? 0) / colUs) - Math.floor(width / 2) };
        else vp = { ...vp, colUs, width };
        if (now - lastEvict >= EVICT_MS) {
          lastEvict = now;
          store.evict(keepSpan(vp));
          opts.marks?.evict(keepSpan(vp));
        }
        const nodes = [...opts.nodes()];
        if (nodes.length > 0) {
          const p = planFetch(store.get(), vp, plan, now, following ? liveH : null);
          plan = p.state;
          const col = vp.colUs;
          for (const s0 of p.spans) {
            const s2 = clipToWindow(s0, store.window, col);
            if (s2 === null) continue;
            const unask = () => {
              plan = forget(plan, s2, col);
            };
            store.fetch({ tracks: NODE_TRACKS, nodes, from_h: s2.from_h, to_h: s2.to_h, col_us: col, ...rowsSet === null ? {} : { set: rowsSet } }).then((ok) => {
              if (!ok) unask();
            }, unask);
          }
        }
        const stats = renderer.paint(f.dpr, tokens, store.get(), rows.filter((r) => isTileTrack(r.track)), vp, { full: opts.fullRepaint === true, set: rowsSet });
        if (rulerFit !== null) renderer.paintRuler(rulerCv, rulerFit.dpr, tokens, vp);
        marksLayer(now, nodes, liveH);
        overlay(liveH);
        labels();
        const live = following && liveH !== null;
        const txt = `${vp.colUs / 1e3} ms / column${live ? " \xB7 following" : ""}${opts.knowledge?.() === "hindsight" ? " \xB7 hindsight" : ""}`;
        if (info.textContent !== txt) info.textContent = txt;
        const vw = store.window ?? opts.marks?.viewWindow ?? null;
        const out = vw !== null && windowOf(vp).from_h < vw.from_h ? `\xB7 before ${(vw.from_h / 1e6).toFixed(1)} s: ${outsideText(vw)}` : "";
        if (outInfo.textContent !== out) outInfo.textContent = out;
        const cache = store.get();
        const ck = `${vp.left}|${vp.colUs}|${vp.width}|${nodes.join(",")}|${rowsSet ?? ""}`;
        if (cache !== cmpCache || ck !== cmpKey) {
          cmpCache = cache;
          cmpKey = ck;
          const cmp = opts.hidden?.has("cmp") === true ? "" : cmpHeader(cache, nodes, vp.colUs, windowOf(vp), rowsSet);
          if (cmpInfo.textContent !== cmp) cmpInfo.textContent = cmp;
        }
        liveBtn.disabled = live || liveH === null;
        const pressed = following ? "true" : "false";
        if (liveBtn.getAttribute("aria-pressed") !== pressed) liveBtn.setAttribute("aria-pressed", pressed);
        opts.onPaint?.(stats, performance.now() - t0);
      };
      const marksLayer = (now, nodes, liveH) => {
        const ms = opts.marks;
        const v = vp;
        if (ms === void 0 || v === null) return;
        const cur = ms.get();
        if (!ms.busy()) {
          const span0 = marksPlan(v, cur.window, lastMarksAsk, ms.failed, now, following ? liveH : null);
          const span = span0 === null ? null : clipToWindow(span0, ms.viewWindow, v.colUs);
          if (span0 !== null && span === null) lastMarksAsk = now;
          if (span !== null) {
            lastMarksAsk = now;
            const hidden = opts.hidden ?? /* @__PURE__ */ new Set();
            const tracks = [...TAKE_MARK_TRACKS, ...NODE_MARK_TRACKS].filter((t2) => !hidden.has(t2));
            ms.fetch({ tracks, nodes, from_h: span.from_h, to_h: span.to_h, col_us: v.colUs, ...rowsSet === null ? {} : { set: rowsSet } });
          }
        }
        const mf = marksFit;
        if (mf === null) return;
        const key = `${v.left}|${v.colUs}|${v.width}|${rowsKey}|${Object.values(tokens).join(",")}`;
        if (key === marksKey && cur === lastMarks) return;
        marksKey = key;
        lastMarks = cur;
        drawMarks(mf, tokens, v, rows, cur.window !== null && cur.window.col_us === v.colUs ? cur.marks : []);
      };
      let lastMarks = null;
      const overlay = (liveH) => {
        const o = overFit;
        const v = vp;
        if (o === null || v === null) return;
        const t2 = tokens;
        const ctx = o.ctx;
        ctx.clearRect(0, 0, o.cssWidth, o.cssHeight);
        const sel = opts.selection?.get() ?? null;
        const vw = store.window ?? opts.marks?.viewWindow ?? null;
        if (vw !== null && windowOf(v).from_h < vw.from_h) {
          const x = Math.min(Math.max(cssXOf(v, vw.from_h, o.dpr), 0), o.cssWidth);
          ctx.fillStyle = t2.select;
          ctx.fillRect(0, 0, x, o.cssHeight);
          ctx.fillStyle = t2.muted;
          ctx.font = "11px sans-serif";
          if (x > 80) ctx.fillText(outsideText(vw), 4, 14);
        }
        if (sel !== null) {
          const a = cssXOf(v, sel.from_h, o.dpr);
          ctx.fillStyle = t2.select;
          ctx.fillRect(a, 0, cssXOf(v, sel.to_h, o.dpr) - a, o.cssHeight);
        }
        const line = (h2, colour, dash) => {
          const x = Math.round(cssXOf(v, h2, o.dpr)) + 0.5;
          if (x < 0 || x > o.cssWidth) return;
          ctx.setLineDash(dash);
          ctx.strokeStyle = colour;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(x, 0);
          ctx.lineTo(x, o.cssHeight);
          ctx.stroke();
        };
        if (liveH !== null) line(liveH, t2.text, [3, 3]);
        const ph = opts.playhead?.() ?? null;
        if (ph !== null) line(ph, t2.cursor, []);
        if (hover !== null) line(hAt(v, columnAtCss(hover.x, o.dpr)), t2.muted, [1, 2]);
        ctx.setLineDash([]);
      };
      const loop = (now) => {
        if (!alive) return;
        if (now - lastPaint >= MIN_PAINT_MS - 1) {
          lastPaint = now;
          paint(now);
        }
        raf = requestAnimationFrame(loop);
      };
      raf = requestAnimationFrame(loop);
      const local = (e) => {
        const r = over.getBoundingClientRect();
        return { x: e.clientX - r.left, y: e.clientY - r.top };
      };
      const hOfX = (x) => vp === null || overFit === null ? null : hAt(vp, columnAtCss(x, overFit.dpr));
      const zoomAt = (steps, clientX, clientY) => {
        if (vp === null || overFit === null || steps === 0) return;
        const r = over.getBoundingClientRect();
        moved();
        vp = zoomAbout(vp, steps, columnAtCss(clientX - r.left, overFit.dpr));
        colUs = vp.colUs;
      };
      let gesturing = false;
      let gScale = 1;
      let gAcc = 0;
      const onGesture = (e) => {
        e.preventDefault();
        const scale = Reflect.get(e, "scale");
        const clientX = Reflect.get(e, "clientX");
        const clientY = Reflect.get(e, "clientY");
        if (e.type === "gesturestart") {
          gesturing = true;
          gScale = typeof scale === "number" && scale > 0 ? scale : 1;
          gAcc = 0;
          return;
        }
        if (e.type === "gestureend") {
          gesturing = false;
          return;
        }
        if (typeof scale !== "number" || !(scale > 0) || typeof clientX !== "number" || typeof clientY !== "number") return;
        if (!gesturing) {
          gesturing = true;
          gScale = 1;
          gAcc = 0;
        }
        const prev = gScale;
        gScale = scale;
        gAcc += Math.log(scale / prev);
        const unit = Math.log(1.25);
        const steps = Math.trunc(gAcc / unit);
        if (steps === 0) return;
        gAcc -= steps * unit;
        zoomAt(-steps, clientX, clientY);
      };
      const onWheel = (e) => {
        if (vp === null || overFit === null) return;
        if (e.ctrlKey || e.metaKey) {
          e.preventDefault();
          if (gesturing || e.deltaY === 0) return;
          panAcc = 0;
          wheelAcc += e.deltaMode === 0 ? e.deltaY : e.deltaY * 100;
          const steps = Math.trunc(wheelAcc / 100);
          if (steps === 0) return;
          wheelAcc -= steps * 100;
          zoomAt(steps, e.clientX, e.clientY);
          return;
        }
        const ax = Math.abs(e.deltaX);
        const ay = Math.abs(e.deltaY);
        if (ay >= ax) {
          panAcc = 0;
          return;
        }
        e.preventDefault();
        wheelAcc = 0;
        const cssPerCol = colPx(overFit.dpr) / overFit.dpr;
        if (!(cssPerCol > 0)) return;
        panAcc += e.deltaMode === 0 ? e.deltaX : e.deltaX * 100;
        const cols = Math.trunc(panAcc / cssPerCol);
        if (cols === 0) return;
        panAcc -= cols * cssPerCol;
        following = false;
        moved();
        vp = pan(vp, -cols);
      };
      const onDown = (e) => {
        if (vp === null || e.button !== 0) return;
        const { x } = local(e);
        drag = { x0: x, left0: null, shift: e.shiftKey, moved: false, h0: hOfX(x) ?? 0 };
        try {
          over.setPointerCapture(e.pointerId);
        } catch {
        }
      };
      const onMove = (e) => {
        const { x, y } = local(e);
        const row = rows.find((r) => y >= r.y && y < r.y + r.h);
        hover = row === void 0 || row.node === null ? null : { x, node: row.node };
        if (row !== void 0 && row.node !== null) lastNode = row.node;
        const h2 = hOfX(x);
        if (row !== void 0 && row.node !== null && h2 !== null && drag === null) opts.probe?.(row.node, h2);
        const held = opts.marks?.get();
        const m = row !== void 0 && row.node === null && vp !== null && overFit !== null && held !== void 0 && held.window?.col_us === vp.colUs ? markAt(held.marks, row, vp, x, overFit.dpr) : null;
        showMark(m);
        if (drag === null || vp === null || overFit === null) return;
        if (Math.abs(x - drag.x0) >= 3) drag.moved = true;
        if (!drag.moved) return;
        if (drag.shift) {
          if (h2 !== null) opts.selection?.select({ from_h: Math.min(drag.h0, h2), to_h: Math.max(drag.h0, h2) + vp.colUs });
        } else {
          following = false;
          moved();
          if (drag.left0 === null) drag.left0 = vp.left;
          const cols = (x - drag.x0) * overFit.dpr / colPx(overFit.dpr);
          vp = pan({ ...vp, left: drag.left0 }, cols);
        }
      };
      const onUp = (e) => {
        const d = drag;
        drag = null;
        if (d === null || d.moved) return;
        moved();
        const h2 = hOfX(local(e).x);
        if (h2 !== null && opts.mode?.() === "replay") opts.scrub?.(h2);
      };
      let hovered = null;
      let lastNode = null;
      const showMark = (m) => {
        if (m === hovered) return;
        hovered = m;
        const sec2 = (h2) => (h2 / 1e6).toFixed(3);
        hoverInfo.textContent = m === null ? "" : `${m.kind} ${m.text}${m.n > 1 ? ` \xD7${m.n}` : ""} @ ${sec2(m.h)}${m.to_h === void 0 ? "" : `\u2013${sec2(m.to_h)}`} s \xB7 known ${sec2(m.known_h)} s${m.provisional ? " \xB7 provisional" : ""}`;
        opts.hoverMark?.(m);
      };
      const onLeave = () => {
        hover = null;
        showMark(null);
      };
      let lastJump = null;
      const anchor = (v) => {
        const w = windowOf(v);
        const ph = opts.mode?.() === "replay" ? opts.playhead?.() ?? null : null;
        const j = lastJump;
        if (j !== null && (ph === null || ph === j.ph || Math.abs(ph - j.h) <= 2 * v.colUs)) return j.h;
        return ph ?? Math.floor((w.from_h + w.to_h) / 2);
      };
      const jumpTo = (v, h2) => {
        lastJump = { h: h2, ph: opts.mode?.() === "replay" ? opts.playhead?.() ?? null : null };
        following = false;
        vp = { ...v, left: Math.floor(h2 / v.colUs) - Math.floor(v.width / 2) };
        if (opts.mode?.() === "replay") opts.scrub?.(h2);
      };
      const onKey = (e) => {
        if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
        const v = vp;
        if (v === null) return;
        if (e.key === "k" && opts.toggleKnowledge !== void 0) {
          e.preventDefault();
          if (!e.repeat) navInfo.textContent = opts.toggleKnowledge() ?? "";
        } else if (e.key === "n") {
          e.preventDefault();
          const s2 = opts.hidden?.has("cmp") === true ? null : nextCmp(store.get(), opts.nodes(), v.colUs, anchor(v), rowsSet);
          navInfo.textContent = s2 === null ? "n: none held" : "";
          if (s2 !== null) jumpTo(v, s2.from_h);
        } else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && opts.cursor !== void 0) {
          const nodes = opts.nodes();
          const node = hover?.node ?? (lastNode !== null && nodes.includes(lastNode) ? lastNode : nodes.length === 0 ? null : Math.min(...nodes));
          if (node === null) return;
          e.preventDefault();
          opts.cursor(e.key === "ArrowRight" ? "next" : "prev", node);
        } else if (e.key === "[" || e.key === "]") {
          e.preventDefault();
          const held = opts.marks?.get();
          const marks2 = held !== void 0 && held.window?.col_us === v.colUs ? held.marks : [];
          const h2 = beatStep(marks2, anchor(v), e.key === "]" ? 1 : -1);
          navInfo.textContent = h2 === null ? `${e.key}: none held` : "";
          if (h2 !== null) jumpTo(v, h2);
        }
      };
      body.addEventListener("keydown", onKey);
      liveBtn.addEventListener("click", () => {
        following = true;
        moved();
      });
      over.addEventListener("wheel", onWheel, { passive: false });
      over.addEventListener("gesturestart", onGesture, { passive: false });
      over.addEventListener("gesturechange", onGesture, { passive: false });
      over.addEventListener("gestureend", onGesture, { passive: false });
      over.addEventListener("pointerdown", onDown);
      over.addEventListener("pointermove", onMove);
      over.addEventListener("pointerup", onUp);
      over.addEventListener("pointerleave", onLeave);
      const moved = () => {
        lastJump = null;
        navInfo.textContent = "";
      };
      const offStore = store.listen((c) => {
        if (c.size === 0) plan = newPlan(colUs);
      });
      return () => {
        alive = false;
        cancelAnimationFrame(raf);
        stopFits?.();
        offStore();
        themeObs.disconnect();
        scheme.removeEventListener("change", onScheme);
      };
    }
  };
}

// src/panes/juggle/transportBinding.ts
var MIN_DELAY_US = 1e4;
var SHRINK_MS = 1e3;
var FAST_ASK_MS = 1e3;
var SCRUB_TOL_US = 2e4;
var SCRUB_GIVE_UP_MS = 3e3;
var Watermarks = class {
  m = /* @__PURE__ */ new Map();
  see(key, h2) {
    const o = this.m.get(key);
    if (o === void 0 || h2 > o) this.m.set(key, h2);
  }
  get(key) {
    return this.m.get(key) ?? null;
  }
  reset() {
    this.m.clear();
  }
};
var LiveDelay = class {
  d = MIN_DELAY_US;
  changedAt = -Infinity;
  peak = 0;
  // the largest need since the last change
  update(need, nowMs) {
    const n = Math.max(MIN_DELAY_US, need);
    this.peak = Math.max(this.peak, n);
    if (n > this.d) this.set(n, nowMs);
    else if (this.peak < this.d && nowMs - this.changedAt >= SHRINK_MS) this.set(this.peak, nowMs);
    return this.d;
  }
  set(v, nowMs) {
    this.d = v;
    this.changedAt = nowMs;
    this.peak = 0;
  }
  get() {
    return this.d;
  }
};
function fullyKnown(s2, light) {
  return light === "predicted" || s2.balls.every((b) => b.known);
}
var TransportBinding = class {
  rep = null;
  repAt = 0;
  marks = new Watermarks();
  delay = new LiveDelay();
  scrub = null;
  lastFastAsk = -Infinity;
  lastPh = null;
  lastFull = null;
  // the newest fully known sample seen
  maxCut = -Infinity;
  cursor = null;
  ep = 0;
  // bumped by a reset, a scrub and a running report: a step answer asked before is stale
  know = "as known";
  own = null;
  // the views' own playhead in hindsight (and while a pre-pass runs)
  /** A transport report and the animation timestamp (ms) it arrived at; "scrubbed" when it completes a scrub (the
   *  caller then clears the views' held samples) or gives one up. */
  report(r, animMs) {
    this.rep = r;
    this.repAt = animMs;
    const hindsight = this.know === "hindsight";
    if (r.running && !hindsight) {
      this.cursor = null;
      this.ep += 1;
    }
    const s2 = this.scrub;
    let out = null;
    if (s2 !== null) {
      const ran = r.running ? Math.abs(r.speed) * Math.max(0, animMs - s2.at) * 1e3 : 0;
      if (Math.abs(r.h - s2.to) <= SCRUB_TOL_US + ran || animMs - s2.at >= SCRUB_GIVE_UP_MS) {
        this.scrub = null;
        this.reset();
        out = "scrubbed";
      }
    }
    const done = this.hindsightEnd() !== null;
    if (this.know === "prepass" && r.mode !== "replay") {
      this.leaveHindsight();
      out = "scrubbed";
    } else if (this.know === "prepass" && done && this.scrub === null) {
      this.know = "hindsight";
      this.reset();
      this.own = Math.min(this.own ?? 0, this.hindsightEnd() ?? 0);
      out = "scrubbed";
    } else if (hindsight && !done) {
      this.leaveHindsight();
      out = "scrubbed";
    }
    return out;
  }
  leaveHindsight() {
    this.know = "as known";
    this.own = null;
    this.reset();
  }
  /** `end_h` while the take is a finished replay (hindsight is offered), else null. */
  hindsightEnd() {
    const r = this.rep;
    return r !== null && r.mode === "replay" && r.finished === true && r.end_h !== void 0 && r.end_h !== null ? r.end_h : null;
  }
  /** The knowledge mode the views paint in (a pre-pass still paints as known). */
  knowledge() {
    return this.know === "hindsight" ? "hindsight" : "as known";
  }
  /** The cut the views' queries carry: `end_h` in hindsight, else null (the engine's h, their default). */
  cut() {
    return this.know === "hindsight" ? this.hindsightEnd() : null;
  }
  /** `k` (P6 §9.2): as known ↔ hindsight; on an unfinished replay, the fast pre-pass first (a seek to `end_h`). */
  toggleKnowledge(animMs) {
    if (this.know !== "as known") {
      this.leaveHindsight();
      return { kind: "as known" };
    }
    const r = this.rep;
    if (r === null || r.mode !== "replay") return { kind: "refused", why: "hindsight: replay only" };
    if (this.scrub !== null) return { kind: "refused", why: "hindsight: wait for the scrub" };
    const own = this.cursor ?? this.viewPlayhead(animMs) ?? 0;
    const end = this.hindsightEnd();
    if (end !== null) {
      this.know = "hindsight";
      this.reset();
      this.own = Math.min(own, end);
      return { kind: "hindsight" };
    }
    if (r.end_h === void 0 || r.end_h === null) return { kind: "refused", why: "hindsight: the take's end is not known yet" };
    this.know = "prepass";
    this.own = own;
    this.scrub = { to: r.end_h, at: animMs };
    this.cursor = null;
    this.ep += 1;
    return { kind: "prepass", seek: r.end_h };
  }
  /** In hindsight a scrub intent moves the views' own playhead (no seek: a seek back ends `finished`), clamped to
   *  `end_h`; what the views held for the old position is forgotten (the caller clears the paint store); true when it
   *  did, false when the caller sends the seek. */
  moveOwn(h2) {
    if (this.know !== "hindsight") return false;
    this.reset();
    this.own = Math.min(h2, this.hindsightEnd() ?? h2);
    return true;
  }
  /** Forget what the views showed (a scrub, a jump, a new take). */
  reset() {
    this.marks.reset();
    this.lastFull = null;
    this.lastPh = null;
    this.maxCut = -Infinity;
    this.cursor = null;
    this.ep += 1;
  }
  /** Changes whenever what a step answer was asked against is gone (a reset, a scrub, the transport ran). */
  epoch() {
    return this.ep;
  }
  /** The inspection cursor (paused only: refused while running or scrubbing); false when refused. */
  setCursor(h2) {
    if (this.know === "hindsight") {
      this.own = Math.min(h2, this.hindsightEnd() ?? h2);
      this.ep += 1;
      return true;
    }
    if (this.rep === null || this.rep.running || this.scrub !== null) return false;
    this.cursor = h2;
    return true;
  }
  getCursor() {
    return this.cursor;
  }
  /** Paused (with a transport report): the inspection cursor's keys apply. */
  paused() {
    if (this.know === "hindsight") return true;
    return this.rep !== null && !this.rep.running && this.scrub === null;
  }
  mode() {
    return this.rep?.mode ?? null;
  }
  /** The transport position at an animation timestamp (smoothing on screen only). */
  transportAt(animMs) {
    const r = this.rep;
    if (r === null) return null;
    return r.running && r.mode !== "fast" ? r.h + Math.round(r.speed * (animMs - this.repAt) * 1e3) : r.h;
  }
  /** The juggle view's samples were seen: the watermarks move on (never back) and the live delay is read from the
   *  newest sample (cut − h_g). */
  see(samples, animMs) {
    if (samples.length === 0) {
      this.reset();
      return;
    }
    const newest = samples.at(-1);
    if (newest !== void 0 && newest.cut < this.maxCut) this.reset();
    for (const s2 of samples) {
      this.maxCut = Math.max(this.maxCut, s2.cut);
      this.marks.see("predicted", s2.h_g);
      if (fullyKnown(s2, "observed")) {
        this.marks.see("observed", s2.h_g);
        if (this.lastFull === null || s2.h_g >= this.lastFull.h_g) this.lastFull = s2;
      }
    }
    if (newest !== void 0 && this.delayed()) this.delay.update(newest.cut - newest.h_g, animMs);
  }
  watermark(light) {
    return this.marks.get(light === "predicted" ? "predicted" : "observed");
  }
  /** Live, and replay as known: the views run behind the transport by the engine's live delay (L34). */
  delayed() {
    const m = this.rep?.mode;
    return m === "live" || m === "replay" && this.know !== "hindsight";
  }
  /** The views' playhead at an animation timestamp, without changing anything (the timeline's line). */
  viewPlayhead(animMs) {
    if (this.know === "hindsight") return this.own;
    if (this.scrub !== null) return this.lastPh;
    if (this.cursor !== null) return this.cursor;
    const t2 = this.transportAt(animMs);
    if (t2 === null) return null;
    return this.delayed() ? t2 - this.delay.get() : t2;
  }
  /** The juggle view's playhead, once per paint; null: no transport yet (the view shows the newest sample). */
  playhead(animMs, newestHeld) {
    const v = this.viewPlayhead(animMs);
    if (v === null || this.scrub !== null || this.know === "hindsight") return v;
    let p = newestHeld === null ? v : Math.min(v, newestHeld);
    if (this.rep?.running === true && this.lastPh !== null && p < this.lastPh && this.lastPh - p < 1e6) p = this.lastPh;
    this.lastPh = p;
    return p;
  }
  /** The samples the juggle view may paint: those up to the watermark of its light (never a partial one). */
  paintable(samples, light) {
    if (light === "predicted") return samples;
    const full = samples.filter((s2) => fullyKnown(s2, light));
    const last = this.lastFull;
    return last !== null && !full.some((s2) => s2.h_g === last.h_g) ? [...full, last].sort((a, b) => a.h_g - b.h_g) : full;
  }
  /** What the juggle view asks this paint: live and replay as known → the engine's default {} (it applies the live
   *  delay); the inspection cursor → {cut: the transport position, times}; hindsight → {cut: end_h, times: [own]};
   *  fast → {} at most once a second; null → nothing (scrubbing). L79: paused (the cursor and hindsight included)
   *  the ask also carries `exposure_us` 0 (the instant: the entry in force at h_g, P6 §6.3); running, none (the
   *  engine's default, one paint). */
  ask(animMs) {
    const q = this.askAt(animMs);
    return q !== null && this.paused() ? { ...q, exposure_us: 0 } : q;
  }
  askAt(animMs) {
    const end = this.cut();
    if (end !== null) return this.own === null ? null : { cut: end, times: [this.own] };
    if (this.cursor !== null && this.scrub === null) return this.rep === null ? { times: [this.cursor] } : { cut: this.rep.h, times: [this.cursor] };
    const m = this.rep?.mode;
    if (m === "fast") {
      if (animMs - this.lastFastAsk < FAST_ASK_MS) return null;
      this.lastFastAsk = animMs;
      return {};
    }
    if (this.scrub !== null) return null;
    return {};
  }
  /** A scrub intent was sent: until the transport reports it, the view keeps its paint and shows `scrubbing…`. */
  scrubbing(target, animMs) {
    if (this.know !== "as known") this.leaveHindsight();
    this.scrub = { to: target, at: animMs };
    this.cursor = null;
    this.ep += 1;
  }
  isScrubbing() {
    return this.scrub !== null;
  }
  /** The header text: `LIVE −30 ms`, `scrubbing…`, or undefined. */
  header() {
    if (this.know === "hindsight") return "cut = the take's end";
    if (this.know === "prepass" && this.scrub !== null) return "pre-pass to the take's end\u2026";
    if (this.scrub !== null) return "scrubbing\u2026";
    if (this.know === "prepass") return "pre-pass: waiting for the take to finish\u2026";
    if (this.cursor !== null) return "CURSOR (paused)";
    if (this.rep?.mode === "live") return `LIVE \u2212${Math.round(this.delay.get() / 1e3)} ms`;
    if (this.rep?.mode === "replay") return `REPLAY \u2212${Math.round(this.delay.get() / 1e3)} ms`;
    if (this.rep?.mode === "fast") return "FAST (not following)";
    return void 0;
  }
};

// src/panes/juggle/viewControls.ts
function viewControls(binding, views, seek) {
  const clearAll = () => {
    views.clearPaint();
    views.dropTimeline();
  };
  return {
    report: (r, animMs) => {
      if (binding.report(r, animMs) === "scrubbed") clearAll();
    },
    scrubTo: (h2, animMs) => {
      if (binding.moveOwn(h2)) {
        views.clearPaint();
        return;
      }
      binding.scrubbing(h2, animMs);
      seek(h2);
    },
    toggleKnowledge: (animMs) => {
      const r = binding.toggleKnowledge(animMs);
      if (r.kind === "refused") return r.why;
      if (r.kind === "prepass") seek(r.seek);
      else clearAll();
      return void 0;
    }
  };
}

// src/panes/harness/model.ts
var perPiece = (metric) => metric.includes(".span.") || metric.includes(".boundary.");
function cellKey(r) {
  const base2 = [r.take, r.scorer, r.metric, r.node === null ? "null" : String(r.node)];
  return JSON.stringify(perPiece(r.metric) ? [...base2, r.window ?? null] : base2);
}
var fmt = (r) => r.value === null ? "-" : `${String(r.value)}${r.unit === "" || r.unit === null ? "" : ` ${r.unit}`}`;
var at = (r) => {
  if (!perPiece(r.metric)) return "";
  const w = r.window;
  return Array.isArray(w) && w.length > 0 ? `@${JSON.stringify(w[0])} ` : "";
};
function gateText(g) {
  const bound = `${g.op} ${String(g.value)}${g.n_min > 0 ? `, n \u2265 ${String(g.n_min)}` : ""}`;
  if (g.pass === true) return `pass ${bound}`;
  if (g.pass === false) return `FAIL ${bound}: ${g.why ?? "?"}`;
  return `not gated: ${g.why ?? "?"}`;
}
var mark = (g) => g.pass === true ? "pass" : g.pass === false ? "fail" : "not gated";
var RANK2 = { pass: 0, "not gated": 1, fail: 2 };
function scorerTable(rows, report = null) {
  const byMetric = /* @__PURE__ */ new Map();
  for (const r of rows) byMetric.set(r.metric, (byMetric.get(r.metric) ?? /* @__PURE__ */ new Set()).add(r.scorer));
  const col = (r) => `${r.scorer}\0${r.metric}`;
  const keys = [];
  const columns = [];
  for (const r of rows)
    if (!keys.includes(col(r))) {
      keys.push(col(r));
      columns.push((byMetric.get(r.metric)?.size ?? 1) > 1 ? `${r.metric} (${r.scorer})` : r.metric);
    }
  const rep = /* @__PURE__ */ new Map();
  for (const r of report?.rows ?? []) if (!rep.has(cellKey(r))) rep.set(cellKey(r), r);
  const used = /* @__PURE__ */ new Set();
  let duplicates = 0;
  const lines = /* @__PURE__ */ new Map();
  for (const r of rows) {
    const k = `${r.take}\0${r.node ?? "pooled"}`;
    let l = lines.get(k);
    if (l === void 0) {
      l = { take: r.take, node: r.node, parts: columns.map(() => []), gates: columns.map(() => null), admissible: true, depths: [] };
      lines.set(k, l);
    }
    const i = keys.indexOf(col(r));
    const parts = l.parts[i] ?? [];
    const ck = cellKey(r);
    const had = parts.find((p) => p.key === ck);
    if (had !== void 0) {
      duplicates += 1;
      had.text = `${had.text} \xD72`;
    } else {
      let text = at(r) + fmt(r);
      const rr = rep.get(ck);
      if (rr !== void 0) {
        used.add(ck);
        if (rr.delta_text !== "") text += ` \u0394 ${rr.delta_text}`;
        if (rr.gate !== null) {
          text += ` [${gateText(rr.gate)}]`;
          const m = mark(rr.gate);
          const was = l.gates[i] ?? null;
          if (was === null || RANK2[m] > RANK2[was]) l.gates[i] = m;
        }
      }
      parts.push({ key: ck, text });
    }
    if (r.depth !== void 0 && r.depth !== null && !l.depths.includes(r.depth)) l.depths.push(r.depth);
    if (r.admissible === false) l.admissible = false;
  }
  const takes = [];
  for (const r of rows) if (!takes.includes(r.take)) takes.push(r.take);
  const out = [...lines.values()].sort((a, b) => takes.indexOf(a.take) - takes.indexOf(b.take) || (a.node ?? -1) - (b.node ?? -1)).map((l) => ({
    take: l.take,
    node: l.node,
    depth: l.depths.join("/"),
    cells: l.parts.map((ps) => ps.map((p) => p.text).join(" / ")),
    gates: l.gates,
    admissible: l.admissible
  }));
  return { columns, lines: out, duplicates, unmatched: [...rep.keys()].filter((k) => !used.has(k)).length };
}
function gateSummary(report) {
  const gs = report.rows.flatMap((r) => r.gate === null ? [] : [r.gate]);
  return { gated: gs.length, fail: gs.filter((g) => g.pass === false).length, notGated: gs.filter((g) => g.pass === null).length };
}
function gateLine(s2) {
  if (s2.gated === 0) return "";
  return `gated rows: ${String(s2.fail)} FAIL \xB7 ${String(s2.gated - s2.fail - s2.notGated)} pass \xB7 ${String(s2.notGated)} not gated (not admissible)`;
}
function confusionGrid(c) {
  const anns = Object.keys(c).sort();
  const raws = [...new Set(anns.flatMap((a) => Object.keys(c[a] ?? {})))].sort((a, b) => Number(a === "none") - Number(b === "none") || (a < b ? -1 : a > b ? 1 : 0));
  return {
    cols: raws,
    rows: anns.map((a) => ({ annotated: a, cells: raws.map((r) => {
      const v = c[a]?.[r];
      return v === void 0 ? "" : String(v);
    }) }))
  };
}
var jsonKey = (v) => v === void 0 ? "" : JSON.stringify(v);
function sweepMetrics(f) {
  const seen = /* @__PURE__ */ new Map();
  for (const c of f.cells) if (!seen.has(`${c.scorer} ${c.metric}`)) seen.set(`${c.scorer} ${c.metric}`, { scorer: c.scorer, metric: c.metric });
  return [...seen.values()];
}
function sweepGrid(f, p) {
  const vals = (name2) => name2 === null ? [""] : (f.axes.find((a) => a.name === name2)?.values ?? []).map((v) => jsonKey(v));
  const rowVals = vals(p.rows);
  const colVals = vals(p.cols);
  const others = f.axes.filter((a) => a.name !== p.rows && a.name !== p.cols).map((a) => a.name);
  const mine = f.cells.filter((c) => c.scorer === p.scorer && c.metric === p.metric && others.every((o) => jsonKey(c.at[o]) === p.fixed[o]));
  const slots = rowVals.map(
    (r) => colVals.map((col) => {
      const cells = mine.filter((c) => jsonKey(c.at[p.rows]) === r && (p.cols === null || jsonKey(c.at[p.cols]) === col));
      const one = cells[0];
      if (one === void 0) return { cells, text: "", mark: null };
      const text = cells.length > 1 ? `${cells.map((c) => c.text).join(" / ")} (\xD7${String(cells.length)})` : one.text;
      const marks2 = cells.flatMap((c) => c.gate === null ? [] : [mark(c.gate)]);
      return { cells, text, mark: marks2.length === 0 ? null : marks2.reduce((a, b) => RANK2[b] > RANK2[a] ? b : a) };
    })
  );
  const partial = f.cells.filter((c) => c.scorer === p.scorer && c.metric === p.metric && f.axes.some((a) => c.at[a.name] === void 0)).length;
  return { rowVals, colVals, slots, partial };
}
function sweepTitle(s2) {
  return s2.cells.map((c) => `n ${String(c.n)} \xB7 takes ${String(c.takes)}${c.unit === "" ? "" : ` \xB7 ${c.unit}`}${c.gate === null ? "" : ` \xB7 ${gateText(c.gate)}`}`).join("\n");
}

// src/panes/harness/pane.ts
function harnessPane(src, conn) {
  return {
    id: "harness",
    title: "Harness",
    region: "bottom",
    order: 70,
    mount: (host) => {
      const root2 = document.createElement("div");
      root2.className = "harness-body";
      const bar = document.createElement("div");
      bar.className = "harness-bar";
      const pick = document.createElement("select");
      pick.className = "harness-run";
      const refresh = document.createElement("button");
      refresh.textContent = "refresh";
      const info = document.createElement("span");
      info.className = "harness-info";
      bar.append("run ", pick, refresh, info);
      const gate = document.createElement("div");
      gate.className = "harness-gate";
      const table = document.createElement("table");
      table.className = "harness-table";
      const extra = document.createElement("div");
      extra.className = "harness-extra";
      const sweep = document.createElement("div");
      sweep.className = "harness-sweep";
      root2.append(bar, gate, table, sweep, extra);
      host.append(root2);
      let alive = true;
      let gen = 0;
      const show = async (id) => {
        const g = gen += 1;
        table.replaceChildren();
        extra.replaceChildren();
        sweep.replaceChildren();
        gate.textContent = "";
        gate.className = "harness-gate";
        info.textContent = `reading ${id}\u2026`;
        try {
          const reportP = src.report(id).then(
            (r) => ({ r, err: "" }),
            (e) => ({ r: null, err: e instanceof Error ? e.message : String(e) })
          );
          const sweepP = src.sweep(id).then(
            (r) => ({ r, err: "" }),
            (e) => ({ r: null, err: e instanceof Error ? e.message : String(e) })
          );
          const t2 = await src.table(id);
          const rep = await reportP;
          const sw = await sweepP;
          if (!alive || g !== gen) return;
          if (sw.err !== "") sweep.append(el4("div", "harness-bar", `sweep: ${sw.err}`));
          else if (sw.r !== null) sweep.append(sweepView(sw.r));
          const st = scorerTable(t2.rows, rep.r);
          const head = document.createElement("tr");
          for (const h2 of ["take", "node", "depth", ...st.columns, ""]) {
            const th = document.createElement("th");
            th.textContent = h2;
            head.append(th);
          }
          table.append(head);
          for (const l of st.lines) {
            const tr = document.createElement("tr");
            if (!l.admissible) tr.className = "harness-inadmissible";
            [l.take, l.node === null ? "pooled" : `n${l.node}`, l.depth, ...l.cells, l.admissible ? "" : "NOT ADMISSIBLE"].forEach((c, j) => {
              const td = document.createElement("td");
              td.textContent = c;
              const m = j >= 3 ? l.gates[j - 3] : void 0;
              if (m !== void 0 && m !== null) td.className = `harness-gate-${m.replace(" ", "-")}`;
              tr.append(td);
            });
            table.append(tr);
          }
          const takes = new Set(st.lines.map((l) => l.take)).size;
          const repInfo = rep.err !== "" ? ` \xB7 report: ${rep.err}` : rep.r === null ? " \xB7 no report (runner report)" : ` \xB7 report${rep.r.baseline === null ? "" : ` vs ${rep.r.baseline}`}${st.unmatched > 0 ? ` \xB7 ${st.unmatched} report rows match no cell (stale report?)` : ""}${rep.r.gone.length > 0 ? ` \xB7 ${rep.r.gone.length} baseline cells gone` : ""}`;
          info.textContent = `run ${id}: ${takes} takes, ${t2.rows.length} rows${t2.bad > 0 ? ` \xB7 ${t2.bad} lines not rows (not shown)` : ""}${st.duplicates > 0 ? ` \xB7 ${st.duplicates} rows for a cell already given (\xD72)` : ""}${repInfo}`;
          if (rep.r !== null) {
            const gl = gateLine(gateSummary(rep.r));
            gate.textContent = gl;
            gate.className = gateSummary(rep.r).fail > 0 ? "harness-gate harness-gate-fail" : "harness-gate";
            extra.append(...reportViews(rep.r));
          }
        } catch (e) {
          if (!alive || g !== gen) return;
          info.textContent = `run ${id}: ${e instanceof Error ? e.message : String(e)}`;
        }
      };
      let lgen = 0;
      const load = async () => {
        const lg = lgen += 1;
        info.textContent = "listing runs\u2026";
        try {
          const ids = await src.runs();
          if (!alive || lg !== lgen) return;
          const keep = pick.value;
          pick.replaceChildren(
            ...[...ids].reverse().map((id) => {
              const o = document.createElement("option");
              o.value = id;
              o.textContent = id;
              return o;
            })
          );
          if (ids.length === 0) {
            table.replaceChildren();
            info.textContent = "no runs yet";
            return;
          }
          pick.value = ids.includes(keep) ? keep : ids.at(-1) ?? "";
          await show(pick.value);
        } catch (e) {
          if (alive && lg === lgen) info.textContent = `runs: ${e instanceof Error ? e.message : String(e)}`;
        }
      };
      pick.addEventListener("change", () => void show(pick.value));
      refresh.addEventListener("click", () => void load());
      const ready = (v) => v.state === "open" ? v.welcome : null;
      let welcome = conn === void 0 ? null : ready(conn.get());
      const offC = conn?.listen((v) => {
        const w = ready(v);
        if (w !== null && w !== welcome) void load();
        welcome = w;
      }) ?? (() => void 0);
      if (conn === void 0 || welcome !== null) void load();
      else info.textContent = "waiting for the engine";
      return () => {
        alive = false;
        offC();
      };
    }
  };
}
var el4 = (tag, cls, text = "") => {
  const e = document.createElement(tag);
  if (cls !== "") e.className = cls;
  if (text !== "") e.textContent = text;
  return e;
};
var tableOf = (cls, head, body) => {
  const t2 = el4("table", `harness-table ${cls}`);
  for (const [i, cells] of [head, ...body].entries()) {
    const tr = el4("tr", "");
    for (const c of cells) tr.append(el4(i === 0 ? "th" : "td", "", c));
    t2.append(tr);
  }
  return t2;
};
var num = (v, miss) => v === null ? miss : String(v);
function reportViews(rep) {
  const out = [];
  const conf = rep.confusion;
  if (conf !== null) {
    const box = el4("div", "harness-confusion");
    const pick = el4("select", "harness-confusion-take");
    for (const t3 of ["pooled (admissible)", ...Object.keys(conf.takes)]) {
      const o = el4("option", "", t3);
      o.value = t3;
      pick.append(o);
    }
    const grid = () => {
      const g = confusionGrid(pick.selectedIndex <= 0 ? conf.pooled : conf.takes[pick.value] ?? {});
      return tableOf("harness-confusion-grid", ["annotated \\ raw", ...g.cols], g.rows.map((r) => [r.annotated, ...r.cells]));
    };
    let t2 = grid();
    pick.addEventListener("change", () => {
      const n = grid();
      t2.replaceWith(n);
      t2 = n;
    });
    const bar = el4("div", "harness-bar");
    bar.append("confusion (PA) ", pick);
    box.append(bar, t2);
    out.push(box);
  }
  const sl = rep.switch_latencies;
  if (sl !== null) {
    const box = el4("div", "harness-latencies");
    box.append(
      el4("div", "harness-bar", "switch latencies (SL)"),
      tableOf(
        "harness-latency-table",
        ["take", "b (h)", "latency_s", "raw_latency_s", ""],
        sl.map((s2) => [s2.take, num(s2.b, "-"), num(s2.latency_s, "-"), num(s2.raw_latency_s, "-"), s2.admissible ? "" : "NOT ADMISSIBLE"])
      )
    );
    out.push(box);
  }
  const unfed = (rep.unfed ?? []).filter((u) => u.unfed.length > 0);
  if (unfed.length > 0)
    out.push(el4("div", "harness-unfed", `unfed: ${unfed.map((u) => `${u.take} (${u.unfed.map((x) => `${x.track}: ${x.why}`).join(", ")})`).join("; ")}`));
  return out;
}
function sweepView(f) {
  const box = el4("div", "harness-sweep-view");
  const metrics = sweepMetrics(f);
  const bar = el4("div", "harness-bar", `sweep${f.name === null ? "" : ` ${f.name}`}: `);
  const sel = (cls, opts) => {
    const s2 = el4("select", cls);
    for (const [v, t2] of opts) {
      const o = el4("option", "", t2);
      o.value = v;
      s2.append(o);
    }
    return s2;
  };
  const metric = sel("harness-sweep-metric", metrics.map((m, i) => [String(i), `${m.scorer} ${m.metric}`]));
  const names = f.axes.map((a) => a.name);
  const rows = sel("harness-sweep-rows", names.map((n) => [n, n]));
  const cols = sel("harness-sweep-cols", [["", "(none)"], ...names.map((n) => [n, n])]);
  if (names[1] !== void 0) cols.value = names[1];
  const fixed = new Map(f.axes.map((a) => [a.name, sel("harness-sweep-fixed", a.values.map((v) => [jsonKey(v), jsonKey(v)]))]));
  const fixedBox = el4("span", "harness-sweep-fixedbox");
  bar.append(metric, " rows ", rows, " columns ", cols, fixedBox);
  let grid = el4("p", "harness-sweep-empty", names.length === 0 ? "a sweep without axes" : "");
  const paint = () => {
    if (cols.value === rows.value) cols.value = names.find((n) => n !== rows.value) ?? "";
    const m = metrics[Number(metric.value)];
    fixedBox.replaceChildren(
      ...names.filter((n) => n !== rows.value && n !== cols.value).flatMap((n) => [` ${n} `, fixed.get(n) ?? el4("span", "")])
    );
    let next;
    if (m === void 0 || names.length === 0) next = el4("p", "harness-sweep-empty", m === void 0 ? "a sweep without cells" : "a sweep without axes");
    else {
      const pick = {
        scorer: m.scorer,
        metric: m.metric,
        rows: rows.value,
        cols: cols.value === "" ? null : cols.value,
        fixed: Object.fromEntries([...fixed].map(([n, s2]) => [n, s2.value]))
      };
      const g = sweepGrid(f, pick);
      const t2 = el4("table", "harness-table harness-sweep-grid");
      const head = el4("tr", "");
      head.append(el4("th", "", `${pick.rows} \\ ${pick.cols ?? ""}`), ...g.colVals.map((c) => el4("th", "", c)));
      t2.append(head);
      g.rowVals.forEach((r, i) => {
        const tr = el4("tr", "");
        tr.append(el4("th", "", r));
        for (const slot of g.slots[i] ?? []) {
          const td = el4("td", slot.mark === null ? "" : `harness-gate-${slot.mark.replace(" ", "-")}`, slot.text);
          td.title = sweepTitle(slot);
          tr.append(td);
        }
        t2.append(tr);
      });
      next = t2;
      if (g.partial > 0) {
        const wrap = el4("div", "");
        wrap.append(t2, el4("div", "harness-sweep-partial", `${String(g.partial)} cells lack an axis value (not shown)`));
        next = wrap;
      }
    }
    grid.replaceWith(next);
    grid = next;
  };
  for (const s2 of [metric, rows, cols, ...fixed.values()]) s2.addEventListener("change", paint);
  box.append(bar, grid);
  paint();
  return box;
}

// src/panes/prompt/model.ts
var MARK_SPAN_US = 1e7;
function promptsOf(recs) {
  return recs.map((r) => ({ text: typeof r.b["text"] === "string" ? r.b["text"] : "?", cue_h: typeof r.b["cue_h"] === "number" ? r.b["cue_h"] : r.h })).sort((a, b) => a.cue_h - b.cue_h);
}
function promptState(ps, h2) {
  if (h2 === null) return { now: null, next: ps[0] ?? null, left: null, of: null };
  let now = null;
  let next = null;
  for (const p of ps) {
    if (p.cue_h <= h2) now = p;
    else {
      next = p;
      break;
    }
  }
  return { now, next, left: next === null ? null : next.cue_h - h2, of: next === null || now === null ? null : next.cue_h - now.cue_h };
}
var STRIP_PAD = 0.1;
function stripOf(ps, marks2, h2) {
  const first = ps[0];
  const last = ps.at(-1);
  if (first === void 0 || last === void 0) return { segs: [], marks: [], at: null };
  const lo = Math.min(first.cue_h, h2 ?? first.cue_h);
  const end0 = Math.max(last.cue_h, h2 ?? last.cue_h);
  const hi = Math.max(end0 + (end0 - lo) * STRIP_PAD, lo + 1);
  const x = (v) => Math.min(1, Math.max(0, (v - lo) / (hi - lo)));
  const segs = ps.map((p, i) => {
    const end = ps[i + 1]?.cue_h ?? hi;
    const state = h2 === null || p.cue_h > h2 ? "ahead" : i + 1 < ps.length && end <= h2 ? "past" : "now";
    return { text: p.text, x0: x(p.cue_h), x1: x(end), state };
  });
  return { segs, marks: marks2.map((m) => ({ ...m, x: x(m.h) })), at: h2 === null ? null : x(h2) };
}
function clickBpm(recs, h2) {
  if (h2 === null) return null;
  let best = null;
  for (const r of recs) {
    const cue_h = typeof r.b["cue_h"] === "number" ? r.b["cue_h"] : r.h;
    const args = r.b["args"];
    const bpm = typeof args === "object" && args !== null ? Reflect.get(args, "bpm") : void 0;
    if (cue_h <= h2 && typeof bpm === "number" && bpm > 0 && Number.isFinite(bpm) && (best === null || cue_h >= best.cue_h)) best = { cue_h, bpm };
  }
  return best?.bpm ?? null;
}
function markBody(kind, h2, next, blind) {
  const span = kind === "drop" ? { from_h: h2, to_h: next !== null && next.cue_h > h2 ? next.cue_h : h2 + MARK_SPAN_US } : { from_h: Math.max(0, h2 - MARK_SPAN_US), to_h: h2 };
  return { ...span, pattern: null, bpm: null, tag: "drop", who: "person", blind, by: kind };
}

// src/panes/prompt/click.ts
var AHEAD_S = 0.1;
var PUMP_MS = 25;
var TICK_S = 0.03;
var WebAudioClicker = class {
  ctx = null;
  timer = null;
  bpm = null;
  nextAt = 0;
  queued = /* @__PURE__ */ new Set();
  /** Ticks scheduled so far (for tests). */
  scheduled = 0;
  prime() {
    try {
      this.ctx ??= new AudioContext();
      this.ctx.resume().catch(() => void 0);
    } catch {
      this.ctx = null;
    }
  }
  state() {
    return this.ctx?.state ?? "none";
  }
  start(bpm) {
    if (!(bpm > 0) || this.bpm === bpm) return;
    const ctx = this.ctx;
    if (ctx === null) return;
    this.silence();
    if (ctx.state === "suspended") ctx.resume().catch(() => void 0);
    this.bpm = bpm;
    this.nextAt = ctx.currentTime + 0.05;
    if (this.timer === null) this.timer = setInterval(() => this.pump(), PUMP_MS);
    this.pump();
  }
  pump() {
    const ctx = this.ctx;
    const bpm = this.bpm;
    if (ctx === null || bpm === null) return;
    const period = 60 / bpm;
    if (this.nextAt < ctx.currentTime) this.nextAt = ctx.currentTime + 0.01;
    while (this.nextAt < ctx.currentTime + AHEAD_S) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = 1e3;
      gain.gain.setValueAtTime(0.3, this.nextAt);
      gain.gain.exponentialRampToValueAtTime(1e-3, this.nextAt + TICK_S);
      osc.connect(gain).connect(ctx.destination);
      osc.start(this.nextAt);
      osc.stop(this.nextAt + TICK_S);
      this.queued.add(osc);
      osc.addEventListener("ended", () => this.queued.delete(osc));
      this.scheduled += 1;
      this.nextAt += period;
    }
  }
  /** The ticks already scheduled stop now. */
  silence() {
    for (const o of this.queued) {
      try {
        o.stop(0);
      } catch {
      }
    }
    this.queued.clear();
  }
  stop() {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    if (this.bpm === null) return;
    this.bpm = null;
    this.silence();
    this.ctx?.suspend().catch(() => void 0);
  }
  close() {
    this.stop();
    this.ctx?.close().catch(() => void 0);
    this.ctx = null;
  }
};

// src/panes/prompt/pane.ts
var ESC_MS = 3e3;
var sec = (us) => `${Math.max(0, Math.ceil(us / 1e6))}`;
function promptPane(opts) {
  return {
    id: "prompt",
    title: "Guided take",
    region: "bottom",
    // a bottom tab by default (the desktop layout's region modes)
    order: 60,
    mount: (host) => {
      const root2 = document.createElement("div");
      root2.className = "prompt-body";
      root2.tabIndex = 0;
      const mk = (cls) => {
        const d = document.createElement("div");
        d.className = cls;
        return d;
      };
      const now = mk("prompt-now");
      const left = mk("prompt-left");
      const next = mk("prompt-next");
      const keys = mk("prompt-keys");
      keys.textContent = `[D] drop / pick up   [W] that was wrong (last 10 s)${opts.stop === void 0 ? "" : "   [Esc] end take (twice)"}`;
      const clickRow = mk("prompt-click");
      const clickInfo = document.createElement("span");
      const clickBtn = document.createElement("button");
      clickBtn.className = "prompt-click-toggle";
      clickRow.append(clickInfo, clickBtn);
      const clicker = opts.clicker ?? new WebAudioClicker();
      let clickOn = false;
      clickBtn.addEventListener("click", () => {
        clickOn = !clickOn;
        if (clickOn) clicker.prime();
        paint();
      });
      let escAt = null;
      let ending = false;
      const prompts = mk("strip-track prompt-strip");
      const marks2 = mk("strip-track prompt-marks");
      prompts.setAttribute("role", "list");
      prompts.setAttribute("aria-label", "prompts");
      marks2.setAttribute("role", "list");
      marks2.setAttribute("aria-label", "marks");
      const playhead = mk("strip-at");
      playhead.setAttribute("aria-hidden", "true");
      const row = (label, track) => {
        const r = mk("strip-row");
        const l = document.createElement("span");
        l.className = "strip-label";
        l.textContent = label;
        r.append(l, track);
        return r;
      };
      const hidden = mk("prompt-hidden");
      const note = mk("prompt-note");
      root2.append(now, left, clickRow, next, keys, row("prompts", prompts), row("marks", marks2), hidden, note);
      host.append(root2);
      const sent = [];
      let shownStrip = "";
      const pct = (x) => `${(x * 100).toFixed(2)}%`;
      const paintStrip = (st) => {
        const at2 = st.at === null ? "" : pct(st.at);
        if (playhead.style.left !== at2) playhead.style.left = at2;
        playhead.hidden = st.at === null;
        const key = JSON.stringify([st.segs.map((g) => [g.text, g.state, pct(g.x0), pct(g.x1)]), st.marks.map((m) => [m.by, m.h, pct(m.x)])]);
        if (key === shownStrip) return;
        shownStrip = key;
        prompts.replaceChildren(
          ...st.segs.map((g) => {
            const d = mk(`strip-seg ${g.state}`);
            d.setAttribute("role", "listitem");
            if (g.state === "now") d.setAttribute("aria-current", "step");
            d.style.left = pct(g.x0);
            d.style.width = pct(g.x1 - g.x0);
            d.textContent = g.text;
            d.title = g.text;
            return d;
          }),
          playhead
        );
        marks2.replaceChildren(
          ...st.marks.map((m) => {
            const d = mk(`strip-mark ${m.by}${m.x > 0.5 ? " right" : ""}`);
            d.setAttribute("role", "listitem");
            d.style.left = pct(m.x);
            d.textContent = `^${m.by} (${(m.h / 1e6).toFixed(1)} s)`;
            return d;
          })
        );
      };
      const pos = () => opts.transport.get() === null ? null : opts.now();
      const why = () => {
        const tr = opts.transport.get();
        if (tr === null) return "no transport yet";
        if (tr.inputs === "log") return "replay: no marks";
        if (tr.state !== "run" || tr.finished) return "not running: no marks";
        return null;
      };
      let lastH = null;
      const paint = () => {
        const st = promptState(promptsOf(opts.rcues.get()), pos());
        const set = (e, t2) => {
          if (e.textContent !== t2) e.textContent = t2;
        };
        const guide = opts.hasGuide?.() ?? true;
        root2.classList.toggle("no-guide", !guide);
        set(now, guide ? `NOW  ${st.now?.text ?? "\u2014"}` : "no guide in this patch: load a patch with the guide (module `guide`, P4 \xA78.4) for prompts");
        set(left, st.left === null ? "" : `${sec(st.left)} s left${st.of === null ? "" : ` of ${sec(st.of)}`}`);
        set(next, st.next === null ? "" : `next: ${st.next.text}`);
        const h2 = pos();
        if (h2 !== null && lastH !== null && h2 < lastH) sent.length = 0;
        if (h2 !== null) lastH = h2;
        paintStrip(stripOf(promptsOf(opts.rcues.get()), sent, h2));
        set(hidden, opts.blind() ? "estimates hidden while recording (switch on in review)" : "estimates are not shown on this pane");
        const off = why();
        set(note, `${opts.blind() ? "recording: the switcher is frozen, marks are blind" : "the switcher is live: marks are not blind"}${off === null ? "" : ` \xB7 ${off}`}`);
        keys.classList.toggle("off", off !== null);
        const bpm = clickBpm(opts.rcues.get(), h2);
        const audio = clickOn ? clicker.state() : "running";
        set(clickInfo, bpm === null ? "no BPM: no click" : `${bpm} BPM click${audio === "none" ? " (no audio)" : audio === "suspended" && off === null ? " (audio blocked: toggle again)" : ""}`);
        set(clickBtn, clickOn ? "))) on" : "))) off");
        clickBtn.setAttribute("aria-pressed", String(clickOn));
        try {
          if (clickOn && off === null && bpm !== null) clicker.start(bpm);
          else clicker.stop();
        } catch {
        }
        if (off !== null) {
          escAt = null;
          ending = false;
        }
        if (escAt !== null && performance.now() - escAt > (opts.escMs ?? ESC_MS)) {
          escAt = null;
        }
        if (escAt !== null) set(note, `${note.textContent ?? ""} \xB7 Esc again to end the take`);
        else if (ending) set(note, `${note.textContent ?? ""} \xB7 ending the take\u2026`);
      };
      root2.addEventListener("keydown", (e) => {
        const t2 = e.target;
        if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || e.isComposing) return;
        if (t2 instanceof HTMLInputElement || t2 instanceof HTMLSelectElement || t2 instanceof HTMLTextAreaElement || t2 instanceof HTMLElement && t2.isContentEditable) return;
        if (e.key === "Escape" && opts.stop !== void 0) {
          e.preventDefault();
          if (why() !== null || ending) return;
          const t0 = performance.now();
          if (escAt !== null && t0 - escAt <= (opts.escMs ?? ESC_MS)) {
            escAt = null;
            ending = true;
            opts.stop();
          } else escAt = t0;
          paint();
          return;
        }
        const k = e.key.toLowerCase();
        if (k !== "d" && k !== "w") return;
        e.preventDefault();
        const h2 = pos();
        if (h2 === null || why() !== null) return;
        const st = promptState(promptsOf(opts.rcues.get()), h2);
        const kind = k === "d" ? "drop" : "wrong";
        opts.send(markBody(kind, h2, st.next, opts.blind()));
        sent.push({ by: kind, h: h2 });
        if (sent.length > 20) sent.shift();
        paint();
      });
      const offR = opts.rcues.listen(paint);
      const offT = opts.transport.listen(paint);
      const tick = setInterval(paint, 250);
      paint();
      return () => {
        clicker.close();
        clearInterval(tick);
        offR();
        offT();
      };
    }
  };
}

// src/store/runs.ts
function parseRunTable(text) {
  const rows = [];
  let bad = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let v;
    try {
      v = parseJson(line);
    } catch {
      bad += 1;
      continue;
    }
    if (isRunRow(v)) rows.push(v);
    else bad += 1;
  }
  return { rows, bad };
}
var RunStore = class {
  constructor(client) {
    this.client = client;
  }
  async runs() {
    const r = await this.client.filesList("runs", "");
    if (!isFilesList(r)) throw new Error("files.list: not a listing");
    return r.entries.filter((e) => e.dir).map((e) => e.name).sort();
  }
  async table(id) {
    const r = await this.client.filesRead("runs", `${id}/${RUN_TABLE}`);
    if (!isFilesRead(r)) throw new Error("files.read: not a text answer");
    return parseRunTable(r.text);
  }
  async report(id) {
    const v = await this.json(id, RUN_REPORT);
    if (v === void 0) return null;
    if (!isRunReport(v)) throw new Error(`${RUN_REPORT}: not a report file 1`);
    if (v.run !== id) throw new Error(`${RUN_REPORT}: written for run ${v.run}`);
    return v;
  }
  async sweep(id) {
    const v = await this.json(id, RUN_SWEEP);
    if (v === void 0) return null;
    if (!isSweepFile(v)) throw new Error(`${RUN_SWEEP}: not a sweep result 1`);
    if (v.run !== id) throw new Error(`${RUN_SWEEP}: written for run ${v.run}`);
    return v;
  }
  /** A run's JSON file, parsed; undefined when the file service answers `not_found`. */
  async json(id, file) {
    let r;
    try {
      r = await this.client.filesRead("runs", `${id}/${file}`);
    } catch (e) {
      if (e instanceof ClientError && e.body.code === "not_found") return void 0;
      throw e;
    }
    if (!isFilesRead(r)) throw new Error("files.read: not a text answer");
    try {
      return parseJson(r.text);
    } catch {
      throw new Error(`${file}: not JSON`);
    }
  }
};

// src/main.ts
var UI_VERSION = "0.1.0";
var STAGE_TEXT = {
  offset: "measuring the clock",
  pyodide: "loading Pyodide",
  packages: "loading numpy and lark",
  bundle: "unpacking the studio",
  boot: "starting the engine",
  running: "the engine is up"
};
function bootBar() {
  const spin = h("span", { class: "engine-spin", "aria-hidden": "true" });
  const title = h("b", {}, "loading the in-browser engine");
  const detail = h("span", { class: "muted" }, "starting\u2026");
  const el5 = h("div", { class: "engine-boot", role: "status" }, spin, title, detail);
  document.body.prepend(el5);
  let gone = false;
  return {
    stage(name2) {
      if (!gone) detail.textContent = STAGE_TEXT[name2] ?? name2;
    },
    fail(why) {
      if (gone) return;
      gone = true;
      spin.remove();
      title.textContent = "the in-browser engine did not start";
      detail.textContent = why;
      const dismiss = h("button", { type: "button" }, "dismiss");
      dismiss.onclick = () => el5.remove();
      el5.append(dismiss);
    },
    done() {
      if (gone) return;
      gone = true;
      el5.remove();
    }
  };
}
function workerFactory(boot, onReport) {
  let engineP = null;
  return portFactory(async () => {
    if (engineP === null) {
      const started = (async () => {
        const w = new Worker(new URL("worker.js", import.meta.url), { type: "module" });
        const eng = startEngine(w, {
          persisted: await askPersist(),
          onStage: (name2) => boot.stage(name2),
          onReport,
          onFailed: (why) => {
            boot.fail(why);
            onReport([why], []);
          }
        });
        const ready = await eng.ready;
        onReport([], ready.notes);
        boot.done();
        return eng;
      })();
      engineP = started;
      void started.catch((e) => boot.fail(e instanceof Error ? e.message : String(e)));
    }
    return (await engineP).connect();
  });
}
var VIEW_FEED = "view_feed";
var RCUE_SRC = "conductor.rcue";
var LS = "language_service";
var DIRECTOR = "program_director";
var EDITOR_DOC = "main";
var STARTER = "t1b = stack(color(red).brightness(40%), color(red).brightness(sin).late(BALL / 3).on(@juggle))\n";
var GUIDE = "guide";
function reportOf(b) {
  const mode = b.inputs === "log" ? "replay" : b.pacing === "none" ? "fast" : "live";
  return { mode, running: b.state === "run", speed: b.speed, h: b.h, finished: b.finished, end_h: b.end_h ?? null };
}
var root = document.getElementById("app");
if (root !== null) {
  const token = takeToken();
  const target = engineWebSocketUrl(location);
  const inBrowser = !target.fromQuery;
  const boot = inBrowser ? bootBar() : null;
  let report = (_errors, _notes) => void 0;
  const client = new ProtocolClient(boot === null ? webSocketFactory(target.url) : workerFactory(boot, (errors, notes) => report(errors, notes)), {
    ui: UI_VERSION,
    reconnectMs: 1e3,
    ...token === void 0 ? {} : { token }
  });
  const conn = new ConnectionStore(client);
  forgetOnRefusal(client);
  const registry = new PaneRegistry();
  const inspector = new InspectorStore();
  registry.register(inspectorPane(inspector));
  const graph = new GraphStore(client);
  registry.register(patchPane(graph));
  const binding = new TransportBinding();
  const paint = new PaintStore(client, VIEW_FEED, () => mainSet(graph.get()));
  const tiles = new TileStore(client, VIEW_FEED, () => binding.cut());
  const marks2 = new MarkStore(client, VIEW_FEED, () => binding.cut());
  const probe = new ProbeStore(client, VIEW_FEED, () => binding.cut());
  p6probe(probe, inspector);
  const transport = new TransportStore(client);
  const controls = viewControls(
    binding,
    {
      clearPaint: () => paint.clear(),
      dropTimeline: () => {
        tiles.drop();
        marks2.drop();
        probe.clear();
      }
    },
    (h2) => client.transportCmd("seek", h2)
  );
  transport.listen((b) => {
    if (b !== null) controls.report(reportOf(b), performance.now());
  });
  const scrubTo = (h2) => controls.scrubTo(h2, performance.now());
  const toggleKnowledge = () => controls.toggleKnowledge(performance.now());
  const step = new StepStore(client, VIEW_FEED, () => binding.cut());
  registry.register(jugglePane(paint, { binding, step, scrub: scrubTo, toggleKnowledge }));
  const musicBpm = new MusicBpmStore(client, graph);
  musicBpm.open();
  registry.register(
    editorPane({
      doc: EDITOR_DOC,
      text: STARTER,
      sendEdit: (b) => client.intent("ui.edit", editJson(b)),
      commit: (b) => client.intent("ui.commit", { ...b }),
      music: (b) => client.intent("ui.music", { ...b }),
      musicBpm,
      lang: new ModuleLog(client, graph, `${LS}.lang`),
      cstate: new ModuleLog(client, graph, `${DIRECTOR}.cstate`),
      transport,
      conn,
      widgetEdit: async (body) => {
        try {
          const r = await client.query(LS, "widget_edit", body);
          const ins = typeof r === "object" && r !== null ? Reflect.get(r, "insert") : void 0;
          return typeof ins === "string" ? { insert: ins } : { error: "no insert in the answer" };
        } catch (e) {
          return { error: e instanceof Error ? e.message : String(e) };
        }
      },
      mapPos: (b) => client.query(LS, "map_pos", { ...b }),
      complete: (b) => client.query(LS, "complete", { ...b }),
      // ED13's list (edkeys wires it)
      sources: new SourceStore(client)
      // Open source: root `sources` (P5 §12)
    })
  );
  registry.register(
    conductorPane({
      send: (b) => client.intent("ui.cue", { text: b.text }),
      rcues: new ModuleLog(client, graph, RCUE_SRC),
      // after a load that names the conductor (the engine refuses before one)
      transport,
      locked: () => depthLocked(conductorDepth(graph.get()?.modules), transport.get())
    })
  );
  const notices = new NoticeStore(client);
  notices.subscribeAll();
  report = (errors, notes_) => {
    if (errors.length > 0) notices.engineErrors(errors);
    if (notes_.length > 0) notices.engineNotes(notes_);
  };
  if (target.rejected !== null) notices.uiProblem(`ignored ?host= (${target.rejected})`);
  const ballsets = new BallSetStatusStore(client, graph);
  registry.register(
    statusPane({
      status: ballsets,
      transport,
      notices,
      refusals: new RefusalStore(client, notices, graph),
      // L58: each set's mux found in graph.state
      paramSet: (path, value) => {
        client.paramSet(path, value);
      },
      inspect: (set, node, rows) => inspector.show(`status ${set} n${node}`, rows)
    })
  );
  const timelineSet = () => mainSet(graph.get());
  const nodes = () => {
    const s2 = timelineSet();
    return [...new Set((paint.get().samples.at(-1)?.balls ?? []).filter((b) => s2 === null || b.set === s2).map((b) => b.node))];
  };
  registry.register(
    timelinePane(tiles, {
      nodes,
      set: timelineSet,
      probe: (node, h2) => probe.ask(node, h2, timelineSet() ?? void 0),
      marks: marks2,
      selection: new SelectionStore(),
      live: () => binding.mode() === "live" ? binding.transportAt(performance.now()) : null,
      transport: () => transport.get()?.state ?? null,
      playhead: () => binding.viewPlayhead(performance.now()),
      mode: () => binding.mode() ?? "live",
      scrub: scrubTo,
      // L76: the timeline's set, else the node's light track's ball set as the tiles answer carried it
      cursor: (dir, node) => void stepCursor(binding, step, node, dir, scrubTo, void 0, timelineSet() ?? setOfNode(tiles.get(), node)),
      toggleKnowledge,
      knowledge: () => binding.knowledge()
    })
  );
  registry.register(
    promptPane({
      rcues: new ModuleLog(client, graph, `${GUIDE}.rcue`),
      transport,
      send: (b) => client.intent("ui.annot", { ...b }),
      now: () => binding.transportAt(performance.now()),
      blind: () => graph.get()?.modules.find((m) => m.kind === "pattern_switcher")?.params?.["frozen"] === true,
      stop: () => void client.transportCmd("stop"),
      hasGuide: () => graph.get()?.modules.some((m) => m.name === GUIDE && m.kind === "guide") ?? false
    })
  );
  registry.register(harnessPane(new RunStore(client), conn));
  const open = new OpenModel(client, (t2) => notices.uiProblem(t2));
  const run = new TransportControl(client, transport, graph, conn);
  new Shell(root, registry, {
    conn,
    transport,
    leadNow: new TakeLeadStore(ballsets),
    notices,
    open,
    run
  });
  const auto = autoRunPlan(location.search, { staticPage: inBrowser, hostFromQuery: target.fromQuery });
  if (auto.on) {
    const line = h("p", { class: "auto-run", role: "status" });
    document.body.prepend(line);
    void driveAuto({
      plan: auto,
      setStatus: (t2) => {
        line.textContent = t2;
      },
      connected: () => conn.get().state === "open",
      load: () => open.loadPatch(auto.patch),
      canStart: () => run.get().start === "start",
      start: () => run.start(),
      live: () => transport.get()?.state === "run",
      synced: () => ballsSynced(ballsets.get().records, ballNodes(graph.get())),
      commit: () => document.querySelector("button.ed-commit")?.click()
    });
  }
  client.connect().catch(() => void 0);
}
