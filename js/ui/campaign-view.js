import { formatMoney } from '../core.js';
import { CHAPTERS, CHAPTER_LABELS } from '../missions.js';

export function chapterLabel(index) {
  return `第 ${CHAPTER_LABELS[index] ?? index} 单`;
}

export function createCampaignView({ ui, audio, input, releasePointerLock, requestGameLock, showToast, showResult }) {
  function syncRadio(vehicle, station) {
    if (vehicle) audio?.startRadio(station);
    else audio?.stopRadio();
  }

  return {
    prepareChapter() {
      for (const panel of [ui.brief, ui.result, ui.interlude, ui.ending, ui.choice]) panel.classList.add('hidden');
      ui.cutscene?.classList.remove('on');
      releasePointerLock();
    },
    chapterStarted(chapter, vehicle, station) {
      syncRadio(vehicle, station);
      showToast(`第 ${CHAPTER_LABELS[chapter.index] ?? chapter.index + 1} 单 · ${chapter.title}`, '开车进黄圈接活');
    },
    showInterlude(chapter) {
      releasePointerLock();
      audio?.setEngine(false);
      audio?.setSiren(false);
      audio?.stopRadio();
      input.keys.clear();
      ui.interlude.classList.remove('hidden');
      ui.chapterNum.textContent = chapterLabel(chapter.index);
      ui.chapterTitle.textContent = chapter.title;
      ui.chapterSub.textContent = chapter.subtitle;
      audio?.sfx('ui');
    },
    hideInterlude() { ui.interlude.classList.add('hidden'); },
    showBrief(chapter) {
      ui.brief.classList.remove('hidden');
      ui.briefChapter.textContent = chapterLabel(chapter.index);
      ui.briefTitle.textContent = chapter.title;
      ui.briefText.textContent = chapter.brief;
      ui.briefObj.innerHTML = chapter.objectives.map((objective) => `<li>${objective.label}</li>`).join('');
      if (ui.briefReward) ui.briefReward.textContent = formatMoney(chapter.reward);
    },
    hideBrief() { ui.brief.classList.add('hidden'); },
    briefCancelled(chapter) { showToast('暂不接活', `${chapter.title} · 离开黄圈后可重新接单`); },
    objectiveStarted(chapter, objective) {
      ui.objTitle.textContent = chapter.title;
      ui.objText.textContent = objective.label;
    },
    showObjective(text) { ui.objText.textContent = text; },
    objectiveCompleted() { audio?.sfx('ui'); },
    canShowChoice: !!ui.choice,
    showChoice(spec, onChoose) {
      releasePointerLock();
      const prompt = ui.choice.querySelector('.choice-prompt');
      const options = ui.choice.querySelector('.choice-options');
      if (prompt) prompt.textContent = spec.prompt || '';
      if (options) {
        options.innerHTML = '';
        for (const option of spec.options) {
          const button = options.ownerDocument.createElement('button');
          button.type = 'button';
          button.className = 'choice-opt';
          button.innerHTML = `<span class="co-label">${option.label}</span><span class="co-sub">${option.sub || ''}</span>`;
          button.onclick = () => {
            button.onclick = null;
            onChoose(option);
          };
          options.appendChild(button);
        }
      }
      ui.choice.classList.remove('hidden');
    },
    choiceMade(effect) {
      if (effect.toast) showToast(effect.toast[0], effect.toast[1], 3.2);
      audio?.sfx('ui');
      ui.choice.classList.add('hidden');
    },
    requestGameLock,
    showSuccess(chapter, onContinue) {
      audio?.sfx('mission_pass');
      showResult('活儿干完了', `<p><b>${chapter.title}</b></p>
        <p style="margin-top:12px">${chapter.brief.split('。')[0]}。</p>
        <p class="reward" style="margin-top:20px">+ ${formatMoney(chapter.reward)}</p>`, 'ok', () => {
        ui.result.classList.add('hidden');
        onContinue();
      });
    },
    showFailure(reason) {
      audio?.sfx('mission_fail');
      showResult('搞砸了', `<p>${reason}</p>
        <p style="margin-top:12px">钱没拿到。可以从检查点重来，或者整单重开。</p>`, 'fail');
    },
    prepareEnding() {
      releasePointerLock();
      audio?.setEngine(false);
      audio?.setSiren(false);
      audio?.stopRadio();
      ui.hud.classList.add('hidden');
      ui.hud.setAttribute('aria-hidden', 'true');
    },
    showEnding(choices, stats, money) {
      let routeName;
      let bodyHtml;
      if ((choices.expose || 0) >= 3 || (choices.ch5Seal === 'public' && choices.ch7Broadcast === 'open')) {
        routeName = '全城都听见了';
        bodyHtml = `
          <p>账本先上了街，塔上又播了一遍。你的名字和周哥的名字写在一起。</p>
          <p style="margin-top:12px">天亮以前，出租车上都在说这单。十八梯的门关上了。陈铎的人在烧车，烧的是认识你的人。</p>
          <p style="margin-top:12px">码头没有你的位子。名字已经收不回来。</p>`;
      } else if (choices.ch7Broadcast === 'mesh') {
        routeName = '盘口还在';
        bodyHtml = `
          <p>朝天门塔保不住。账本已经切进江北的地下盘口，收账的人手里都有一份。</p>
          <p style="margin-top:12px">陈铎可以把塔炸了。他炸不掉所有盘口。周哥还在找你，可他得先把那些收账的找完。</p>`;
      } else {
        routeName = '十八梯不认你';
        bodyHtml = `
          <p>你没在码头把账本扔上街，城没有提前封。最后还是在塔上全城播了。</p>
          <p style="margin-top:12px">周哥的名字在里面。没有提前戒严，十八梯一样不认你。</p>
          <p style="margin-top:12px">车可以留。人最好别回去。</p>`;
      }
      ui.ending.classList.remove('hidden');
      ui.endBody.innerHTML = `${bodyHtml}
        <div class="journey">
          <div class="jr"><span>结局路线</span><b>${routeName}</b></div>
          <div class="jr"><span>完成章节</span><b>${stats.jobs ?? CHAPTERS.length} / ${CHAPTERS.length}</b></div>
          <div class="jr"><span>征用载具</span><b>${stats.carsStolen ?? 0} 辆</b></div>
          <div class="jr"><span>街头冲突</span><b>${stats.pedsHit ?? 0} 次</b></div>
          <div class="jr"><span>账户余款</span><b>${formatMoney(money)}</b></div>
        </div>
        <p style="margin-top:16px;color:var(--cyan)">城还在。你可以继续开车、抢、躲，或者重开一档换一条路。</p>`;
    },
    checkpointRestored(step) { showToast('继续本单', `从检查点 ${step + 1} 接着干`); },
    storyFinished() { showToast('雾都', '故事已通关，接着开车'); },
    freeRoam(vehicle, station) {
      ui.ending.classList.add('hidden');
      ui.hud.classList.remove('hidden');
      ui.hud.setAttribute('aria-hidden', 'false');
      syncRadio(vehicle, station);
    },
  };
}
