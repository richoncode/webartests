#!/usr/bin/env python3
"""Run ngspice on the EMG front-end netlists and write sim-data.json.

The HTML page loads that JSON. Re-run this script after changing a netlist
parameter; the curves on the page are the simulator output, not hand-drawn.
"""
from __future__ import annotations

import json
import math
import os
import re
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
NETLIST_DIR = ROOT / "netlists"
OUT_JSON = ROOT / "sim-data.json"

R1 = 24.9e3
R2 = 10.0e3
R3 = 10.0e3
VCC = 1.65
VEE = -1.65
AOL = 2.0e5
VDM = 0.8e-3
EMG_HZ = 150.0
VCM60 = 0.08
VCM120 = 0.035

# Iteration story: baseline misses every spec, then gain/passband, then CMRR + power.
ITERATIONS = [
    {
        "id": "iter1",
        "n": 1,
        "title": "Baseline",
        "blurb": "Wideband gain, loose resistor match, and milliamp op-amps. The ~150 Hz muscle burst is buried in 60 Hz mains hum and 120 Hz ballast hum, and the rails burn more than 10 mW.",
        "rg": 1245.0,
        "rhp": 796e3,
        "chp": 100e-9,
        "rlp": 3.98e3,
        "clp": 10e-9,
        "r3m": 1.50,
        "iq": 1.20e-3,
        "gbw": 8.0e6,
        "tuned": [],
    },
    {
        "id": "iter2",
        "n": 2,
        "title": "Gain and passband",
        "blurb": "Rg and the bandpass RC values now hit 20–500 Hz and a gain near 1000. The difference-amp resistors are still 35% off, so 60 Hz and 120 Hz CMRR stay short of 80 dB, and the op-amps are still high-current.",
        "rg": 49.9,
        "rhp": 72.3e3,
        "chp": 100e-9,
        "rlp": 29.4e3,
        "clp": 10e-9,
        "r3m": 1.35,
        "iq": 1.20e-3,
        "gbw": 8.0e6,
        "tuned": ["Rg", "Rhp", "Rlp"],
    },
    {
        "id": "iter3",
        "n": 3,
        "title": "Spec-passing",
        "blurb": "Matched 0.1% difference-amp resistors lift CMRR at both 60 Hz and 120 Hz, and micropower bias drops the front end under 10 mW. Gain and passband stay inside the limits.",
        "rg": 49.9,
        "rhp": 72.3e3,
        "chp": 100e-9,
        "rlp": 29.4e3,
        "clp": 10e-9,
        "r3m": 1.001,
        "iq": 80e-6,
        "gbw": 1.2e6,
        "tuned": ["Rg", "Rhp", "Rlp", "R3b", "Iq"],
    },
]

GAIN_PRESETS = [
    {"id": "g250", "label": "Gain ~250", "rg": 199.2},
    {"id": "g500", "label": "Gain ~500", "rg": 99.6},
    {"id": "g1000", "label": "Gain ~1000", "rg": 49.9},
    {"id": "g2000", "label": "Gain ~2000", "rg": 24.9},
]

FILTER_PRESETS = [
    {"id": "bp_narrow", "label": "10–250 Hz", "rhp": 159e3, "chp": 100e-9, "rlp": 63.6e3, "clp": 10e-9},
    {"id": "bp_emg", "label": "20–500 Hz", "rhp": 72.3e3, "chp": 100e-9, "rlp": 29.4e3, "clp": 10e-9},
    {"id": "bp_wide", "label": "40–800 Hz", "rhp": 39.8e3, "chp": 100e-9, "rlp": 19.9e3, "clp": 10e-9},
]


def spice_num(x: float) -> str:
    ax = abs(x)
    if ax >= 1e6:
        return f"{x/1e6:.6g}Meg"
    if ax >= 1e3:
        return f"{x/1e3:.6g}k"
    if ax >= 1:
        return f"{x:.6g}"
    if ax >= 1e-3:
        return f"{x/1e-3:.6g}m"
    if ax >= 1e-6:
        return f"{x/1e-6:.6g}u"
    if ax >= 1e-9:
        return f"{x/1e-9:.6g}n"
    if ax >= 1e-12:
        return f"{x/1e-12:.6g}p"
    return f"{x:.6g}"


