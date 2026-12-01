import { resetPlayerPose } from '../render/player-pose.js';
import { applyVehicleDoorPose } from '../render/vehicle-model.js';

/** Abandon a transfer and close the door without changing the driver's seat. */
export function cancelVehicleTransfer(player) {
  const transfer = player?.entering || player?.exiting;
  if (!transfer) return;
  const vehicle = transfer.vehicle;
  if (!transfer.bike) {
    vehicle.doorOpen = 0;
    vehicle.doorSide = 0;
    if (vehicle.mesh) applyVehicleDoorPose(vehicle.mesh, 0, 0);
  }
  if (player.entering) resetPlayerPose(player);
  player.entering = null;
  player.exiting = null;
  player.obj.visible = !player.inVehicle || player.inVehicle.type === 'moto';
  player.gun.visible = !player.inVehicle && player.weapon !== 'fists';
}

/** Release the driver's seat and controls. The caller decides where the player goes. */
export function releaseDriver(player, brake) {
  const vehicle = player.inVehicle;
  if (!vehicle) return;
  vehicle.driver = null;
  vehicle.throttle = 0;
  vehicle.steer = 0;
  vehicle.handbrake = false;
  if (brake !== undefined) vehicle.brake = brake;
  player.inVehicle = null;
  cancelVehicleTransfer(player);
}

/** Reset the driving and entry state for a respawn, restart, or checkpoint. */
export function resetDriver(player) {
  if (!player) return;
  releaseDriver(player, 0.35);
  cancelVehicleTransfer(player);
  player.obj.visible = true;
  player.ads = false;
}
