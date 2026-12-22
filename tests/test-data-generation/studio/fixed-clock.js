export function playStep(tick, length, trigger) {
  const step = tick % length;
  trigger(step);
}