def opamp_subckt() -> str:
    return """* Behavioral op-amp used for every stage: finite Aol, one GBW pole, Iq from each rail.
.subckt oa inp inn out vcc vee
Rin inp inn 20Meg
G1 0 mid inp inn {Aol/1k}
Rmid mid 0 1k
Cmid mid 0 {Aol/(6.283185307*GBW*1k)}
Ebuf out 0 mid 0 1
Iqpos vcc 0 {Iq}
Iqneg 0 vee {Iq}
.ends
"""


def circuit_body(p: dict, drive: str) -> str:
    r3b = R3 * p["r3m"]
    return f"""{opamp_subckt()}
.param Aol={spice_num(AOL)} GBW={spice_num(p['gbw'])} Iq={spice_num(p['iq'])}

Vcc vcc 0 {VCC}
Vee vee 0 {VEE}
Vmid vg 0 0

{drive}

* Electrode returns to the mid-rail virtual ground.
Rbp inp vg 10Meg
Rbn inn vg 10Meg

XU1 inp fb1 o1 vcc vee oa
XU2 inn fb2 o2 vcc vee oa
XU3 o2d o1d oia vcc vee oa
XU4 hp_in hp_fb hp vcc vee oa
XU5 lp_in out out vcc vee oa

R1a o1 fb1 {spice_num(R1)}
R1b o2 fb2 {spice_num(R1)}
Rg  fb1 fb2 {spice_num(p['rg'])}

R2a o1  o1d {spice_num(R2)}
R2b o2  o2d {spice_num(R2)}
R3a o1d oia {spice_num(R3)}
R3b o2d vg  {spice_num(r3b)}

Chp oia hp_in {spice_num(p['chp'])}
Rhp hp_in vg  {spice_num(p['rhp'])}
Rhpf hp hp_fb 1k

Rlp hp lp_in {spice_num(p['rlp'])}
Clp lp_in vg {spice_num(p['clp'])}
"""


def tran_drive(with_cm: bool) -> str:
    if with_cm:
        cm = (
            f"Vcm60 cm60 0 SIN(0 {VCM60} 60)\n"
            f"Vcm120 cm120 0 SIN(0 {VCM120} 120)\n"
            "Bcm cm 0 V = V(cm60)+V(cm120)"
        )
    else:
        cm = "Vcm cm 0 0"
    return f"""* Differential EMG burst near 150 Hz, optionally riding on 60 Hz mains
* and 120 Hz fluorescent-ballast common-mode hum.
Bdm dm 0 V = {VDM}*sin(2*3.14159265*{EMG_HZ}*time)*(1/(1+exp(-80*(time-0.12))))*(1/(1+exp(80*(time-0.42))))*(0.55+0.45*sin(2*3.14159265*7*time))
{cm}
Binp inp 0 V = V(cm)+0.5*V(dm)
Binn inn 0 V = V(cm)-0.5*V(dm)
"""


def ac_diff_drive() -> str:
    return """* Differential AC: V(inp)-V(inn) = 1 V.
Vinp inp 0 DC 0 AC 0.5
Vinn inn 0 DC 0 AC -0.5
"""


def ac_cm_drive() -> str:
    return """* Common-mode AC: both electrodes driven together.
Vinp inp 0 DC 0 AC 1
Vinn inn 0 DC 0 AC 1
"""


def netlist_text(p: dict, title: str) -> str:
    """Human-readable transient netlist shown on the page."""
    return (
        f"* {title}\n"
        f"* 3-op-amp instrumentation amplifier + active 20-500 Hz bandpass\n"
        f"* Supplies: +/-{VCC} V. Behavioral op-amps with Iq = {spice_num(p['iq'])} A.\n"
        f".title {title}\n\n"
        + circuit_body(p, tran_drive(True))
        + "\n.tran 0.5m 0.55\n.end\n"
    )


def run_ngspice(cir: str, work: Path) -> str:
    cir_path = work / "run.cir"
    log_path = work / "run.log"
    cir_path.write_text(cir)
    proc = subprocess.run(
        ["ngspice", "-b", "-o", str(log_path), str(cir_path)],
        cwd=work,
        capture_output=True,
        text=True,
    )
    log = log_path.read_text() if log_path.exists() else ""
    if proc.returncode != 0:
        raise RuntimeError(f"ngspice failed ({proc.returncode}):\n{log}\n{proc.stderr}")
    if "Error:" in log or "fatal" in log.lower():
        # gmin warnings are fine; hard errors are not
        hard = [ln for ln in log.splitlines() if re.search(r"\bError\b", ln)]
        if hard:
            raise RuntimeError("ngspice error:\n" + "\n".join(hard) + "\n" + log[-2000:])
    return log


