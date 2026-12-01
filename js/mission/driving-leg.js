export function beginDrivingLeg(player, goal, radius) {
  const v = player?.inVehicle;
  const x = v?.x ?? player?.x ?? goal.x;
  const z = v?.z ?? player?.z ?? goal.z;
  return {
    vehicle: v, x, z, distance: 0,
    leftCircle: Math.hypot(x - goal.x, z - goal.z) > radius + 1,
  };
}

/** Only count distance integrated by a driven vehicle, including reverse. */
export function updateDrivingLeg(leg, player, goal, radius, dt) {
  const vehicle = player.inVehicle;
  if (!vehicle) { leg.vehicle = null; return; }
  const dx = vehicle.x - leg.x, dz = vehicle.z - leg.z;
  if (vehicle === leg.vehicle) {
    const displacement = Math.hypot(dx, dz);
    const speed = Math.hypot(vehicle.vx ?? 0, vehicle.vz ?? 0);
    if (speed > 0.15 && displacement <= speed * dt + 0.055) {
      leg.distance += displacement;
      if (Math.hypot(vehicle.x - goal.x, vehicle.z - goal.z) > radius + 1) leg.leftCircle = true;
    }
  }
  leg.vehicle = vehicle;
  leg.x = vehicle.x;
  leg.z = vehicle.z;
}
