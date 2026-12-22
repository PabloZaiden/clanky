export function playStep(tick, length, trigger) {
  const step = tick === 0 ? 0 : (tick - 1) % length + 1;
  if (step >= length) return;
  trigger(step);
}
