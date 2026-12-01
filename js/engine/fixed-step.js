const STEP = 1 / 60;
const MAX_STEPS = 5;
export const MAX_FRAME_DELTA = 0.25;

/** Accumulate frame time independently of the browser clock and renderer. */
export function createFixedStep({ step, capture, consumeInput }) {
  let accumulated = 0;

  return {
    reset() { accumulated = 0; },
    get alpha() { return accumulated / STEP; },

    advance(frameDelta) {
      accumulated += Math.min(frameDelta, MAX_FRAME_DELTA);
      let steps = 0;
      while (accumulated >= STEP && steps < MAX_STEPS) {
        if (accumulated - STEP < STEP || steps === MAX_STEPS - 1) capture();
        step(STEP);
        // A pressed key or wheel step is consumed by one simulation step.
        if (steps === 0) consumeInput();
        accumulated -= STEP;
        steps++;
      }
      // Drop backlog when rendering cannot keep up with the simulation.
      if (steps === MAX_STEPS) accumulated = 0;
      return steps;
    },
  };
}