def parse_print_table(text: str, ncols: int) -> list[list[float]]:
    rows = []
    for line in text.splitlines():
        parts = line.split()
        if len(parts) < ncols + 1:
            continue
        if not re.match(r"^\d+$", parts[0]):
            continue
        try:
            nums = [float(x) for x in parts[1 : 1 + ncols]]
        except ValueError:
            continue
        rows.append(nums)
    return rows


def parse_wrdata(path: Path) -> list[list[float]]:
    rows = []
    with path.open() as f:
        header = f.readline()
        for line in f:
            parts = line.split()
            if not parts:
                continue
            rows.append([float(x) for x in parts])
    return rows


def resample(rows: list[tuple[float, float, float, float]], dt: float, tstop: float) -> list:
    """Linear-interpolate onto a uniform time grid so CM and clean runs line up."""
    if not rows:
        return []
    out = []
    j = 0
    n = int(round(tstop / dt))
    for i in range(n + 1):
        t = min(tstop, i * dt)
        while j + 1 < len(rows) and rows[j + 1][0] < t:
            j += 1
        if j + 1 >= len(rows):
            out.append((t,) + rows[-1][1:])
            continue
        t0, t1 = rows[j][0], rows[j + 1][0]
        u = 0.0 if t1 == t0 else (t - t0) / (t1 - t0)
        vals = tuple(rows[j][k] + u * (rows[j + 1][k] - rows[j][k]) for k in range(1, 4))
        out.append((t,) + vals)
    return out


def interp_x(rows: list[tuple[float, float]], y_target: float, rising: bool) -> float | None:
    for i in range(1, len(rows)):
        x0, y0 = rows[i - 1]
        x1, y1 = rows[i]
        if rising and y0 < y_target <= y1 or (not rising and y0 > y_target >= y1):
            if y1 == y0:
                return x1
            t = (y_target - y0) / (y1 - y0)
            # log-frequency interpolation
            if x0 > 0 and x1 > 0:
                return 10 ** (math.log10(x0) + t * (math.log10(x1) - math.log10(x0)))
            return x0 + t * (x1 - x0)
    return None


def nearest(rows: list[tuple[float, float]], f: float) -> tuple[float, float]:
    return min(rows, key=lambda r: abs(r[0] - f))


