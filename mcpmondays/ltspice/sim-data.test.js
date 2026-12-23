#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");

const root = __dirname;
const data = JSON.parse(fs.readFileSync(path.join(root, "sim-data.json"), "utf8"));

function assert(cond, msg) {
  if (!cond) {
    console.error("FAIL:", msg);
    process.exitCode = 1;
  } else {
    console.log("ok:", msg);
  }
}

assert(Array.isArray(data.iterations) && data.iterations.length === 3, "three agent iterations");
assert(Array.isArray(data.presets) && data.presets.length === 12, "twelve gain/filter presets");
assert(/ngspice/i.test(data.meta.simulator), "metadata names ngspice");

const [i1, i2, i3] = data.iterations;
assert(i1.specs.pass.gain === false && i1.specs.pass.power === false, "iteration 1 fails gain and power");
assert(i1.specs.cmrr60_db < 80 && i1.specs.cmrr120_db < 80, "iteration 1 CMRR below 80 dB at 60 Hz and 120 Hz");
assert(i2.specs.pass.gain === true && i2.specs.pass.passband === true, "iteration 2 hits gain and passband");
assert(i2.specs.cmrr60_db < 80 && i2.specs.cmrr120_db < 80, "iteration 2 CMRR still fails at 60 Hz and 120 Hz");
assert(i2.specs.pass.power === false, "iteration 2 still over the power budget");
assert(i3.specs.all_pass === true, "iteration 3 passes every spec");
assert(i3.specs.cmrr60_db >= 80 && i3.specs.cmrr120_db >= 80, "iteration 3 CMRR passes at 60 Hz and 120 Hz");
assert(i3.specs.power_mW < 10, "iteration 3 power under 10 mW");
assert(data.meta.stimulus.emg_hz === 150, "EMG burst is centered at 150 Hz");
assert(data.meta.stimulus.cm120_mV > 0, "stimulus includes 120 Hz ballast hum");
assert(i3.tran.cm.t.length === i3.tran.clean.t.length, "transient grids line up");
assert(i3.ac.f[0] <= 1.01 && i3.ac.f[i3.ac.f.length - 1] >= 9990, "AC sweep covers 1 Hz to 10 kHz");

for (const it of data.iterations) {
  const net = path.join(root, it.netlist_file);
  assert(fs.existsSync(net), "netlist exists: " + it.netlist_file);
  const txt = fs.readFileSync(net, "utf8");
  assert(txt.includes("XU1") && txt.includes(".tran"), it.id + " netlist has the IA and a transient");
  assert(txt.includes("150") && txt.includes("120"), it.id + " netlist has 150 Hz EMG and 120 Hz ballast hum");
}

const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
assert(html.includes("Download Post Image"), "page has a post-image download");
assert(html.includes("ngspice"), "page is transparent about ngspice");
assert(html.includes("My Results"), "page has a My Results section");
assert(html.includes("LTspice 26.1.1"), "page names the LTspice MCP versions");
assert(html.includes("Play Demo"), "page has a Play Demo button");
assert(html.includes("120 Hz"), "page explains 120 Hz ballast hum");
assert(html.includes('id="demo-dock"'), "page has a frozen demo caption dock");
assert(html.includes('id="demo-hand"'), "page has a demo hand pointer");
assert(html.includes("READ_MS_PER_WORD = 430"), "demo pace uses casual reading speed");
assert(html.includes("BEAT_FLOOR_MS = 8000"), "demo beats have an 8 second floor");
assert(html.includes('id="demo-meter-fill"'), "demo progress meter is present");
assert(html.includes("sch-rg") && html.includes("sch-diff") && html.includes("sch-filter"), "schematic exposes glow groups for Rg, R3b, and the filter");
assert(html.includes("Beat 2 · Iteration 1 input stage and Rg"), "demo walks through the iteration 1 schematic");
assert(html.includes("Beat 9 · Iteration 3 matched R3b"), "demo walks through the iteration 3 schematic");
assert(html.includes("Beat 5 · Iteration 1 Bode plot"), "demo explains the iteration 1 Bode plot");
assert(html.includes("Beat 7 · Iteration 2 Bode plot"), "demo shows the iteration 2 Bode plot");
assert(html.includes("Beat 11 · Iteration 3 Bode plot"), "demo shows the iteration 3 Bode plot");
assert(html.includes("log scale"), "demo explains the Bode frequency axis");

if (process.exitCode) {
  console.error("sim-data tests failed");
  process.exit(1);
}
console.log("all checks passed");
