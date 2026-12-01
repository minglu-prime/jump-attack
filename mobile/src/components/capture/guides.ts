import type { Category } from '@/domain/metrics';
import { localized } from '@/i18n';

/** Filming instructions for one kind of test, shared by in-app recording and the Expo Go slow-motion import. */
export type CaptureGuide = {
  /** Under the two choices at the top of the start screen: why film in the app, why import instead. */
  film: string;
  import: string;
  /** Heading over the steps. */
  stepsTitle: string;
  /** Steps for filming with the system camera's slow-motion mode, then importing. */
  steps: { title: string; text: string }[];
  /** Reminders over the live viewfinder. */
  checks: string[];
  /** Draw the foot box and ground line used to frame a jump. */
  feetOverlay: boolean;
  recordingHint: string;
  doneHint: string;
  tips: string;
  maxSeconds: number;
};

const SLOW_MO_SETUP = { title: '打开 240 fps 慢动作', text: 'iPhone 设置 → 相机 → 录制慢动作，选「1080p，240 fps」。只需设一次。' };
/** The choices for a test filmed in slow motion: the app's camera is quicker, the system camera's 240 fps more exact. */
const SLOW_MO_CHOICE = { film: '最多 60 帧，省事', import: '用 iPhone 慢动作拍的，240 帧更准', stepsTitle: '怎么拍（App 里拍时手机摆法一样）' };

const JUMP: CaptureGuide = {
  ...SLOW_MO_CHOICE,
  steps: [
    SLOW_MO_SETUP,
    { title: '把手机放稳', text: '放在地面或三脚架上，别手持。距离约 1.5 米，镜头对准脚踝高度，脚和地面都要在画面里。' },
    { title: '用「慢动作」拍', text: '打开相机切到「慢动作」。起跳前 2 秒开拍，落地站稳 2 秒后再停，让整个跳跃都在慢放段里。' },
    { title: '导入自动分析', text: '回到这里点上面的「从相册导入视频」，拖两头截取要分析的那段，App 自动找出每一跳的起跳和落地，不准可以逐帧调。' },
  ],
  checks: ['手机放稳（地面或三脚架），别手持', '距离约 1.5 米，镜头对准脚踝'],
  feetOverlay: true,
  recordingHint: '完成一次起跳并落地后，点击停止',
  doneHint: '下一步逐帧找到起跳和落地。',
  tips: '1. 手机横放或竖放在地面/三脚架上，镜头对准脚踝高度。\n2. 运动员站在框内，完成一次起跳并落地。\n3. 落地站稳后再停止录制。\n4. 优先用 240 fps，误差约 ±4 ms。',
  maxSeconds: 15,
};

const DROP_JUMP: CaptureGuide = {
  ...SLOW_MO_CHOICE,
  steps: [
    SLOW_MO_SETUP,
    { title: '侧面拍箱子和落点', text: '手机放在地面或三脚架上，距离约 2 米，镜头对准脚踝高度。箱子边缘和落地点都要在画面里。' },
    { title: '用「慢动作」拍', text: '站上箱子后开拍。一只脚迈出箱子自然落下（别往下跳也别往上跳），一着地就尽快弹起，落地站稳后再停。' },
    { title: '导入自动分析', text: 'App 自动找三帧：跳下后脚刚着地、反弹脚尖刚离地、再次落地，不准可以逐帧调。' },
  ],
  checks: ['手机放稳，侧对箱子', '箱子边缘和落地点都在画面里'],
  feetOverlay: true,
  recordingHint: '反弹并落地站稳后，点击停止',
  doneHint: '下一步逐帧找到触地、起跳和落地。',
  tips: '1. 手机放在侧面，箱子和落地点都在画面里。\n2. 从箱子上迈出落下，着地后尽快弹起，双手叉腰。\n3. 落地站稳后再停止录制。\n4. 优先用 240 fps，触地时间误差约 ±4 ms。',
  maxSeconds: 15,
};

