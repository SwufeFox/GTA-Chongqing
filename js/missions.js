/* ============================================================
   missions.js — 八单活儿
   每一单都发生在路上：抢车、取钱、调包、尾行、拆车、劫人、停电、推账。
   ============================================================ */

/* 目标类型: goto|access|pickup|drop|destroy|destroyVeh|chase|tail|escort|survive|waves|interact|steal */

import { STORY_ANCHORS } from './mapdata.js';

const ANCHORS = new Map(STORY_ANCHORS.map((anchor) => [anchor.id, anchor]));
/** 任务点：以真实地标为锚，偏移量以 30 m 格计。 */
function at(id, dx = 0, dy = 0) {
  const anchor = ANCHORS.get(id);
  if (!anchor) throw new Error(`Unknown story anchor ${id}`);
  return { cx: anchor.cx + dx, cy: anchor.cy + dy };
}

export const FIRST_CHAPTER = 1;

export const CHAPTER_LABELS = ['序', '一', '二', '三', '四', '五', '六', '七'];

export const CHAPTERS = [
  {
    id: 'ch0',
    index: 0,
    title: '楼下那辆',
    subtitle: 'NOT YOURS',
    district: 'yuzhong',
    start: { ...at('spawn') },
    brief: '周哥来电。楼下停着别人的车，钥匙还插着。开回来，停到十八梯。别问是谁的。',
    reward: 150,
    dialogueIn: [
      { who: '周哥', text: '弟，楼下那辆。钥匙还插着，别用走的。' },
      { who: '阿岚', text: '谁的。' },
      { who: '周哥', text: '现在问这个？开回来。' },
    ],
    dialogueOut: [{ who: '周哥', text: '停好。今晚别再停在别人眼皮底下。' }],
    objectives: [
      { type: 'steal', label: '抢一辆车', ...at('spawn') },
      { type: 'goto', label: '开回十八梯交车', ...at('spawn'), radius: 3.0, requiresVehicle: true, driveMetres: 5 },
    ],
  },
  {
    id: 'ch1',
    index: 1,
    title: '热的钱',
    subtitle: 'HOT MONEY',
    district: 'nanshan',
    start: { ...at('spawn') },
    brief: '过江去南岸货场。正门能开车进去，侧梯只通行人。取到周哥要的黑钱，甩开警察，回十八梯花街交货。',
    reward: 800,
    dialogueIn: [
      { who: '周哥', text: '南岸货场，卸货台底下有个包。' },
      { who: '阿岚', text: '走正门？' },
      { who: '周哥', text: '赶时间就走正门。想避开看门的，从侧梯下去。拿完回花街，我只收没带尾巴的货。' },
    ],
    dialogueOut: [
      { who: '周哥', text: '包放柜台底下。花街这边人多，别把钱掏出来。' },
      { who: '阿岚', text: '我没说。' },
    ],
    site: 'hotMoney',
    checkpointLayout: 1,
    objectives: [
      { type: 'goto', label: '过江到南岸货场', ...at('studio'), point: 'arrival', reach: 72,
        navigation: { crossing: 0 },
        comms: [{ at: 0.1, who: '周哥', text: '从重庆长江大桥过江。货场在坡下，认卸货棚和门灯。' }] },
      { type: 'access', label: '从正门或侧梯进货场', ...at('studio'), point: 'arrival', security: true,
        entries: [
          { id: 'front', label: '正门', point: 'front', reach: 3.8, color: '#ffbd67' },
          { id: 'side', label: '侧梯', point: 'side', reach: 2.6, onFoot: true, color: '#66d2c0' },
        ] },
      { type: 'interact', label: '在卸货台取包', ...at('studio'), point: 'cargo', reach: 2.8,
        onFoot: true, hold: 0.85, security: true, item: '货场黑钱' },
      { type: 'drop', label: '到十八梯花街交包', ...at('spawn'), point: 'drop', reach: 2.9,
        onFoot: true, hold: 0.7, requiresClearWanted: true,
        navigation: { crossing: 1, parking: 'dropRoad', walk: 'dropWalk', parkLabel: '在凤凰台路停车，步行去花街' },
        comms: [{ at: 0.08, who: '周哥', text: '车随你换。甩掉尾巴，回渝中后在凤凰台路下车，沿巷子走到花街。' }] },
    ],
  },
  {
    id: 'ch2',
    index: 2,
    title: '空箱子',
    subtitle: 'THE SWITCH',
    district: 'shapingba',
    start: { ...at('radio') },
    brief: '雀儿说嘉陵江上游北岸的废棚有一箱真钱。第一箱是假钞，真货在接应车上。送到沙坪坝的雾都电台，把柄捏在咱们手里。',
    reward: 1400,
    dialogueIn: [
      { who: '雀儿', text: '嘉陵江上游，北岸废棚后门。一箱现金，我看着他们装的。' },
      { who: '阿岚', text: '你看着的，上次是空的。' },
      { who: '雀儿', text: '这次我数过。别让那车往北边钻。' },
      { who: '周哥', text: '送到沙坪坝的雾都电台。不是给她播，是捏在咱们手里。' },
    ],
    dialogueOut: [
      { who: '铁梅', text: '收到。雾都电台这箱不播。周哥的把柄，我先替你捏着。' },
    ],
    objectives: [
      { type: 'goto', label: '开到嘉陵江上游废棚', ...at('radio', -10, -8), radius: 3.2,
        comms: [{ at: 0.25, who: '雀儿', text: '沿嘉陵江往上游走，到北岸。盯后门坡道，见灯就跑。' }] },
      { type: 'chase', label: '逼停运钱车', ...at('radio', -6, -8), radius: 5,
        comms: [{ at: 0.1, who: '雀儿', text: '人上车了，往北边跑！撞停，箱子在车上。' }] },
      // 撞停之后才知道第一箱是空的，真货在另一辆接应车上
      { type: 'destroyVeh', label: '截停接应车', ...at('radio', -6, -8), radius: 6, count: 1,
        twist: '第一箱是假钞，只剩废纸。真货在巷口那辆接应车上，刚起步，正往江边去。' },
      { type: 'drop', label: '把真货交给铁梅', ...at('radio'), radius: 3.0, onFoot: true, hold: 0.65,
        comms: [{ at: 0.2, who: '铁梅', text: '别去别的台。过嘉陵江回沙坪坝，进巷子，送到我这儿。' }] },
    ],
  },
  {
    id: 'ch3',
    index: 3,
    title: '跟着他',
    subtitle: 'TAIL',
    district: 'guanyinqiao',
    start: { ...at('depot') },
    brief: '麦雅在观音桥的江北索道站等你的话。听完从索道站下到嘉陵江桥头跟车，别跟丢。图纸今晚要送进江北机修厂。',
    reward: 2200,
    dialogueIn: [
      { who: '麦雅', text: '索道站下见。听完再动，别先摸方向盘。' },
      { who: '阿岚', text: '听完去哪。' },
      { who: '麦雅', text: '嘉陵江桥头。他每晚走同一条桥，远远跟着，别让他看见你的牌。' },
    ],
    dialogueOut: [
      { who: '麦雅', text: '他留了一半在车上。你没让他留成。图纸进机修厂，这单算完。' },
    ],
    objectives: [
      { type: 'goto', label: '到江北索道站听麦雅的话', ...at('ropeway'), radius: 3.2,
        comms: [{ at: 0.15, who: '麦雅', text: '从观音桥商圈过来，索道站就在坡上。别上楼，在站口等我。' }] },
      { type: 'goto', label: '到嘉陵江桥头蹲着', ...at('ropeway', 2, 12), radius: 3.2,
        comms: [{ at: 0.2, who: '麦雅', text: '下到江边，过嘉陵江桥。桥头靠北那侧蹲着，别开灯。' }] },
      { type: 'tail', label: '远远跟着那辆车', ...at('ropeway', 2, 12), radius: 5, seconds: 24,
        comms: [{ at: 0.1, who: '麦雅', text: '他上路了。别贴太近，他车上会报警。' }] },
      { type: 'pickup', label: '拿走回扣图纸', ...at('ropeway', 4, 12), radius: 4.0, item: '回扣图纸' },
      // 图纸到手才发现还有一份副本留在车上
      { type: 'destroyVeh', label: '打掉备份车', ...at('ropeway', 4, 12), radius: 6, count: 1,
        twist: '图纸只有一半。另一半在车尾箱，别让备份车开走。' },
      { type: 'drop', label: '在机修厂门外交图纸', ...at('depot'), radius: 3.0, onFoot: true, hold: 0.65,
        comms: [{ at: 0.15, who: '麦雅', text: '从桥头回观音桥。车停厂门外，下来把图纸交我。' }] },
    ],
  },
  {
    id: 'ch4',
    index: 4,
    title: '三台半',
    subtitle: 'FOURTH CAR',
    district: 'yuzhong',
    start: { ...at('spawn') },
    brief: '脏警阿德说对手有三辆监听车。十八梯、李子坝下游滨江、朝天门，拆掉。他没说第四辆是他自己的保险。',
    reward: 3000,
    dialogueIn: [
      { who: '阿德', text: '三辆。车顶转盘子的就是。拆了，保护费我另算。' },
      { who: '阿岚', text: '警徽呢。' },
      { who: '阿德', text: '警徽不值钱。先让渝中安静。' },
    ],
    dialogueOut: [
      { who: '阿德', text: '第四辆是我的底。你拆了也好，省得拿去要挟我。' },
    ],
    objectives: [
      { type: 'destroyVeh', label: '拆掉十八梯监听车', ...at('spawn'), radius: 5, count: 1, surveillance: true,
        comms: [{ at: 0.1, who: '阿德', text: '第一台在十八梯路口兜圈。撞翻，或者开枪。' }] },
      { type: 'destroyVeh', label: '拆掉李子坝下游滨江监听车', ...at('safehouse', -2, 0), radius: 5, count: 1, surveillance: true,
        comms: [{ at: 0.1, who: '阿德', text: '第二台在李子坝下游滨江，靠水那侧慢慢兜。' }] },
      { type: 'destroyVeh', label: '拆掉朝天门监听车', ...at('coastguard'), radius: 5, count: 1, surveillance: true },
      // 三辆拆完，第四辆才露面：阿德自己的保险
      { type: 'chase', label: '追毁第四辆车', ...at('coastguard'), radius: 8,
        twist: '阿德没说的第四辆开出地库。那是他自己的保险，不是对手的。' },
    ],
  },
  {
    id: 'ch5',
    index: 5,
    title: '自己人',
    subtitle: 'THE SNATCH',
    district: 'yuzhong',
    start: { ...at('safehouse') },
    brief: '会计何德生能咬死周哥。冲进市警总部，把他带去洪崖洞。码头上自己人会开车来抢人。',
    reward: 4200,
    dialogueIn: [
      { who: '何德生', text: '我不出这个门，周哥的账就烂在我肚子里。' },
      { who: '阿岚', text: '躲好。听我的，上那辆白厢车。' },
      { who: '周哥', text: '人要活的，账也要。别让别人先碰到他。' },
    ],
    dialogueOut: [
      { who: '何德生', text: '账在这儿。手还在抖。怎么处理，你说。' },
    ],
    choiceAfter: {
      key: 'ch5Seal',
      prompt: '何德生把账本塞过来，手还在抖。现在扔上街，全城都热；捏在手里，留到最后当筹码。',
      options: [
        {
          id: 'public',
          label: '现在就把账本扔上街',
          sub: '全城变热。曝光上去，后面的巡逻更狠。',
          effect: { expose: 1, heat: 25, toast: ['账本已经上街', '条子开始全城封路'] },
        },
        {
          id: 'leverage',
          label: '捏在手里，当终局筹码',
          sub: '先收着。等最后一单再决定烧谁。',
          effect: { expose: 0, heat: 0, toast: ['账本收进贴身包', '留到最后再掀桌'] },
        },
      ],
    },
    objectives: [
      { type: 'goto', label: '开到市警总部', ...at('police'), radius: 3.2 },
      { type: 'destroy', label: '清掉三个守卫', ...at('police'), radius: 5, count: 3,
        comms: [{ at: 0.1, who: '何德生', text: '院里三个看守挡住侧梯。压住他们。' }] },
      // 从警局 (66,62) 掩护白色厢车开向洪崖洞 (57,62)
      { type: 'escort', label: '护送白厢车到洪崖洞', fromCx: at('police').cx, fromCy: at('police').cy, ...at('safehouse'), radius: 6,
        comms: [{ at: 0.15, who: '何德生', text: '我在车里。撞开拦路警车，别让厢车被打爆。' }] },
      { type: 'chase', label: '拦住来抢人的黑车', ...at('safehouse', 2, 0), radius: 8,
        twist: '码头上自己人开车来抢何德生。不是条子。周哥不想让账本留在你手上。' },
    ],
  },
  {
    id: 'ch6',
    index: 6,
    title: '黑灯',
    subtitle: 'BLACKOUT',
    district: 'nanshan',
    start: { ...at('gates') },
    brief: '先过南山闸口，再上老君洞塔拉闸。停电是为了让账本的车甩掉全市警网。拉完撑过四十五秒，再滚回十八梯。',
    reward: 5200,
    dialogueIn: [
      { who: '周哥', text: '先过南山闸口，闸口在山脚，上塔必经。' },
      { who: '阿岚', text: '黑是为了谁的车。' },
      { who: '周哥', text: '为账本。老君洞塔下就是南山变电站。灯一灭，护送的车就钻出警网。' },
    ],
    dialogueOut: [
      { who: '周哥', text: '灯回来了。账本的车已经过江。你还活着。' },
    ],
    objectives: [
      { type: 'goto', label: '过南山闸口', ...at('gates'), radius: 3.2,
        comms: [{ at: 0.15, who: '周哥', text: '从十八梯过长江上南山，先过闸口。盘山路弯急，别翻下去。' }] },
      { type: 'goto', label: '冲上老君洞塔', ...at('transmitter'), radius: 3.2,
        comms: [{ at: 0.15, who: '周哥', text: '闸口过了，往山顶走。变电站就在塔下。' }] },
      { type: 'destroy', label: '解决三个守卫', ...at('transmitter'), radius: 5, count: 3 },
      { type: 'interact', label: '拉下总闸', ...at('transmitter'), reach: 3.5, onFoot: true, hold: 1.5 },
      // 全城真黑灯 45 秒（blackout 必须挂在这一段上）
      { type: 'survive', label: '停电里撑过四十五秒', ...at('transmitter'), radius: 8, seconds: 45, failWhenDead: true, blackout: true,
        twist: '总闸砸下，全城灯灭。护送账本的车趁黑甩掉警网。你的车灯还亮着。',
        comms: [{ at: 0.25, who: '周哥', text: '主网掉了。撑四十五秒，别死在山上。' }] },
      { type: 'goto', label: '趁黑开回十八梯', ...at('spawn'), radius: 3.0,
        comms: [{ at: 0.1, who: '铁梅', text: '灯要回来了。条子还没对上你的车，过长江快回十八梯。' }] },
    ],
  },
  {
    id: 'ch7',
    index: 7,
    title: '最后一单',
    subtitle: 'THE LAST JOB',
    district: 'yuzhong',
    start: { ...at('safehouse') },
    brief: '先路过解放碑的潮汐集团总部。陈铎在楼里传话，不要停。再去朝天门航务塔把账本推上去，守七十五秒。撤到洪崖洞码头吊脚楼，这单做完名字就收不回来了。',
    reward: 8000,
    dialogueIn: [
      { who: '陈铎', text: '阿岚。把账本按掉，你可以活着下楼。' },
      { who: '阿岚', text: '晚了。' },
      { who: '麦雅', text: '我们在航务塔下。七十五秒，活着下来。' },
    ],
    dialogueOut: [
      { who: '麦雅', text: '推上去了。塔保不住。你选一条路。' },
    ],
    choiceAfter: {
      key: 'ch7Broadcast',
      prompt: '账本还在线上。全城广播，连周哥一起烧掉；或者切给江北的地下盘口，塔炸了也删不掉。',
      options: [
        {
          id: 'open',
          label: '全城广播，连周哥一起烧',
          sub: '不留人。账本进每一台车载电台，十八梯也完。',
          effect: { expose: 2, toast: ['全城都听见了', '周哥的名字也在里面'] },
        },
        {
          id: 'mesh',
          label: '切给江北地下盘口',
          sub: '塔可以被炸。账本已经在盘口上，删不掉。',
          effect: { expose: 1, toast: ['账本切进盘口', '塔炸了也剩一份'] },
        },
      ],
    },
    objectives: [
      { type: 'goto', label: '路过解放碑总部', ...at('hq'), radius: 3.2,
        comms: [{ at: 0.15, who: '陈铎', text: '从十八梯往解放碑走。楼里看得见你，别停。' }] },
      { type: 'goto', label: '开到朝天门航务塔下', ...at('coastguard'), radius: 3.2,
        comms: [{ at: 0.15, who: '麦雅', text: '过了解放碑往朝天门，塔在江边。' }] },
      { type: 'interact', label: '把账本推上去', ...at('coastguard'), reach: 3.5, onFoot: true, hold: 3,
        comms: [
          { at: 0.08, who: '麦雅', text: '推上去了。陈铎要按掉的东西，现在在线上。' },
        ] },
      { type: 'survive', label: '守住塔七十五秒', ...at('coastguard'), radius: 5, seconds: 75, failWhenDead: true,
        starsOnStart: 3, starsMidway: 5,
        comms: [
          { at: 0.50, who: '陈铎', text: '过半了。你可以现在停。停了，我当没看见。' },
          { at: 0.85, who: '周哥', text: '最后十秒。把我的名字播出去，十八梯不认你。' },
        ] },
      { type: 'goto', label: '撤到洪崖洞码头吊脚楼', ...at('safehouse'), radius: 3.0,
        twist: '播完了。麦雅喊：沿滨江撤到洪崖洞码头吊脚楼，别回头。' },
    ],
  },
];
