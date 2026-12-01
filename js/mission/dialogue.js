const MIN_LINE_TIME = 1.5;

function lineDuration({ text }) {
  return Math.max(MIN_LINE_TIME, 0.9 + (text?.length || 0) * 0.085);
}

export function createDialogue({ onStart, onLine, onFrame, onEnd }) {
  let lines = [];
  let index = 0;
  let elapsed = 0;
  let skip = false;
  let onDone;

  function shot() {
    return index >= Math.max(1, Math.ceil(lines.length / 2)) ? 1 : 0;
  }

  function reset() {
    lines = [];
    onDone = undefined;
  }

  return {
    start(script, done) {
      if (!script?.length) { done?.(); return; }
      lines = script.slice();
      onDone = done;
      index = 0;
      elapsed = 0;
      skip = false;
      onStart();
      onLine(lines[index]);
      onFrame(0.016, shot());
    },
    skip() { skip = true; },
    reset,
    tick(dt) {
      if (!lines.length) return;
      onFrame(dt, shot());
      elapsed += dt;
      if (!skip && elapsed < lineDuration(lines[index])) return;
      skip = false;
      elapsed = 0;
      index++;
      if (index < lines.length) {
        onLine(lines[index]);
      } else {
        const done = onDone;
        reset();
        onEnd();
        done?.();
      }
    },
  };
}