def simulate_case(p: dict, work: Path) -> dict:
    # Operating point / power
    op_cir = (
        ".title op\n"
        + circuit_body(p, "Vinp inp 0 0\nVinn inn 0 0\n")
        + """
.op
.control
run
print i(Vcc) i(Vee)
.endc
.end
"""
    )
    op_log = run_ngspice(op_cir, work)
    ivcc = ivee = None
    # After .op, ngspice prints a table; also try i(vcc)
    m = re.search(r"i\(vcc\)\s+([-+0-9.eE]+)", op_log, re.I)
    n = re.search(r"i\(vee\)\s+([-+0-9.eE]+)", op_log, re.I)
    if m and n:
        ivcc = float(m.group(1))
        ivee = float(n.group(1))
    else:
        # fallback: parse node branch lines from the OP table
        mv = re.search(r"vcc#branch\s+([-+0-9.eE]+)", op_log)
        nv = re.search(r"vee#branch\s+([-+0-9.eE]+)", op_log)
        if not (mv and nv):
            raise RuntimeError("could not read supply currents\n" + op_log[-1500:])
        ivcc = float(mv.group(1))
        ivee = float(nv.group(1))
    power_w = abs(ivcc) * VCC + abs(ivee) * abs(VEE)

    trans = {}
    for key, with_cm in (("cm", True), ("clean", False)):
        dat = work / f"tran_{key}.txt"
        if dat.exists():
            dat.unlink()
        cir = (
            f".title tran_{key}\n"
            + circuit_body(p, tran_drive(with_cm))
            + f"""
.tran 0.25m 0.55 0 0.25m
.control
set wr_singlescale
set wr_vecnames
run
wrdata {dat} time v(dm) v(inp) v(out)
.endc
.end
"""
        )
        run_ngspice(cir, work)
        raw = parse_wrdata(dat)
        # wrdata with wr_singlescale still repeats time; keep unique columns by header width
        # Expected: time, time, v(dm), v(inp), v(out)  OR time v(dm) v(inp) v(out)
        samples = []
        for row in raw:
            if len(row) >= 5:
                t, vdm, vinp, vout = row[0], row[2], row[3], row[4]
            elif len(row) >= 4:
                t, vdm, vinp, vout = row[0], row[1], row[2], row[3]
            else:
                continue
            samples.append((t, vdm, vinp, vout))
        samples = resample(samples, 0.0005, 0.55)
        trans[key] = {
            "t": [round(s[0], 6) for s in samples],
            "vdm_mV": [round(s[1] * 1e3, 5) for s in samples],
            "vinp_mV": [round(s[2] * 1e3, 4) for s in samples],
            "vout_mV": [round(s[3] * 1e3, 4) for s in samples],
        }

    ac_dat = work / "ac_diff.txt"
    cm_dat = work / "ac_cm.txt"
    for path in (ac_dat, cm_dat):
        if path.exists():
            path.unlink()

    ac_cir = (
        ".title ac_diff\n"
        + circuit_body(p, ac_diff_drive())
        + f"""
.ac dec 24 1 10k
.control
run
print frequency vdb(out) vp(out)
.endc
.end
"""
    )
    ac_log = run_ngspice(ac_cir, work)
    ac_rows = parse_print_table(ac_log, 3)
    if len(ac_rows) < 10:
        raise RuntimeError("AC differential parse failed\n" + ac_log[-1500:])

    cm_cir = (
        ".title ac_cm\n"
        + circuit_body(p, ac_cm_drive())
        + """
.ac dec 24 1 10k
.control
run
print frequency vdb(out)
.endc
.end
"""
    )
    cm_log = run_ngspice(cm_cir, work)
    cm_rows = parse_print_table(cm_log, 2)
    if len(cm_rows) < 10:
        raise RuntimeError("AC common-mode parse failed\n" + cm_log[-1500:])

    mag = [(r[0], r[1]) for r in ac_rows]
    phase = [(r[0], r[2] * 180.0 / math.pi) for r in ac_rows]
    acm = [(r[0], r[1]) for r in cm_rows]

    # midband: max magnitude between 40 and 200 Hz
    mid_candidates = [r for r in mag if 40 <= r[0] <= 200]
    mid_db = max(r[1] for r in mid_candidates)
    gain = 10 ** (mid_db / 20.0)
    target = mid_db - 3.0
    f_lo = interp_x(mag, target, rising=True)
    # high-side: after the peak
    peak_i = max(range(len(mag)), key=lambda i: mag[i][1])
    f_hi = interp_x(mag[peak_i:], target, rising=False)

    ad60 = nearest(mag, 60.0)[1]
    acm60 = nearest(acm, 60.0)[1]
    cmrr60 = ad60 - acm60
    ad120 = nearest(mag, 120.0)[1]
    acm120 = nearest(acm, 120.0)[1]
    cmrr120 = ad120 - acm120

    ac = {
        "f": [round(r[0], 5) for r in mag],
        "mag_db": [round(r[1], 4) for r in mag],
        "phase_deg": [round(pdeg, 3) for _, pdeg in phase],
        "acm_db": [round(nearest(acm, r[0])[1], 4) for r in mag],
    }

    specs = {
        "gain": gain,
        "gain_db": mid_db,
        "f_lo": f_lo,
        "f_hi": f_hi,
        "cmrr60_db": cmrr60,
        "cmrr120_db": cmrr120,
        "power_mW": power_w * 1e3,
        "pass": {
            "gain": 800.0 <= gain <= 1200.0,
            "passband": (f_lo is not None and f_hi is not None and 15.0 <= f_lo <= 30.0 and 400.0 <= f_hi <= 650.0),
            "cmrr": cmrr60 >= 80.0 and cmrr120 >= 80.0,
            "power": power_w * 1e3 < 10.0,
        },
    }
    specs["all_pass"] = all(specs["pass"].values())

    return {
        "params": {
            "rg": p["rg"],
            "r1": R1,
            "r2": R2,
            "r3": R3,
            "r3b": R3 * p["r3m"],
            "r3m": p["r3m"],
            "rhp": p["rhp"],
            "chp": p["chp"],
            "rlp": p["rlp"],
            "clp": p["clp"],
            "iq": p["iq"],
            "gbw": p["gbw"],
        },
        "specs": specs,
        "tran": trans,
        "ac": ac,
        "netlist": netlist_text(p, p.get("title", "EMG front end")),
    }


