import { playStep } from "./clock.js";

let downbeats = 0;
let duplicates = 0;
for (let tick = 0; tick < 64 * 16; tick++) {
  let hits = 0;
  playStep(tick, 16, step => {
    if (step === 0) downbeats++;
    if (++hits > 1) duplicates++;
  });
}
console.log(`64 bars, ${downbeats} downbeats, ${duplicates} duplicate triggers`);
if (downbeats !== 64 || duplicates) process.exitCode = 1;
