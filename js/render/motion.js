import { Euler, Quaternion, Vector3 } from '../../vendor/three.module.js';

// The simulation owns the transforms outside a draw. Interpolate the last completed
// step, even on a render frame that did not advance the simulation.
export function createRenderMotion() {
  let poses = new WeakMap();
  const applied = [];

  return {
    clear() {
      poses = new WeakMap();
    },

    capture(object) {
      if (!object) return;
      let pose = poses.get(object);
      if (!pose) {
        pose = {
          object,
          position: new Vector3(), rotation: new Quaternion(),
          currentPosition: new Vector3(), currentRotation: new Euler(),
          visible: false,
        };
        poses.set(object, pose);
      }
      pose.position.copy(object.position);
      pose.rotation.copy(object.quaternion);
      pose.visible = object.visible;
    },

    blend(object, alpha) {
      if (!object || alpha >= 1) return;
      const pose = poses.get(object);
      if (!pose?.visible || !object.visible) return;
      // A checkpoint, teleport or late traffic correction should snap to its destination.
      const distance = pose.position.distanceToSquared(object.position);
      if (distance > 16 || (distance === 0 && pose.rotation.equals(object.quaternion))) return;
      pose.currentPosition.copy(object.position);
      pose.currentRotation.copy(object.rotation);
      object.position.lerpVectors(pose.position, pose.currentPosition, alpha);
      object.quaternion.slerp(pose.rotation, 1 - alpha);
      applied.push(pose);
    },

    restore() {
      for (const pose of applied) {
        pose.object.position.copy(pose.currentPosition);
        pose.object.rotation.copy(pose.currentRotation);
      }
      applied.length = 0;
    },
  };
}