def merge_preset(base: dict, gain: dict, filt: dict) -> dict:
    p = dict(base)
    p["rg"] = gain["rg"]
    p["rhp"] = filt["rhp"]
    p["chp"] = filt["chp"]
    p["rlp"] = filt["rlp"]
    p["clp"] = filt["clp"]
    p["title"] = f"Preset {gain['label']} · {filt['label']}"
    return p


def main() -> None:
    NETLIST_DIR.mkdir(parents=True, exist_ok=True)
    ver_lines = subprocess.check_output(["ngspice", "--version"], text=True).splitlines()
    ngspice_ver = "ngspice"
    for line in ver_lines:
        if "ngspice-" in line.lower():
            ngspice_ver = line.replace("*", "").strip().split(":")[0].strip()
            break

    results = {
        "meta": {
            "simulator": ngspice_ver,
            "featured_server": "Analog Devices LTspice MCP",
            "note": "Curves were simulated with ngspice from the netlists on this page. The featured MCP server is Analog Devices LTspice MCP (LTspice 26.1.1+, MCP enhancements in 26.2.1).",
            "specs": {
                "gain": "800–1200 V/V",
                "passband": "20–500 Hz (−3 dB within 15–30 Hz and 400–650 Hz)",
                "cmrr60": "≥ 80 dB at 60 Hz",
                "cmrr120": "≥ 80 dB at 120 Hz",
                "power": "< 10 mW",
            },
            "stimulus": {
                "emg_peak_mV": VDM * 1e3,
                "emg_hz": EMG_HZ,
                "cm60_mV": VCM60 * 1e3,
                "cm120_mV": VCM120 * 1e3,
                "supplies_V": [VEE, VCC],
            },
        },
        "iterations": [],
        "presets": [],
    }

    with tempfile.TemporaryDirectory(prefix="emg-spice-") as tmp:
        work = Path(tmp)
        for it in ITERATIONS:
            print(f"simulating {it['id']} …", flush=True)
            case = simulate_case(it, work)
            net_path = NETLIST_DIR / f"{it['id']}.cir"
            net_path.write_text(case["netlist"])
            results["iterations"].append(
                {
                    "id": it["id"],
                    "n": it["n"],
                    "title": it["title"],
                    "blurb": it["blurb"],
                    "tuned": it["tuned"],
                    "netlist_file": f"netlists/{it['id']}.cir",
                    **{k: case[k] for k in ("params", "specs", "tran", "ac", "netlist")},
                }
            )
            s = case["specs"]
            print(
                f"  gain={s['gain']:.1f}  flo={s['f_lo']:.1f}  fhi={s['f_hi']:.1f}  "
                f"cmrr60={s['cmrr60_db']:.1f} dB  cmrr120={s['cmrr120_db']:.1f} dB  P={s['power_mW']:.2f} mW  pass={s['pass']}",
                flush=True,
            )

        base = dict(ITERATIONS[-1])
        for g in GAIN_PRESETS:
            for f in FILTER_PRESETS:
                pid = f"{g['id']}__{f['id']}"
                print(f"simulating preset {pid} …", flush=True)
                p = merge_preset(base, g, f)
                case = simulate_case(p, work)
                net_path = NETLIST_DIR / f"preset_{pid}.cir"
                net_path.write_text(case["netlist"])
                results["presets"].append(
                    {
                        "id": pid,
                        "gain_id": g["id"],
                        "filter_id": f["id"],
                        "gain_label": g["label"],
                        "filter_label": f["label"],
                        "netlist_file": f"netlists/preset_{pid}.cir",
                        **{k: case[k] for k in ("params", "specs", "tran", "ac", "netlist")},
                    }
                )
                s = case["specs"]
                print(
                    f"  gain={s['gain']:.1f}  flo={s['f_lo']:.1f}  fhi={s['f_hi']:.1f}  "
                    f"cmrr60={s['cmrr60_db']:.1f} dB  cmrr120={s['cmrr120_db']:.1f} dB  P={s['power_mW']:.2f} mW",
                    flush=True,
                )

    # Shared template netlist
    (NETLIST_DIR / "emg_afe.cir").write_text(results["iterations"][-1]["netlist"])
    OUT_JSON.write_text(json.dumps(results, separators=(",", ":")))
    print(f"wrote {OUT_JSON} ({OUT_JSON.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
