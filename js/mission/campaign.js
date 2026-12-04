import { CHAPTERS, FIRST_CHAPTER } from '../missions.js';

export function createCampaign(game, services, view) {
  let briefTimer;

  function cancelBriefTimer() {
    if (briefTimer === undefined) return;
    clearTimeout(briefTimer);
    briefTimer = undefined;
  }

  function reset() {
    cancelBriefTimer();
    game.pendingRetry = null;
    game.lastFailReason = '';
    game.markerLock = false;
    services.stopActivity();
    services.clearObjective();
    services.clearMissionMarker();
    game.mission = null;
    game.currentObjective = null;
    game.pendingChapter = null;
    game.pendingDebrief = null;
  }

  function start(index) {
    const chapter = CHAPTERS[index];
    if (!chapter) { finish(); return; }
    game.chapterIndex = index;
    if (index >= 2) game.radioUnlocked = true;
    reset();
    view.prepareChapter();
    services.setMissionMarker(chapter);
    game.mode = 'play';
    services.saveGame();
    view.chapterStarted(chapter, game.player.inVehicle, game.radioIndex);
  }

  function reachMarker(chapter) {
    game.pendingChapter = chapter;
    game.mode = 'interlude';
    view.showInterlude(chapter);
    cancelBriefTimer();
    briefTimer = setTimeout(() => {
      briefTimer = undefined;
      view.hideInterlude();
      if (game.mode !== 'interlude') return;
      game.mode = 'brief';
      view.showBrief(chapter);
    }, 1500);
  }

  function cancelBriefing() {
    cancelBriefTimer();
    view.hideBrief();
    view.hideInterlude();
    const chapter = game.pendingChapter;
    game.pendingChapter = null;
    game.mission = null;
    game.currentObjective = null;
    game.markerLock = true;
    game.mode = 'play';
    const current = CHAPTERS[game.chapterIndex];
    if (current) services.setMissionMarker(current);
    if (chapter) view.briefCancelled(chapter);
  }

  function accept() {
    if (game.mode !== 'brief') return;
    cancelBriefTimer();
    const chapter = game.pendingChapter || CHAPTERS[game.chapterIndex];
    if (!chapter) { game.mode = 'play'; return; }
    game.markerLock = false;
    view.hideBrief();
    services.stopActivity();
    game.mission = { chapter, index: chapter.index, step: 0, timer: 0, done: false, checkpoint: null };
    game.currentObjective = null;
    services.playDialogue(chapter.dialogueIn, () => {
      game.mode = 'play';
      beginObjective();
    });
  }

  function beginObjective() {
    const mission = game.mission;
    if (!mission) return;
    const objective = mission.chapter.objectives[mission.step];
    if (!objective) { complete(); return; }
    game.currentObjective = services.beginObjective(objective);
    game.currentObjective.label = objective.label;
    view.objectiveStarted(mission.chapter, objective);
    if (services.captureCheckpoint(mission.step)) services.saveGame();
  }

  function update(dt) {
    const mission = game.mission;
    if (!mission || mission.done || game.mode !== 'play' || !game.currentObjective) return;
    const status = services.updateObjective(game.currentObjective, dt);
    view.showObjective(services.objectiveText(game.currentObjective));
    if (status === 'fail') fail();
    if (status !== 'done') return;
    mission.step++;
    game.currentObjective = null;
    view.objectiveCompleted();
    beginObjective();
  }

  function choose(spec, done) {
    if (!view.canShowChoice || !Array.isArray(spec?.options) || !spec.options.length) {
      done();
      return;
    }
    game.mode = 'choice';
    view.showChoice(spec, (option) => {
      if (game.mode !== 'choice') return;
      game.choices ||= {};
      game.choices[spec.key] = option.id;
      const effect = option.effect || {};
      if (effect.expose) game.choices.expose = (game.choices.expose || 0) + effect.expose;
      if (effect.heat) services.raiseStars(1);
      view.choiceMade(effect);
      game.mode = 'play';
      done();
      view.requestGameLock();
    });
  }

  function complete() {
    const mission = game.mission;
    if (!mission || mission.done) return;
    mission.done = true;
    const chapter = mission.chapter;
    game.money += chapter.reward;
    game.stats.jobs++;
    services.clearObjective();
    game.currentObjective = null;
    services.clearCheckpoint();

    // Persist the reward and the remaining debrief together, before showing the result.
    game.chapterIndex = chapter.index === 0 ? FIRST_CHAPTER : chapter.index + 1;
    game.pendingDebrief = 'result';
    services.saveGame();
    showDebrief(chapter);
  }

  function chooseDebrief(chapter) {
    choose(chapter.choiceAfter, () => {
      game.pendingDebrief = null;
      game.mission = null;
      if (chapter.index === 0) game.tutorialDone = true;
      if (game.chapterIndex >= CHAPTERS.length) finish();
      else start(game.chapterIndex);
    });
  }

  function showDebrief(chapter) {
    game.mode = 'result';
    view.showSuccess(chapter, () => {
      services.playDialogue(chapter.dialogueOut, () => {
        if (chapter.choiceAfter) {
          game.pendingDebrief = 'choice';
          services.saveGame();
        }
        chooseDebrief(chapter);
      });
    });
  }

  function fail() {
    const mission = game.mission;
    if (!mission || mission.done) return;
    mission.done = true;
    services.clearObjective();
    game.currentObjective = null;
    game.pendingRetry = null;
    game.mode = 'result';
    const reason = game.lastFailReason || '目标没了。这单白干。';
    game.lastFailReason = '';
    view.showFailure(reason);
  }

  function finish() {
    game.chapterIndex = CHAPTERS.length;
    game.mission = null;
    game.currentObjective = null;
    services.clearMissionMarker();
    game.mode = 'ending';
    view.prepareEnding();
    services.saveGame();
    view.showEnding(game.choices || {}, game.stats || {}, game.money);
  }

  function resume() {
    const checkpoint = game.savedCheckpoint;
    game.savedCheckpoint = null;
    const chapter = CHAPTERS[game.chapterIndex];
    const savedDebrief = game.savedDebrief;
    game.savedDebrief = null;
    if (savedDebrief) {
      const completed = CHAPTERS[game.chapterIndex - 1];
      game.pendingDebrief = savedDebrief;
      if (savedDebrief === 'choice') chooseDebrief(completed);
      else showDebrief(completed);
      return;
    }
    if (chapter && checkpoint?.chapter === game.chapterIndex) {
      game.mission = { chapter, index: chapter.index, step: checkpoint.step, timer: 0, done: false, checkpoint };
      services.clearMissionMarker();
      if (services.restoreCheckpoint()) {
        game.mode = 'play';
        view.checkpointRestored(checkpoint.step);
        return;
      }
      game.mission = null;
      start(game.chapterIndex);
    } else if (game.chapterIndex >= CHAPTERS.length) {
      game.currentObjective = null;
      services.clearMissionMarker();
      game.mode = 'play';
      view.storyFinished();
    } else {
      start(game.chapterIndex);
    }
  }

  function retryCheckpoint() {
    game.pendingRetry = null;
    game.lastFailReason = '';
    if (services.restoreCheckpoint()) return;
    game.mission = null;
    start(game.chapterIndex);
  }

  function abandon() {
    services.clearCheckpoint();
    game.mission = null;
    game.lastFailReason = '';
    if (CHAPTERS[game.chapterIndex]) start(game.chapterIndex);
    else { services.clearObjective(); game.mode = 'play'; }
  }

  function freeRoam() {
    game.mode = 'play';
    game.mission = null;
    game.currentObjective = null;
    game.markers = [];
    game.gpsTarget = null;
    view.freeRoam(game.player.inVehicle, game.radioIndex);
  }

  return { start, reset, reachMarker, cancelBriefing, accept, update, fail, resume, retryCheckpoint, abandon, freeRoam };
}