const DROP_LANDING: CaptureGuide = {
  ...SLOW_MO_CHOICE,
  steps: [
    SLOW_MO_SETUP,
    { title: '侧面拍箱子和落点', text: '手机放在地面或三脚架上，距离约 2 米，镜头对准脚踝高度。箱子边缘和落地点都要在画面里，脚前别放东西挡住。' },
    { title: '用「慢动作」拍', text: '站上箱子后开拍。一只脚迈出箱子自然落下，双脚着地屈膝缓冲，接着连贯地全力向上跳，可以摆臂。落地站稳后再停。' },
    { title: '导入自动分析', text: 'App 自动找三帧：落下后脚刚着地、起跳脚尖刚离地、再次落地，不准可以逐帧调。每次用同一个高度的箱子，成绩才能比。' },
  ],
  checks: ['手机放稳，侧对箱子', '箱子边缘和落地点都在画面里'],
  feetOverlay: true,
  recordingHint: '起跳并落地站稳后，点击停止',
  doneHint: '下一步逐帧找到触地、起跳和落地。',
  tips: '1. 手机放在侧面，箱子和落地点都在画面里。\n2. 从箱子上迈出落下，屈膝缓冲后连贯地全力起跳，可以摆臂。\n3. 落地站稳后再停止录制。\n4. 优先用 240 fps，跳高误差约 ±1 cm。',
  maxSeconds: 15,
};

const REPEATED_JUMP: CaptureGuide = {
  ...SLOW_MO_CHOICE,
  steps: [
    SLOW_MO_SETUP,
    { title: '把手机放稳', text: '放在地面或三脚架上，距离约 1.5 米，镜头对准脚踝高度。原地连跳，脚别跳出画面。' },
    { title: '用「慢动作」拍', text: '开拍后原地连续跳 10 次：每次尽量跳高、触地尽量短，双手叉腰，脚尖着地马上弹起。跳完站稳再停。' },
    { title: '导入自动分析', text: '选好视频后点一下运动员，App 会认出每一跳，算触地时间、RSI 和稳定性。' },
  ],
  checks: ['手机放稳，镜头对准脚踝', '原地连跳，脚别出画'],
  feetOverlay: true,
  recordingHint: '连跳 10 次站稳后，点击停止',
  doneHint: '下一步自动认出每一跳。',
  tips: '1. 手机放在地面或三脚架上，镜头对准脚踝高度。\n2. 原地连跳 10 次，每次都要又高又快。\n3. 优先用 240 fps，触地时间误差约 ±4 ms。',
  maxSeconds: 15,
};

const APPROACH_TOUCH: CaptureGuide = {
  ...SLOW_MO_CHOICE,
  steps: [
    SLOW_MO_SETUP,
    { title: '侧面拍起跳点', text: '手机放在地面或三脚架上，距离约 3 米，镜头对准脚踝高度。最后一步和落地点都要在画面里。' },
    { title: '用「慢动作」拍', text: '助跑前开拍，3–5 步助跑后全力起跳摸高，落地站稳再停。落地时腿尽量伸直、像起跳时一样，不然腾空时间会算长。一次测试跳 6 次，每次休息 1 分钟，成绩取最好 3 次的平均。' },
    { title: '导入自动分析', text: 'App 自动找起跳脚刚离地的一帧，和第一只脚刚着地的一帧，不准可以逐帧调。摸高 = 站立摸高 + 跳高。' },
  ],
  checks: ['手机放稳，侧对起跳点', '最后一步和落地点都在画面里'],
  feetOverlay: false,
  recordingHint: '落地站稳后，点击停止',
  doneHint: '下一步逐帧找到起跳和落地。',
  tips: '1. 手机放在侧面，起跳点和落地点都在画面里。\n2. 3–5 步助跑，全力起跳摸高，落地时腿伸直。一次跳 6 次，每次休息 1 分钟，取最好 3 次的平均。\n3. 有墙或篮板上的刻度时，直接手填摸到的高度更准。',
  maxSeconds: 20,
};

const SPRINT: CaptureGuide = {
  ...SLOW_MO_CHOICE,
  steps: [
    SLOW_MO_SETUP,
    { title: '侧对跑道放好手机', text: '三脚架放在跑道侧面，起点线和终点线都要在画面里（10 m 大约要站 8–10 米远）。手机横放，别手持。' },
    { title: '用「慢动作」拍', text: '起跑前 2 秒开拍，冲过终点后再停。' },
    { title: '导入并逐帧标记', text: '找到身体第一次动的起跑帧，和躯干越过终点线的冲线帧。' },
  ],
  checks: ['手机放稳，侧对跑道', '起点线和终点线都在画面里'],
  feetOverlay: false,
  recordingHint: '冲过终点后，点击停止',
  doneHint: '下一步逐帧找到起跑和冲线。',
  tips: '1. 三脚架放在跑道侧面，起点和终点都在画面里。\n2. 起跑前开拍，冲过终点后停止。\n3. 30 m 以上一台手机拍不全时，用光电门或秒表计时，再手动输入成绩。',
  maxSeconds: 30,
};

