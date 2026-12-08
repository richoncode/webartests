# Real recordings (training / regression set)

Every real recording Richard makes with the page's **Record / Copy** buttons goes here, gzipped, and is listed in `index.json` (date and time in PST, algorithm mode, device, px/mm, duration, event and frame counts, one-line motion description). The tests and the analysis tool run over the whole set, so a new recording is automatically part of the regression suite.

Add one: `node wasm/add-recording.mjs <file> "<one-line description of the motion>" ["YYYY-MM-DD HH:MM PST"] ["<notes>"]` (accepts the plain text or a `.gz`; checks the replay reproduces it).

- `node wasm/replay-recording.mjs recordings/<file>.txt.gz` replays one recording through the core and checks it against what the page showed (`REPRODUCED`).
- `node wasm/analyze-recordings.mjs [--before old.wasm]` runs all of them: shake spectrum, stalls, time pinned and residual text motion for v180 and the new mode (current build, and optionally an older wasm).
- `node wasm/real-recording.test.mjs` is the regression test over the set.

The "time" is when the recording reached the chat, not necessarily when it was made. Residuals are measured against the displacement integrated from the recorded accelerations (acausal, above 0.7 Hz and above 2 Hz), which is a yardstick, not a physical ground truth.
