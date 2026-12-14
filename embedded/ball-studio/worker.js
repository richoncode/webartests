// src/proto/types/guard.ts
function isObj(x) {
  return typeof x === "object" && x !== null && !Array.isArray(x);
}
var isNum = (x) => typeof x === "number" && Number.isFinite(x);
var isInt = (x) => Number.isSafeInteger(x);
var isBool = (x) => typeof x === "boolean";

// src/phone/bridge.ts
var PINGS = 20;
var TIMER_US = 100;
function wallMs() {
  return performance.timeOrigin + performance.now();
}
var isPort = (x) => typeof MessagePort !== "undefined" && x instanceof MessagePort;
function asToWorker(x) {
  if (!isObj(x)) return null;
  const { t } = x;
  if (t === "init") {
    const { bridge, persisted } = x;
    return isPort(bridge) && (persisted === null || isBool(persisted)) ? { t, bridge, persisted } : null;
  }
  if (t === "pong") {
    const { i, page } = x;
    return isInt(i) && isNum(page) ? { t, i, page } : null;
  }
  if (t === "connect") {
    const { port } = x;
    return isPort(port) ? { t, port } : null;
  }
  return null;
}
async function measureOffset(ping, now = wallMs, n = PINGS) {
  let best = null;
  for (let i = 0; i < n; i++) {
    const t0 = now();
    const page = await ping(i);
    const t1 = now();
    const rtt = t1 - t0;
    if (best === null || rtt < best.rtt) best = { rtt, off: page - (t0 + t1) / 2 };
  }
  if (best === null) throw new Error("measureOffset: no round trip");
  const half = best.rtt / 2;
  return { offset_ms: best.off, half_rtt_ms: half, page_offset_us: Math.ceil((Math.abs(best.off) + half) * 1e3) + TIMER_US };
}
var WorkerPorts = class {
  ui = /* @__PURE__ */ new Map();
  usb = null;
  errors = [];
  postUi = (conn, text) => {
    this.ui.get(conn)?.postMessage(text);
  };
  postBridge = (text) => {
    if (this.usb === null) this.errors.push("bridge: an item for the page before the USB port was given; dropped");
    else this.usb.postMessage(text);
  };
  attachUi(entry2, port) {
    const conn = entry2.connect();
    this.ui.set(conn, port);
    port.onmessage = (e) => {
      const d = e.data;
      if (typeof d === "string") this.guard(() => entry2.ui(conn, d));
      else this.errors.push(`ui ${conn}: a message that is not text; dropped`);
    };
    port.start();
    return conn;
  }
  attachBridge(entry2, port) {
    this.usb = port;
    port.onmessage = (e) => {
      const d = e.data;
      if (typeof d === "string") this.guard(() => entry2.bridge(d));
      else this.errors.push("bridge: an item that is not text; dropped");
    };
    port.start();
  }
  guard(f) {
    try {
      f();
    } catch (e) {
      this.errors.push(`entry: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
};

// src/phone/sim_host.ts
var ESUCCESS = 0;
var EBADF = 8;
var EINVAL = 28;
var ENOENT = 44;
var ENOTDIR = 54;
var MED_LINE = 512;
var PREOPEN = 3;
function isWasmFn(x) {
  return typeof x === "function";
}
function isMemory(x) {
  return x instanceof WebAssembly.Memory;
}
function num(x, what) {
  if (typeof x !== "number") throw new Error(`sim: ${what} did not return i32`);
  return x;
}
function big(x, what) {
  if (typeof x !== "bigint") throw new Error(`sim: ${what} did not return i64`);
  return x;
}
var Exports = class {
  fn = /* @__PURE__ */ new Map();
  memory;
  constructor(exp) {
    let mem = null;
    for (const [name, v] of Object.entries(exp)) {
      if (isMemory(v)) mem = v;
      else if (isWasmFn(v)) this.fn.set(name, v);
    }
    if (mem === null) throw new Error("sim: wasm has no memory");
    this.memory = mem;
  }
  call(name, args = []) {
    const f = this.fn.get(name);
    if (f === void 0) throw new Error(`sim: wasm has no ${name}`);
    return f(...args);
  }
  i32(name, args = []) {
    return num(this.call(name, args), name);
  }
  i64(name, args = []) {
    return big(this.call(name, args), name);
  }
  view() {
    return new DataView(this.memory.buffer);
  }
  bytes() {
    return new Uint8Array(this.memory.buffer);
  }
};
function readBytes(e, ptr, n) {
  return e.bytes().slice(ptr, ptr + n);
}
function writeBytes(e, ptr, src) {
  e.bytes().set(src, ptr);
}
function cstr(e, ptr) {
  if (ptr === 0) return "";
  const m = e.bytes();
  let i = ptr;
  while (i < m.length && m[i] !== 0) i++;
  return new TextDecoder().decode(m.subarray(ptr, i));
}
var Scratch = class {
  at = 0;
  e;
  base;
  size;
  mark = [];
  constructor(e, base, size) {
    this.e = e;
    this.base = base;
    this.size = size;
  }
  alloc(n) {
    const p = this.at + 7 & ~7;
    if (p + n > this.size) throw new Error("sim: scratch exhausted");
    this.at = p + n;
    return this.base + p;
  }
  save() {
    this.mark.push(this.at);
  }
  restore() {
    const v = this.mark.pop();
    if (v === void 0) throw new Error("sim: scratch restore");
    this.at = v;
  }
  text(s) {
    const b = new TextEncoder().encode(s);
    const p = this.alloc(b.length + 1);
    const m = this.e.bytes();
    m.set(b, p);
    m[p + b.length] = 0;
    return p;
  }
};
function armUnwind(e) {
  const data = e.i32("wasm_asyncify_data");
  const stack = e.i32("wasm_asyncify_stack");
  const size = e.i32("wasm_asyncify_stack_size");
  const v = e.view();
  v.setUint32(data, stack, true);
  v.setUint32(data + 4, stack + size, true);
  e.call("asyncify_start_unwind", [data]);
  return data;
}
function callAsync(e, suspended, data, run) {
  if (suspended) e.call("asyncify_start_rewind", [data]);
  run();
  const st = e.i32("asyncify_get_state");
  if (st === 1) {
    e.call("asyncify_stop_unwind");
    return "unwind";
  }
  return "done";
}
var LogBuf = class {
  buf = new Uint8Array(0);
  pos = 0;
  part = "";
  append(bytes) {
    if (bytes.length === 0) return;
    const n = new Uint8Array(this.buf.length + bytes.length);
    n.set(this.buf);
    n.set(bytes, this.buf.length);
    this.buf = n;
  }
  /** Complete lines gained since the last read. */
  lines() {
    const data = this.buf.subarray(this.pos);
    this.pos = this.buf.length;
    const text = this.part + new TextDecoder().decode(data);
    const bits = text.split("\n");
    this.part = bits.pop() ?? "";
    return bits.map((s) => s.endsWith("\r") ? s.slice(0, -1) : s);
  }
};
var LINE = /^\[(\d+)\.(\d{3})\] (.*)$/;
function stampUs(s, ms) {
  return Number(s) * 1e6 + Number(ms) * 1e3;
}
function noise(e, seed, node, boot) {
  const ptr = e.i32("wasm_ret");
  const n = e.i32("wasm_ret_size");
  let x = seed ^ fnv("ret") ^ BigInt(node) << 32n ^ BigInt(boot) << 8n;
  const m = e.bytes();
  for (let i = 0; i < n; i++) m[ptr + i] = Number(mix(x = step(x)) % 256n);
}
function step(x) {
  return x + 0x9e3779b97f4a7c15n & 0xffffffffffffffffn;
}
function mix(z0) {
  let z = z0;
  z = (z ^ z >> 30n) * 0xbf58476d1ce4e5b9n;
  z = (z ^ z >> 27n) * 0x94d049bb133111ebn;
  z = z ^ z >> 31n;
  return z & 0xffffffffffffffffn;
}
function fnv(t) {
  let h = 1469598103934665603n;
  for (let i = 0; i < t.length; i++) h = (h ^ BigInt(t.charCodeAt(i))) * 1099511628211n & 0xffffffffffffffffn;
  return h;
}
var SimHost = class {
  modules = /* @__PURE__ */ new Map();
  files = /* @__PURE__ */ new Map();
  nodes = /* @__PURE__ */ new Map();
  harness = null;
  hscratch = null;
  callSize = 0;
  fromUs = 0;
  lead = 2;
  balls = [];
  answerLines = [];
  suspended = false;
  data = 0;
  ended = false;
  loadError = "";
  seed = 1;
  med = new LogBuf();
  err = new LogBuf();
  nodeLogs = /* @__PURE__ */ new Map();
  opens = [];
  setModule(name, mod) {
    this.modules.set(name, mod);
  }
  setLoadError(msg) {
    this.loadError = msg;
  }
  putFile(path, bytes) {
    const copy = new Uint8Array(bytes);
    const keys = /* @__PURE__ */ new Set([path]);
    if (path.startsWith("/")) keys.add(path.slice(1));
    else keys.add(`/${path}`);
    for (const k of keys) this.files.set(k, { data: copy });
  }
  /** Python calls this: `nodes` is `id=image` comma-separated, `imu` paths are separated by newlines. */
  run(seed, realistic, untilUs, hostFromUs, hostTickUs, hostNode, nodes, trace, imu, truth, lossPpm = 0, burst = 1, pkts = 4, rtc0Us = 0, imuLatUs = 0, wtrace = 0, jigA = 0, jigP = 0, jigL = 0) {
    const list = [];
    for (const part of nodes.split(",")) {
      if (!part) continue;
      const i = part.indexOf("=");
      if (i < 1) throw new Error(`sim: bad node ${part}`);
      const id = Number(part.slice(0, i));
      const image = part.slice(i + 1);
      if (!Number.isInteger(id) || !image) throw new Error(`sim: bad node ${part}`);
      list.push({ id, image });
    }
    this.start({
      seed,
      realistic: realistic !== 0,
      untilUs,
      hostFromUs,
      hostTickUs,
      hostNode,
      nodes: list,
      trace,
      imu: imu ? imu.split("\n") : [],
      truth,
      lossPpm,
      burst,
      pkts,
      rtc0Us,
      imuLatUs,
      wtrace,
      jig: [jigA, jigP, jigL]
    });
  }
  /** Drop the running instances so a later take can start. Files and compiled images stay. */
  resetRun() {
    this.nodes.clear();
    this.harness = null;
    this.hscratch = null;
    this.callSize = 0;
    this.answerLines = [];
    this.suspended = false;
    this.data = 0;
    this.ended = false;
    this.med = new LogBuf();
    this.err = new LogBuf();
    this.nodeLogs.clear();
    this.opens.length = 0;
    this.lastPoll = null;
  }
  start(s) {
    if (this.loadError) throw new Error(`sim: ${this.loadError}`);
    this.resetRun();
    const hmod = this.modules.get("harness");
    if (hmod === void 0) throw new Error("sim: harness.wasm is not loaded");
    this.fromUs = s.hostFromUs;
    this.seed = s.seed >>> 0;
    this.lead = s.hostNode;
    this.balls = s.nodes.filter((n) => n.id !== s.hostNode).map((n) => n.id);
    const self2 = this;
    const wasi = this.wasi(() => this.needH(), this.med, this.err);
    const env = {
      log: (node, ptr, n) => {
        const e2 = self2.needH();
        self2.logOf(node).append(readBytes(e2, ptr, n));
      },
      exchange: (t) => {
        const e2 = self2.needH();
        if (e2.i32("asyncify_get_state") === 2) {
          e2.call("asyncify_stop_rewind");
          return self2.answerLines.length;
        }
        self2.capture(t);
        self2.data = armUnwind(e2);
        return 0;
      },
      line: (i, dst, cap) => {
        const e2 = self2.needH();
        const text = self2.answerLines[i] ?? "";
        const m = e2.bytes();
        const n = Math.min(cap, MED_LINE);
        m.fill(0, dst, dst + n);
        const b = new TextEncoder().encode(text);
        m.set(b.subarray(0, Math.max(0, n - 1)), dst);
      },
      wake: (node) => {
        self2.wake(node);
      },
      node: (ptr) => {
        self2.dispatch(ptr);
      },
      reload: (node, power, passes) => {
        self2.reload(node, power, passes);
      }
    };
    const inst = new WebAssembly.Instance(hmod, { env, wasi_snapshot_preview1: wasi });
    const e = new Exports(inst.exports);
    this.harness = e;
    if (e.fn.has("_initialize")) e.call("_initialize");
    this.hscratch = new Scratch(e, e.i32("wasm_scratch"), e.i32("wasm_scratch_size"));
    const until = BigInt(Math.max(0, Math.floor(s.untilUs)));
    const from = BigInt(Math.max(0, Math.floor(s.hostFromUs)));
    const rtc0 = BigInt(Math.max(0, Math.floor(s.rtc0Us ?? 0)));
    const jig = s.jig ?? [0, 0, 0];
    e.call("wasm_init", [
      s.seed >>> 0,
      s.realistic ? 1 : 0,
      Number(until & 0xffffffffn),
      Number(until >> 32n),
      Number(from & 0xffffffffn),
      Number(from >> 32n),
      s.hostTickUs >>> 0,
      s.hostNode >>> 0,
      (s.lossPpm ?? 0) >>> 0,
      (s.burst ?? 1) >>> 0,
      (s.pkts ?? 4) >>> 0,
      Number(rtc0 & 0xffffffffn),
      Number(rtc0 >> 32n),
      (s.imuLatUs ?? 0) >>> 0,
      (s.wtrace ?? 0) >>> 0,
      (jig[0] ?? 0) >>> 0,
      (jig[1] ?? 0) >>> 0,
      (jig[2] ?? 0) >>> 0
    ]);
    for (const n of s.nodes) {
      this.makeNode(n.id, n.image, 1, 1, 0, true);
      e.call("wasm_add_node", [n.id]);
    }
    this.hscratch.save();
    try {
      if (s.trace) e.call("wasm_add_trace", [this.hscratch.text(s.trace)]);
      for (const p of s.imu) e.call("wasm_add_imu", [this.hscratch.text(p)]);
      if (s.truth) e.call("wasm_add_truth", [this.hscratch.text(s.truth)]);
    } finally {
      this.hscratch.restore();
    }
  }
  /** The next co-sim poll as JSON, or `{"eof":true}` when the run has ended. */
  poll() {
    if (this.ended) return '{"eof":true}';
    const e = this.needH();
    const how = callAsync(e, this.suspended, this.data, () => {
      e.call("wasm_run");
    });
    if (how === "done") {
      this.ended = true;
      this.suspended = false;
      return '{"eof":true}';
    }
    this.suspended = true;
    const msg = this.lastPoll;
    if (msg === null) throw new Error("sim: the poll yielded without a message");
    return JSON.stringify(msg);
  }
  answer(lines) {
    this.answerLines = [...lines];
  }
  lastPoll = null;
  capture(t) {
    const T = Number(t);
    const leadRaw = this.logOf(this.lead).lines();
    const lead = [];
    for (const ln of leadRaw) {
      const m = LINE.exec(ln);
      const sec = m?.[1];
      const ms = m?.[2];
      const text = m?.[3];
      if (sec === void 0 || ms === void 0 || text === void 0) continue;
      if (text.startsWith("> ")) continue;
      if (stampUs(sec, ms) >= this.fromUs) lead.push(text);
    }
    const balls = {};
    for (const id of this.balls) {
      const rows = [];
      for (const ln of this.logOf(id).lines()) {
        const m = LINE.exec(ln);
        const sec = m?.[1];
        const ms = m?.[2];
        const text = m?.[3];
        if (sec === void 0 || ms === void 0 || text === void 0) continue;
        if (text.startsWith("FXD ")) rows.push([stampUs(sec, ms), text]);
      }
      balls[String(id)] = rows;
    }
    const med = this.med.lines().filter((ln) => ln.startsWith("SIM ") || ln.includes(" NODE ") || ln.includes(" LED node="));
    this.lastPoll = { T, lead, balls, med, med_t: T };
  }
  needH() {
    if (this.harness === null) throw new Error("sim: not started");
    return this.harness;
  }
  logOf(node) {
    let b = this.nodeLogs.get(node);
    if (b === void 0) {
      b = new LogBuf();
      this.nodeLogs.set(node, b);
    }
    return b;
  }
  makeNode(id, image, boots, plat, reas, fill) {
    const mod = this.modules.get(image);
    if (mod === void 0) throw new Error(`sim: image ${image} is not loaded`);
    const nodeBox = { vm: null };
    const env = this.nodeEnv(id, () => {
      const vm2 = nodeBox.vm;
      if (vm2 === null) throw new Error("sim: node not ready");
      return vm2;
    });
    const wasi = this.wasi(
      () => {
        const vm2 = nodeBox.vm;
        if (vm2 === null) throw new Error("sim: node not ready");
        return vm2.e;
      },
      new LogBuf(),
      new LogBuf()
    );
    const inst = new WebAssembly.Instance(mod, { env, wasi_snapshot_preview1: wasi });
    const e = new Exports(inst.exports);
    if (e.fn.has("_initialize")) e.call("_initialize");
    const size = e.i32("wasm_call_size");
    const hsize = this.needH().i32("wasm_call_size");
    if (size !== hsize) throw new Error(`sim: call layout node ${size} harness ${hsize}`);
    if (this.callSize === 0) this.callSize = size;
    const vm = {
      e,
      image,
      boots,
      plat,
      reas,
      booted: false,
      dead: false,
      suspended: false,
      data: 0,
      scratch: new Scratch(e, e.i32("wasm_scratch"), e.i32("wasm_scratch_size"))
    };
    nodeBox.vm = vm;
    if (fill) noise(e, BigInt(this.seed), id, boots);
    this.nodes.set(id, vm);
    return vm;
  }
  nodeEnv(id, vm) {
    const h = () => this.needH();
    const scratch = () => {
      const s = this.hscratch;
      if (s === null) throw new Error("sim: no scratch");
      return s;
    };
    const copyIn = (ptr, n) => {
      const p = scratch().alloc(n);
      writeBytes(h(), p, readBytes(vm().e, ptr, n));
      return p;
    };
    const using = (fn) => {
      scratch().save();
      try {
        return fn();
      } finally {
        scratch().restore();
      }
    };
    return {
      yield: () => {
        const e = vm().e;
        if (e.i32("asyncify_get_state") === 2) {
          e.call("asyncify_stop_rewind");
          return;
        }
        vm().data = armUnwind(e);
      },
      now: () => h().i64("med_local", [id]),
      sleep: (ms) => {
        h().call("med_sleep", [id, ms]);
      },
      con_out: (ptr, n) => {
        using(() => {
          const p = copyIn(ptr, n);
          h().call("wasm_con_out", [id, p, n]);
        });
      },
      led: (r, g, b) => {
        h().call("med_led", [id, r, g, b]);
      },
      stop: (why) => {
        using(() => {
          const p = scratch().text(cstr(vm().e, why));
          h().call("med_node_stop", [id, p]);
        });
        vm().dead = true;
        h().call("wasm_node_alive", [id, 0]);
      },
      reboot: (why) => {
        using(() => {
          const p = scratch().text(cstr(vm().e, why));
          h().call("med_node_reboot", [id, 0n, 0, p]);
        });
        vm().dead = true;
        h().call("wasm_node_alive", [id, 0]);
      },
      power_off: (wptr) => {
        using(() => {
          const n = h().i32("wasm_wake_size");
          const p = copyIn(wptr, n);
          h().call("med_node_off", [id, p]);
        });
        vm().dead = true;
        h().call("wasm_node_alive", [id, 0]);
      },
      loop_clean: () => void 0,
      vbus: () => h().i32("med_vbus", [id]),
      batt_mv: () => h().i32("med_batt_mv", [id]),
      clock_adv: (ad, len, iv) => using(() => {
        const p = len ? copyIn(ad, len) : 0;
        return h().i32("med_clock_adv", [id, p, len, iv]);
      }),
      conn_adv: (ad, len, iv) => using(() => {
        const p = len ? copyIn(ad, len) : 0;
        return h().i32("med_conn_adv", [id, p, len, iv]);
      }),
      scan: (iv, win) => h().i32("med_scan", [id, iv, win]),
      conn_create: (addr, iv, tmo) => using(() => {
        const p = copyIn(addr, 7);
        return h().i32("med_conn_create", [id, p, iv, tmo]);
      }),
      conn_cancel: () => h().i32("med_conn_cancel", [id]),
      conn_tune: (c, w) => h().i32("med_conn_tune", [id, c, w]),
      conn_update: (c, tmo) => h().i32("med_conn_update", [id, c, tmo]),
      conn_disconnect: (c) => h().i32("med_conn_disconnect", [id, c]),
      conn_write: (c, cookie, d, len) => using(() => {
        const p = len ? copyIn(d, len) : 0;
        return h().i32("med_conn_write", [id, c, cookie, p, len]);
      }),
      chan_map: (used) => h().i32("med_chan_map", [id, used]),
      jig_mark: (t, level) => {
        h().call("med_jig_mark", [id, t, level]);
      },
      jig_cancel: () => {
        h().call("med_jig_cancel", [id]);
      },
      jig_take: (tp, cp, lp) => using(() => {
        const p = scratch().alloc(16);
        const r = h().i32("med_jig_take", [id, p, p + 8, p + 9]);
        const v = h().view();
        const nv = vm().e.view();
        nv.setBigUint64(tp, v.getBigUint64(p, true), true);
        nv.setUint8(cp, v.getUint8(p + 8));
        nv.setUint8(lp, v.getUint8(p + 9));
        return r;
      }),
      jig_levels: (lv) => {
        using(() => {
          const p = scratch().alloc(4);
          h().call("med_jig_levels", [id, p]);
          writeBytes(vm().e, lv, readBytes(h(), p, 4));
        });
      },
      dsv_cfg: (dst) => {
        const p = h().i32("wasm_dsv", [id]);
        if (p === 0) return 0;
        const n = h().i32("wasm_dsv_size");
        writeBytes(vm().e, dst, readBytes(h(), p, n));
        return 1;
      }
    };
  }
  wake(id) {
    const vm = this.nodes.get(id);
    if (vm === void 0 || vm.dead) return;
    const run = () => {
      vm.e.call("wasm_boot");
    };
    if (!vm.booted) {
      vm.e.call("wasm_set_node", [id, vm.boots, vm.plat, vm.reas]);
      const how2 = callAsync(vm.e, false, 0, run);
      vm.booted = true;
      vm.suspended = how2 === "unwind";
      return;
    }
    if (!vm.suspended) return;
    const how = callAsync(vm.e, true, vm.data, run);
    vm.suspended = how === "unwind";
    if (how === "done") vm.dead = true;
  }
  dispatch(ptr) {
    const h = this.needH();
    const n = this.callSize;
    const bytes = readBytes(h, ptr, n);
    const id = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true);
    const vm = this.nodes.get(id);
    if (vm === void 0 || !vm.booted) throw new Error(`sim: callback to node ${id} before it booted`);
    const dst = vm.scratch.base;
    writeBytes(vm.e, dst, bytes);
    vm.e.call("wasm_dispatch", [dst]);
    writeBytes(h, ptr, readBytes(vm.e, dst, n));
  }
  reload(id, power, passes) {
    const old = this.nodes.get(id);
    if (old === void 0) return;
    const kept = power !== 1 ? readBytes(old.e, old.e.i32("wasm_ret"), old.e.i32("wasm_ret_size")) : null;
    const boots = old.boots + 1;
    const plat = power === 1 ? 1 : old.plat + passes;
    const reas = power === 3 ? 65536 : power === 4 ? 1048576 : power ? 0 : 4;
    const vm = this.makeNode(id, old.image, boots, plat, reas, kept === null);
    if (kept !== null) writeBytes(vm.e, vm.e.i32("wasm_ret"), kept);
    this.needH().call("wasm_node_alive", [id, 1]);
  }
  wasi(exp, out, err) {
    const fds = /* @__PURE__ */ new Map();
    fds.set(0, { kind: "std", which: "in" });
    fds.set(1, { kind: "std", which: "out" });
    fds.set(2, { kind: "std", which: "err" });
    fds.set(PREOPEN, { kind: "dir", name: "." });
    fds.set(PREOPEN + 1, { kind: "dir", name: "/" });
    let next = PREOPEN + 2;
    const file = (path) => this.files.get(path)?.data ?? null;
    const self2 = this;
    return {
      fd_write: (fd, iovs, niov, nw) => {
        const f = fds.get(Number(fd));
        if (f === void 0) return EBADF;
        const e = exp();
        const v = e.view();
        let total = 0;
        for (let i = 0; i < Number(niov); i++) {
          const p = v.getUint32(Number(iovs) + i * 8, true);
          const n = v.getUint32(Number(iovs) + i * 8 + 4, true);
          const b = readBytes(e, p, n);
          if (f.kind === "std" && f.which === "err") err.append(b);
          else if (f.kind === "std") out.append(b);
          total += n;
        }
        v.setUint32(Number(nw), total, true);
        return ESUCCESS;
      },
      fd_read: (fd, iovs, niov, nr) => {
        const f = fds.get(Number(fd));
        if (f === void 0 || f.kind !== "file") return f === void 0 ? EBADF : EINVAL;
        const e = exp();
        const v = e.view();
        let got = 0;
        for (let i = 0; i < Number(niov); i++) {
          const p = v.getUint32(Number(iovs) + i * 8, true);
          const n = v.getUint32(Number(iovs) + i * 8 + 4, true);
          const take = Math.min(n, f.data.length - f.pos);
          if (take > 0) {
            e.bytes().set(f.data.subarray(f.pos, f.pos + take), p);
            f.pos += take;
            got += take;
          }
        }
        v.setUint32(Number(nr), got, true);
        return ESUCCESS;
      },
      fd_seek: (fd, off, whence, outp) => {
        const f = fds.get(Number(fd));
        if (f === void 0) return EBADF;
        const o = typeof off === "bigint" ? Number(off) : Number(off);
        const w = Number(whence);
        if (f.kind === "file") {
          const base = w === 0 ? 0 : w === 2 ? f.data.length : f.pos;
          f.pos = Math.max(0, base + o);
          exp().view().setBigUint64(Number(outp), BigInt(f.pos), true);
          return ESUCCESS;
        }
        exp().view().setBigUint64(Number(outp), 0n, true);
        return ESUCCESS;
      },
      fd_close: (fd) => {
        if (!fds.delete(Number(fd))) return EBADF;
        return ESUCCESS;
      },
      fd_fdstat_get: (fd, st) => {
        const f = fds.get(Number(fd));
        if (f === void 0) return EBADF;
        const v = exp().view();
        const p = Number(st);
        const ft = f.kind === "dir" ? 3 : f.kind === "file" ? 4 : 2;
        v.setUint8(p, ft);
        v.setUint16(p + 2, 0, true);
        v.setBigUint64(p + 8, 0xffffffffffffffffn, true);
        v.setBigUint64(p + 16, 0xffffffffffffffffn, true);
        return ESUCCESS;
      },
      fd_fdstat_set_flags: () => ESUCCESS,
      fd_prestat_get: (fd, outp) => {
        const f = fds.get(Number(fd));
        if (f === void 0 || f.kind !== "dir") return EBADF;
        const v = exp().view();
        const p = Number(outp);
        v.setUint8(p, 0);
        v.setUint32(p + 4, f.name.length, true);
        return ESUCCESS;
      },
      fd_prestat_dir_name: (fd, path, len) => {
        const f = fds.get(Number(fd));
        if (f === void 0 || f.kind !== "dir") return EBADF;
        const b = new TextEncoder().encode(f.name);
        const n = Math.min(b.length, Number(len));
        exp().bytes().set(b.subarray(0, n), Number(path));
        return ESUCCESS;
      },
      path_open: (dirfd, _flags, path, pathLen, oflags, _rb, _ri, _fdflags, opened) => {
        const dir = fds.get(Number(dirfd));
        if (dir === void 0 || dir.kind !== "dir") return ENOTDIR;
        const e = exp();
        const rel = new TextDecoder().decode(e.bytes().subarray(Number(path), Number(path) + Number(pathLen)));
        const joined = dir.name === "/" ? rel.startsWith("/") ? rel : `/${rel}` : dir.name === "." ? rel : `${dir.name}/${rel}`;
        self2.opens.push(joined);
        const data = file(joined) ?? file(rel) ?? file(rel.replace(/^\.\//, "")) ?? file(rel.replace(/^\//, "")) ?? file(joined.replace(/^\//, ""));
        if (data === null) return ENOENT;
        if (Number(oflags) & 2) return EINVAL;
        const fd = next++;
        fds.set(fd, { kind: "file", data, pos: 0 });
        e.view().setUint32(Number(opened), fd, true);
        return ESUCCESS;
      },
      proc_exit: (code) => {
        const text = new TextDecoder().decode(self2.errBuf());
        throw new Error(`sim: exit ${Number(code)}${text ? `: ${text.slice(-400)}` : ""}`);
      }
    };
  }
  errBuf() {
    return new TextEncoder().encode(this.err.lines().join("\n"));
  }
};
function installSimHost(host) {
  globalThis.simHost = host;
}

// src/proto/types/json.ts
function parseJson(text) {
  return JSON.parse(text);
}

// src/phone/worker.ts
var TICK_MS = 5;
var REPORT_MS = 500;
var BUNDLE = "/app";
var PING_MS = 2e3;
var START_S = 90;
var TICK_FAILS_MAX = 50;
var LARK_WHEEL = "lark-1.2.2-py3-none-any.whl";
var SHIM = `
import json, sys
if ${JSON.stringify(BUNDLE)} not in sys.path:
    sys.path.insert(0, ${JSON.stringify(BUNDLE)})

async def ui4_start(clock, post_ui, post_bridge, page_offset_us, persisted):
    import numpy, lark                              # the start test: the bundle carries both
    from host.studio.engine.drivers import pyodide_entry as PE
    e = await PE.boot(bundle=${JSON.stringify(BUNDLE)}, clock=clock, post_ui=post_ui, post_bridge=post_bridge,
                      page_offset_us=int(page_offset_us))     # L74 (4a)
    e.persisted = persisted
    return e

def ui4_drain(e):
    return json.dumps({"errors": e.errors(), "notes": e.notes()})
`;
var isFn = (x) => typeof x === "function";
var isPyodideModule = (x) => isObj(x) && isFn(x["loadPyodide"]);
var isEntry = (x) => x !== null && (typeof x === "object" || typeof x === "function") && ["connect", "ui", "bridge", "tick"].every((k) => isFn(Reflect.get(x, k)));
var post = (m) => {
  self.postMessage(m);
};
var pongs = /* @__PURE__ */ new Map();
var ports = new WorkerPorts();
var entry = null;
var dead = null;
var pendingUi = [];
var stage = "init";
function setStage(next) {
  stage = next;
  post({ t: "stage", stage: next });
}
var timers = [];
function die(why) {
  if (dead !== null) return;
  dead = why;
  for (const t of timers) clearInterval(t);
  for (const p of pendingUi.splice(0)) p.close();
  post({ t: "failed", why });
}
self.addEventListener("securitypolicyviolation", (e) => {
  const d = e instanceof SecurityPolicyViolationEvent ? `${e.effectiveDirective} (${e.blockedURI})` : "?";
  die(`CSP refused ${d} during ${stage}`);
});
var SIM_IMAGES = ["harness", "lead_y", "ball_y"];
async function loadSim(base) {
  const host = new SimHost();
  try {
    for (const name of SIM_IMAGES) {
      const r = await fetch(new URL(`sim/${name}.wasm`, base));
      if (!r.ok) throw new Error(`${name}.wasm: ${r.status}`);
      host.setModule(name, await WebAssembly.compile(await r.arrayBuffer()));
    }
  } catch (e) {
    host.setLoadError(e instanceof Error ? e.message : String(e));
  }
  installSimHost(host);
}
async function start(bridge, persisted) {
  setStage("offset");
  const off = await measureOffset(
    (i) => new Promise((resolve, reject) => {
      pongs.set(i, resolve);
      post({ t: "ping", i });
      setTimeout(() => reject(new Error(`ping ${i}: no pong in ${PING_MS} ms`)), PING_MS);
    })
  );
  const base = new URL("./", import.meta.url);
  const simReady = true ? loadSim(base) : Promise.resolve();
  const pyodideUrl = new URL("pyodide/", base).href;
  setStage("pyodide");
  const mod = await import(`${pyodideUrl}pyodide.js`);
  if (!isPyodideModule(mod)) throw new Error("pyodide.js: no loadPyodide");
  const py = await mod.loadPyodide({ indexURL: pyodideUrl, fullStdLib: false });
  setStage("packages");
  await py.loadPackage(["numpy", `${pyodideUrl}${LARK_WHEEL}`], { checkIntegrity: true, messageCallback: () => void 0 });
  setStage("bundle");
  const r = await fetch(new URL("py/bundle.tar.gz", base));
  if (!r.ok) throw new Error(`py/bundle.tar.gz: ${r.status}`);
  py.unpackArchive(await r.arrayBuffer(), "gztar", { extractDir: BUNDLE });
  setStage("boot");
  await simReady;
  await py.runPythonAsync(SHIM);
  const startFn = py.globals.get("ui4_start");
  const drainFn = py.globals.get("ui4_drain");
  if (!isFn(startFn) || !isFn(drainFn)) throw new Error("start shim missing");
  const clockS = () => (performance.timeOrigin + performance.now()) / 1e3;
  const e = await startFn(clockS, ports.postUi, ports.postBridge, off.page_offset_us, persisted);
  if (!isEntry(e)) throw new Error("boot did not return an entry");
  const tick = Reflect.get(e, "tick");
  if (!isFn(tick)) throw new Error("entry.tick");
  let lastErr = "";
  const drain = () => {
    const errors = ports.errors.splice(0);
    let notes = [];
    try {
      const out2 = drainFn(e);
      const v = typeof out2 === "string" ? parseJson(out2) : null;
      if (isObj(v) && Array.isArray(v["errors"]) && Array.isArray(v["notes"])) {
        errors.push(...v["errors"].map(String));
        notes = v["notes"].map(String);
      }
    } catch (x) {
      errors.push(`drain: ${x instanceof Error ? x.message : String(x)}`);
    }
    const out = errors.filter((x) => x !== lastErr);
    if (errors.length > 0) lastErr = errors[errors.length - 1] ?? "";
    return { errors: out, notes };
  };
  const first = drain();
  if (dead !== null) return;
  setStage("running");
  ports.attachBridge(e, bridge);
  entry = e;
  for (const p of pendingUi.splice(0)) ports.attachUi(e, p);
  let tickFails = 0;
  timers.push(
    setInterval(() => {
      try {
        tick();
        tickFails = 0;
      } catch (x) {
        const why = `tick: ${x instanceof Error ? x.message : String(x)}`;
        ports.errors.push(why);
        if (++tickFails >= TICK_FAILS_MAX) die(`the engine stopped: ${why}`);
      }
    }, TICK_MS),
    setInterval(() => {
      const d = drain();
      if (d.errors.length > 0 || d.notes.length > 0) post({ t: "report", ...d });
    }, REPORT_MS)
  );
  post({ t: "ready", ...off, notes: first.notes });
  if (first.errors.length > 0) post({ t: "report", errors: first.errors, notes: [] });
}
var started = false;
self.onmessage = (ev) => {
  const m = asToWorker(ev.data);
  if (m === null) return;
  if (m.t === "pong") {
    pongs.get(m.i)?.(m.page);
    pongs.delete(m.i);
  } else if (m.t === "connect") {
    if (dead !== null) m.port.close();
    else if (entry === null) pendingUi.push(m.port);
    else ports.attachUi(entry, m.port);
  } else if (!started) {
    started = true;
    setTimeout(() => {
      if (entry === null) die(`the start took longer than ${START_S} s (at ${stage})`);
    }, START_S * 1e3);
    start(m.bridge, m.persisted).catch((x) => {
      die(`${stage}: ${x instanceof Error ? x.message : String(x)}`);
    });
  }
};