/** How to film a set for automatic bar tracking: normal 60 fps video, side-on, with a 45 cm plate as the scale. */
export const LIFT_SETUP = [
  { title: '相机设成 60 fps', text: '设置 → 相机 → 录制视频，选「1080p，60 fps」。用普通视频拍，不用慢动作。' },
  { title: '最外侧挂 45 cm 的标准片', text: '对着镜头的最外面一片要是直径 45 cm 的标准片（20/25 kg 片，或同样大小的 10/15 kg 保护片）。App 用它当尺子，小片会算错。' },
  { title: '侧面放稳，正对杠铃端头', text: '三脚架或凳子上放稳，别手持。离杠铃片 1.5–2 米，镜头正对杠铃的一端，左右偏不超过 25°；镜头高度在膝盖到胸口之间。' },
  { title: '竖着拍，上下留空', text: '整组里杠铃片要一直完整地在画面里，上下各留出一片杠铃片的空。光线要足，别对着窗户或灯。' },
  { title: '先开拍再起杠', text: '开始录再起杠，做完放回架子再停。一个视频拍一组。' },
];

const LIFT: CaptureGuide = {
  film: '60 帧，拍完自动识别杠铃片',
  import: '用相机 60 fps 拍的一整组',
  stepsTitle: '怎么拍',
  steps: LIFT_SETUP,
  checks: ['手机放稳，侧对杠铃端头', '杠铃片整个行程都在画面里（小片可在测速页改直径）'],
  feetOverlay: false,
  recordingHint: '做完这一组后，点击停止',
  doneHint: '下一步自动识别杠铃片并分析。',
  tips: '1. 三脚架放在侧面 1.5–2 米，正对杠铃一端。\n2. 默认按 45 cm 标准片换算，用小片时在测速页切换直径。\n3. 杠铃片的整个行程都要在画面里。',
  maxSeconds: 60,
};

const SLAM: CaptureGuide = {
  ...SLOW_MO_CHOICE,
  steps: [
    SLOW_MO_SETUP,
    { title: '侧面放稳，拍全身', text: '三脚架或地面放稳，别手持。站到 3 米左右，竖着拍，举过头的球和落地点都要在画面里，头顶上方留出一个球的空。' },
    { title: '穿和球颜色不一样的衣服', text: '黑球配浅色上衣，逐帧时才看得清球在哪。' },
    { title: '用「慢动作」拍，一段拍一组', text: '开拍后再举球，砸完一组再停。一组里每一次都能分别标。' },
    { title: '导入逐帧标记', text: '每一次标两帧：球心和头顶一样高的一帧，球刚碰到地面的一帧。' },
  ],
  checks: ['手机放稳，侧对运动员', '举过头的球和落地点都在画面里'],
  feetOverlay: false,
  recordingHint: '砸完这一组后，点击停止',
  doneHint: '下一步逐帧找到球过头顶和落地。',
  tips: '1. 手机放在侧面 3 米左右，竖着拍全身。\n2. 举过头的球和落地点都要在画面里。\n3. 优先用 240 fps：从头顶到落地只有约 0.15 秒，30 fps 只有 4–5 帧。',
  maxSeconds: 60,
};

// Shown in the current language (i18n).
localized([JUMP, DROP_JUMP, DROP_LANDING, REPEATED_JUMP, APPROACH_TOUCH, SPRINT, LIFT_SETUP, LIFT, SLAM], 'film', 'import', 'stepsTitle', 'title', 'text', 'checks', 'recordingHint', 'doneHint', 'tips');

export function captureGuide(category: Category, code?: string): CaptureGuide {
  if (code === 'dj_rsi') return DROP_JUMP;
  if (code === 'drop_landing_jump') return DROP_LANDING;
  if (code === 'rj_rsi') return REPEATED_JUMP;
  if (code === 'approach_touch') return APPROACH_TOUCH;
  if (code === 'med_ball_slam') return SLAM;
  return category === 'speed' ? SPRINT : category === 'vbt' ? LIFT : JUMP;
}
