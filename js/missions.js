/* ============================================================
   missions.js — 八单活儿
   每一单都发生在路上：送货、追车、尾行、护送、拆继、大停电、全城直播。
   ============================================================ */

/* 目标类型: goto|pickup|drop|destroy|destroyVeh|chase|tail|escort|survive|waves|interact|steal */

export const FIRST_CHAPTER = 1;

export const CHAPTER_LABELS = ['序', '一', '二', '三', '四', '五', '六', '七'];

export const CHAPTERS = [
  {
    id: 'ch0',
    index: 0,
    title: '开机',
    subtitle: 'FIRST START',
    district: 'yuzhong',
    start: { cx: 58, cy: 60 },
    brief: '先弄一辆车。街上任何一辆都行——F 上车。',
    reward: 150,
    dialogueIn: [
      { who: '老周', text: '车就停在楼下，别用走的。' },
      { who: '阿岚', text: '钥匙在锁孔里，走。' },
    ],
    dialogueOut: [{ who: '老周', text: '路上小心，雾里没人给你让路。' }],
    objectives: [
      { type: 'steal', label: '抢一辆车', cx: 58, cy: 60 },
      { type: 'goto', label: '开回十八梯', cx: 58, cy: 60, radius: 3.0 },
    ],
  },
  {
    id: 'ch1',
    index: 1,
    title: '重新开机',
    subtitle: 'DEAD AIR',
    district: 'little_havana',
    start: { cx: 58, cy: 60 },
    brief: '市政以「频率占用」为由，把阁楼那台发射机的功放模块收走了。东西在七号码头的调度中心仓库里。开过去，拿回来，别多话。',
    reward: 800,
    dialogueIn: [
      { who: '老周', text: '零件在七号码头。开街边的好车去，别用腿。' },
      { who: '阿岚', text: '他们查封了几个出入口？' },
      { who: '老周', text: '正门封了，侧门虚掩着。拿到就走，别逗留。' },
    ],
    dialogueOut: [
      { who: '老周', text: '功放还热着。说明他们刚才还在逆向解析咱们的频段。' },
      { who: '阿岚', text: '机器能响就行。' },
    ],
    objectives: [
      { type: 'goto', label: '开到七号码头调度中心', cx: 94, cy: 74, radius: 3.0,
        comms: [{ at: 0.1, who: '老周', text: '过江上桥往南岸区走，仓库就在码头堆场后面。' }] },
      { type: 'destroy', label: '清理仓库外围守卫', cx: 94, cy: 74, radius: 6, count: 2,
        twist: '功放是热的。卷帘门拉开了 —— 里面有人拔了枪。',
        comms: [{ at: 0.15, who: '老周', text: '听见枪声了，货场只有两个看门的，速战速决！' }] },
      { type: 'pickup', label: '取回功放模块', cx: 94, cy: 74, radius: 2.6, item: '功放模块' },
      { type: 'drop', label: '把功放送回十八梯', cx: 58, cy: 60, radius: 3.0, crimeOnComplete: { kind: 'gunshot', force: true },
        comms: [{ at: 0.2, who: '阿岚', text: '东西拿到，正在过桥回十八梯。' }] },
    ],
  },
  {
    id: 'ch2',
    index: 2,
    title: '母带',
    subtitle: 'THE MASTER',
    district: 'yubei',
    start: { cx: 26, cy: 60 },
    brief: '三年前那期《潮汛之前》的原始母带，被潮汐集团当成「违规素材」扣在渝光老影棚。你一到，保安就带着带子开车跑。追上去，把车撞停，抢回母带。',
    reward: 1400,
    dialogueIn: [
      { who: '小雀', text: '渝光老影棚后门我留着。保安一看见车灯就跑，带子在他车上。' },
      { who: '阿岚', text: '什么车？' },
      { who: '小雀', text: '跑车或轿车，雷达会盯死他。别让他进隧道群。' },
    ],
    dialogueOut: [
      { who: '铁梅', text: '磁带没受潮。江底测绘那晚的声音全在里面，这盘带子能救人。' },
    ],
    objectives: [
      { type: 'goto', label: '开到渝光老影棚外围', cx: 27, cy: 16, radius: 3.2,
        comms: [{ at: 0.25, who: '小雀', text: '北边江湾冷清，盯紧后门坡道。' }] },
      { type: 'chase', label: '逼停带母带的逃逸车', cx: 33, cy: 18, radius: 5,
        comms: [{ at: 0.1, who: '小雀', text: '人上了车往东拐了！直接撞停或者打爆它！' }] },
      // 第二幕：撞停之后才知道带子是假的，真的在另一辆接应车上
      { type: 'destroyVeh', label: '截停第二辆接应车', cx: 33, cy: 18, radius: 6, count: 1,
        twist: '箱子里是空白拷贝！真母带在巷口那辆接应车里 —— 它刚起步。' },
      { type: 'drop', label: '把母带送到雾都电台', cx: 26, cy: 60, radius: 3.0,
        comms: [{ at: 0.2, who: '铁梅', text: '直播窗还有一分半，甩掉条子直接进巷子！' }] },
    ],
  },
  {
    id: 'ch3',
    index: 3,
    title: '潮汐之下',
    subtitle: 'UNDER THE TIDE',
    district: 'chaotianmen',
    start: { cx: 88, cy: 34 },
    brief: '麦雅要防波堤闸门的工程图纸。拿图纸的人每天深夜从闸门开车去江北，车上带着全套副本。跟住他，保持安全距离，别贴太近——他车上有防尾随预警。',
    reward: 2200,
    dialogueIn: [
      { who: '麦雅', text: '那辆车每晚走同一条江桥线路。跟在 10 到 90 米之间，别让他认出车牌。' },
      { who: '阿岚', text: '跟丢了算谁的。' },
      { who: '麦雅', text: '算你的。图纸今晚必须进机修厂。' },
    ],
    dialogueOut: [
      { who: '麦雅', text: '泄洪孔就在老城区正下方。难怪这几年江雾总散不开。' },
    ],
    objectives: [
      { type: 'goto', label: '开到闸门桥头蹲守', cx: 70, cy: 47, radius: 3.2 },
      { type: 'tail', label: '保持距离尾行目标车辆', cx: 70, cy: 48, radius: 5, seconds: 24,
        comms: [{ at: 0.1, who: '麦雅', text: '他上路了。保持 15 到 80 米，贴进 10 米会触发警报！' }] },
      { type: 'pickup', label: '趁他进厂，取走工程图纸', cx: 73, cy: 49, radius: 4.0, item: '工程图纸' },
      // 第二幕：图纸到手才发现还有一份副本留在车上
      { type: 'destroyVeh', label: '摧毁他的备份复印车', cx: 73, cy: 49, radius: 6, count: 1,
        twist: '图纸只有东岸半套！另一半在车尾箱复印机里 —— 别让那台车开走！' },
      { type: 'drop', label: '送到江北机修厂', cx: 88, cy: 34, radius: 3.0,
        comms: [{ at: 0.15, who: '麦雅', text: '厂门给你留半扇，开进来！' }] },
    ],
  },
  {
    id: 'ch4',
    index: 4,
    title: '静默麦克风',
    subtitle: 'SILENT MIC',
    district: 'yuzhong',
    start: { cx: 58, cy: 60 },
    brief: '潮汐的监听车在山城主干道流动扫描，车顶顶着旋转高频天线，把整片城区的地下通话实时传回总部。挨个去砸烂拆掉，阿德才肯交出频段。',
    reward: 3000,
    dialogueIn: [
      { who: '阿德', text: '三辆车，三条街，车顶转着发光雷达的就是。' },
      { who: '阿岚', text: '真频率呢。' },
      { who: '阿德', text: '先让整条渝中半岛安静下来再说。' },
    ],
    dialogueOut: [
      { who: '阿德', text: '干得漂亮。89.3 一直开着，你们在楼顶接好线。' },
    ],
    objectives: [
      { type: 'destroyVeh', label: '拆掉十八梯监控车', cx: 58, cy: 60, radius: 5, count: 1, surveillance: true,
        comms: [{ at: 0.1, who: '阿德', text: '第一台在十八梯路口兜圈，撞翻或者拿枪轰炸它！' }] },
      { type: 'destroyVeh', label: '拆掉滨江路监控车', cx: 52, cy: 60, radius: 5, count: 1, surveillance: true },
      { type: 'destroyVeh', label: '拆掉朝天门监控车', cx: 66, cy: 69, radius: 5, count: 1, surveillance: true },
      // 第二幕：三辆拆完，第四辆移动中继紧急出动
      { type: 'chase', label: '追毁第四辆移动中继车', cx: 66, cy: 69, radius: 8,
        twist: '阿德切进频道：「见鬼，不止三台！第四台应急中继刚开出地库！」' },
    ],
  },
  {
    id: 'ch5',
    index: 5,
    title: '证人',
    subtitle: 'THE WITNESS',
    district: 'yuzhong',
    start: { cx: 57, cy: 62 },
    brief: '会计赫德森被扣在市警总部三楼，他兜里揣着当年的财务公章与九号井批文。清掉看守带他冲出来，再护送白色厢车杀去洪崖洞码头。',
    reward: 4200,
    dialogueIn: [
      { who: '赫德森', text: '我不出这个门，当年的名单永远见不了光。' },
      { who: '阿岚', text: '待在掩体后面，听我信号直接上白色厢车。' },
    ],
    dialogueOut: [
      { who: '赫德森', text: '公章和原始凭证全在这里了。怎么放出去，你拿主意。' },
    ],
    choiceAfter: {
      key: 'ch5Seal',
      prompt: '赫德森掏出盖着红印的原始审批账本，手在发抖：「我现在就能把扫描件直接群发给全城报社，或者先交给你在最后一晚一并引爆——但立刻发出，潮汐局会在半小时内全面封城。」',
      options: [
        {
          id: 'public',
          label: '立刻曝光审批名单',
          sub: '全城瞬间炸锅（真相曝光度 +1，警方后续巡逻压力大幅上升）',
          effect: { expose: 1, heat: 25, toast: ['公章照片已群发', '街面警力开始戒严'] },
        },
        {
          id: 'leverage',
          label: '暂压筹码，留作终局核弹',
          sub: '先把账本收进贴身包，等七号码头与电台就位后再彻底掀桌（更稳妥）',
          effect: { expose: 0, heat: 0, toast: ['账本已封存', '留作最终直播底牌'] },
        },
      ],
    },
    objectives: [
      { type: 'goto', label: '开到市警总部外墙', cx: 66, cy: 62, radius: 3.2 },
      { type: 'destroy', label: '清掉总部前院守卫', cx: 66, cy: 62, radius: 5, count: 3,
        comms: [{ at: 0.1, who: '赫德森', text: '院里三名保安挡住侧梯了，压制他们！' }] },
      // 修复：从警局 (66,62) 掩护白色厢车开向洪崖洞码头 (57,62)
      { type: 'escort', label: '护送白色厢车去洪崖洞码头', fromCx: 66, fromCy: 62, cx: 57, cy: 62, radius: 6,
        comms: [{ at: 0.15, who: '赫德森', text: '我在车里！帮我撞开拦路警车，别让厢车被打爆！' }] },
      { type: 'chase', label: '拦截码头外劫人的黑车', cx: 59, cy: 62, radius: 8,
        twist: '码头厢车是调虎离山！赫德森刚上岸就被一辆黑车强行接走 —— 追上去！' },
    ],
  },
  {
    id: 'ch6',
    index: 6,
    title: '大停电',
    subtitle: 'BLACKOUT',
    district: 'nanshan_top',
    start: { cx: 90, cy: 74 },
    brief: '高功率短波发射需要主电网解封，闸门卡在南山旧电视塔变电站里。清掉守卫拉总闸，让半座山城陷入 45 秒大停电——趁全黑甩开搜索，赶回阁楼装母带。',
    reward: 5200,
    dialogueIn: [
      { who: '赫德森', text: '变电所总闸我能强行拉下来。门口三个持枪保安交给你。' },
      { who: '阿岚', text: '三分钟内全城断电，车灯别关太久。' },
    ],
    dialogueOut: [
      { who: '赫德森', text: '闸合回来了。全城警网的同步记录断了十分钟——母带装好了吗？' },
      { who: '阿岚', text: '刚卡进磁头。' },
    ],
    objectives: [
      { type: 'goto', label: '冲上南山变电站', cx: 96, cy: 78, radius: 3.2,
        comms: [{ at: 0.15, who: '老周', text: '盘山路弯急，慢点入弯稳着上南山！' }] },
      { type: 'destroy', label: '解决变电站守卫', cx: 96, cy: 78, radius: 5, count: 3 },
      { type: 'interact', label: '拉下总闸', cx: 96, cy: 78, radius: 6, hold: 1.5, blackout: true },
      // 第二幕：全城真黑灯 45 秒！
      { type: 'survive', label: '全城停电！在黑夜中撑住 45 秒', cx: 96, cy: 78, radius: 8, seconds: 45, failWhenDead: true,
        twist: '总闸砸下，整座山城万家灯火同时熄灭。你的车灯与红蓝警灯成了山夜里仅有的光。',
        comms: [{ at: 0.25, who: '赫德森', text: '主电网全部掉线！坚持 45 秒等应急电源过载！' }] },
      { type: 'goto', label: '趁黑夜冲回十八梯装母带', cx: 58, cy: 60, radius: 3.0,
        comms: [{ at: 0.1, who: '铁梅', text: '电路通了！趁街头警察还没重新定位，快回阁楼！' }] },
    ],
  },
  {
    id: 'ch7',
    index: 7,
    title: '最后一夜',
    subtitle: 'THE LAST NIGHT',
    district: 'chaotianmen',
    start: { cx: 57, cy: 62 },
    brief: '朝天门航务塔，凌晨两点。把磁带推上高塔强发台，扛住 75 秒全城警力围堵，让九号井的录音切进山城每一台车载电台与高音喇叭——完了冲向码头吊脚楼撤离。',
    reward: 8000,
    dialogueIn: [
      { who: '陈铎', text: '阿岚小姐，塔顶没有后路，全城的特警车已经在往朝天门集结了。' },
      { who: '阿岚', text: '让他们都停下来听完这盘带子。' },
      { who: '麦雅', text: '我们在塔下车里守着，最后 75 秒，一定要活着下来！' },
    ],
    dialogueOut: [
      { who: '麦雅', text: '全城车载广播和江岸喇叭全响了！整座山城都在听！' },
    ],
    choiceAfter: {
      key: 'ch7Broadcast',
      prompt: '母带播放完毕的最后十秒，控制台弹出两条路由：可以直接用主塔功率向全城警民无删节公开全部姓名与坐标；也可以同时分流给江北地下媒体和境外分布式备份节点，确保断电也删不掉。',
      options: [
        {
          id: 'open',
          label: '全城强功率无删节广播',
          sub: '不留余地，趁夜把整份九号井报告与潮汐局名单砸进千家万户',
          effect: { expose: 2, toast: ['全频段广播已锁死', '无人能够掩盖今晚的声音'] },
        },
        {
          id: 'mesh',
          label: '分布式加密切片同步江北与海外库',
          sub: '即便航务塔被立刻查封，整座城的工友与记者手中都有完整镜像',
          effect: { expose: 1, toast: ['节点分发完成', '一百二十份镜像已入网'] },
        },
      ],
    },
    objectives: [
      { type: 'goto', label: '开到朝天门航务塔下方', cx: 68, cy: 64, radius: 3.2 },
      { type: 'interact', label: '推流广播', cx: 68, cy: 64, radius: 5, hold: 3,
        comms: [
          { at: 0.08, who: '麦雅', text: '推流开始了！所有频段已被强切到 88.6 和 89.3！' },
        ] },
      { type: 'survive', label: '守住航务塔广播 75 秒', cx: 68, cy: 64, radius: 5, seconds: 75, failWhenDead: true,
        starsOnStart: 3, starsMidway: 5,
        comms: [
          { at: 0.50, who: '陈铎', text: '过半了！街面条子开始往航务塔猛冲，找掩体周旋！' },
          { at: 0.85, who: '老周', text: '最后十秒！全城出租车司机都在按喇叭声援咱们！' },
        ] },
      // 第二幕：讲完了，去下游码头登船撤离
      { type: 'goto', label: '突围撤到洪崖洞码头吊脚楼', cx: 57, cy: 62, radius: 3.0,
        twist: '播音结束！麦雅吼道：「快撤！沿滨江路冲回码头吊脚楼，老周开船接咱们！」' },
    ],
  },
];
