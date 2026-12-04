const AMBIENT_PERIOD = 0.05;
const AMBIENT_BATCH = 2;
const PAINT_PERIOD = 0.1;
const ATMOSPHERE_PERIOD = 0.1;

export function createSimulation(game, systems) {
  let ambientElapsed = AMBIENT_PERIOD;
  let refillPeds = true;
  let paintElapsed = PAINT_PERIOD;
  let atmosphereElapsed = ATMOSPHERE_PERIOD;
  let lastDispatchWanted = 0;
  let arrestContact = null;

  function advanceEnvironment(dt, live) {
    game.time += dt;
    game.timeOfDay = (game.timeOfDay + dt / 1440) % 24;
    const wetness = systems.updateEnvironment(dt, game.timeOfDay, !!game.blackout);
    if (live) game.roadWetness = wetness;
    atmosphereElapsed += dt;
    if (atmosphereElapsed >= ATMOSPHERE_PERIOD) {
      systems.updateAtmosphere(atmosphereElapsed, game.timeOfDay);
      atmosphereElapsed = 0;
    }
  }

  function advanceWasted(dt) {
    const slowed = dt * 0.22;
    advanceEnvironment(slowed, false);
    systems.updateBullets(slowed);
    systems.updateEffects(slowed);
    systems.updatePeds(slowed);
    for (const vehicle of game.vehicles) {
      if (vehicle.destroyed && !(vehicle.fireFuse > 0)) continue;
      systems.updateVehicle(vehicle, slowed, null);
    }
    game.wasted.t += dt;
    if (game.wasted.t >= game.wasted.dur) systems.finishWasted(game.wasted);
  }

  function updateArrest(player, onStreet, dt) {
    let contact = null, line;
    if (onStreet && player.alive && game.wanted > 0) {
      const car = player.inVehicle;
      const speed = car ? Math.abs(car.speed) : Math.hypot(player.vx, player.vz);
      if (game.wanted === 1 && speed < 1.2) {
        for (const vehicle of game.vehicles) {
          if (!vehicle.isPolice || vehicle.destroyed || vehicle.driver !== 'pursuit' || vehicle.crewOut ||
              Math.abs(vehicle.speed) >= 3) continue;
          const reach = Math.max(6, (vehicle.spec.len + (car?.spec.len ?? 0)) * 0.5 + 2.5);
          if ((vehicle.x - player.x) ** 2 + (vehicle.z - player.z) ** 2 >= reach * reach ||
              !systems.policeCanSeePlayer(vehicle, player)) continue;
          contact = vehicle;
          line = car ? '他们拉开车门把你按在车盖上。' : '巡警下了车，把你铐了起来。';
          break;
        }
      }
      if (!contact && !car && player.health <= 25) {
        let close = 0;
        for (const ped of game.npcs) {
          if (!ped.isCop || ped.dead || (ped.x - player.x) ** 2 + (ped.z - player.z) ** 2 >= 64 ||
              !systems.policeCanSeePlayer(ped, player)) continue;
          if (++close < 2) continue;
          contact = player;
          line = '你流了太多血，几只枪口顶住了你的后颈。';
          break;
        }
      }
    }
    if (!contact || contact !== arrestContact) game.arrestTimer = 0;
    arrestContact = contact;
    if (!contact) return;
    game.arrestTimer += dt;
    if (game.arrestTimer >= 2) {
      game.arrestTimer = 0;
      systems.arrest(line);
    }
  }

  function advance(dt) {
    if (game.mode === 'wasted' && game.wasted) {
      advanceWasted(dt);
      return;
    }
    if (game.mode === 'cutscene') systems.tickDialogue(dt);
    if (game.mode !== 'play' && game.mode !== 'cutscene' && game.mode !== 'brief') return;

    advanceEnvironment(dt, true);
    if (game.mode !== 'play') return;

    const player = game.player;
    const onStreet = !game.transit?.active;
    const wasDriving = !!player.inVehicle;
    if (!wasDriving && onStreet) systems.updatePlayer(player, dt);
    if (game.mode !== 'play') return;

    if (player.inVehicle) {
      const vehicle = player.inVehicle;
      systems.driveVehicle(vehicle, dt);
      if (player.inVehicle === vehicle) {
        player.x = vehicle.x;
        player.y = vehicle.y;
        player.z = vehicle.z;
        player.angle = vehicle.angle;
        if (wasDriving) systems.updatePlayer(player, dt);
        if (player.inVehicle && !player.exiting) systems.updateDriveBy(player);
      }
    }
    if (game.mode !== 'play') return;

    systems.updateBullets(dt);
    systems.updateEffects(dt);
    systems.updatePeds(dt);
    systems.despawnFarPeds();
    if (onStreet) systems.updatePickups(dt);

    ambientElapsed += dt;
    for (const vehicle of game.vehicles) {
      if (vehicle === player.inVehicle || (vehicle.destroyed && vehicle.expired)) continue;
      systems.updateVehicle(vehicle, dt, null);
    }
    systems.resolveVehicleCollisions();
    systems.despawnFarVehicles();
    systems.updatePolice(dt);
    if (game.mode !== 'play') return;

    if (onStreet) {
      systems.updateStreetMarkers();
      systems.updateStreetCash(dt);
    }
    paintElapsed += dt;
    if (paintElapsed >= PAINT_PERIOD) {
      systems.updatePaint(paintElapsed);
      paintElapsed = 0;
    }
    systems.checkPedImpacts();
    systems.updateWanted(dt);
    if (game.wanted > lastDispatchWanted) systems.dispatchWanted(game.wanted);
    lastDispatchWanted = game.wanted;
    if (onStreet) {
      systems.updateJobs(dt);
      systems.updateMission(dt);
    }
    if (game.mode === 'play') updateArrest(player, onStreet, dt);
  }

  // Refill once per rendered frame, even when the fixed-step loop catches up.
  function refillPopulation() {
    if (game.mode !== 'play' || ambientElapsed < AMBIENT_PERIOD) return;
    if (refillPeds) {
      const target = game.wanted >= 5 ? 10 : game.wanted >= 4 ? 14 : game.wanted >= 2 ? 24 : 42;
      systems.maintainPedDensity(target, AMBIENT_BATCH);
    } else {
      let target = game.wanted >= 5 ? 8 : game.wanted >= 4 ? 12 : game.wanted >= 2 ? 20 : 28;
      if (game.timeOfDay >= 22 || game.timeOfDay < 6) target = Math.round(target * 0.6);
      systems.spawnTraffic(target, AMBIENT_BATCH);
    }
    refillPeds = !refillPeds;
    ambientElapsed = 0;
  }

  return {
    refillPopulation,
    syncDispatch(wanted) { lastDispatchWanted = wanted; },
    step(dt) {
      advance(dt);
      game.onSimStep?.(dt);
    },
  };
}
