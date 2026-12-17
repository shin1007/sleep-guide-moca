import type { StageId } from './catalog';

/**
 * 立ち絵の選択ロジック。
 *
 * 素材は「ポーズ × 表情」の組み合わせ（moca-stand-01〜24）。
 * 番号と見た目の対応は目視で分類したもので、コードからは読み取れない。
 * 削除済みの 11, 17, 19, 23 は使わない。
 *
 *  - CALM    : 口を閉じた穏やかな微笑み・腕を下ろしている（休む・聞いている印象）
 *  - GESTURE : 口を閉じた微笑みで、指さし／手を合わせる（案内・力を入れる動作）
 *  - QUIET   : 無表情寄りで耳に手／手を合わせる（集中・想像している印象）
 *  - SPEAK   : 口を開けて話している（元気な印象なので、眠りに入る前の序盤だけ使う）
 */
const img = (n: number) => `/standing/web/moca-stand-${String(n).padStart(2, '0')}.webp`;

const CALM = [1, 3, 8, 13, 16, 21].map(img);
const POINT = [10, 15, 20].map(img); // 指さし（微笑み）
const TOGETHER = [4].map(img); // 手を合わせる（微笑み）
const QUIET = [2, 7, 14].map(img);
const SPEAK = [5, 6, 9, 12, 18, 22, 24].map(img);

export const IDLE_POSE = img(1);
const PAUSED_POSE = img(8);

export const ALL_POSES = Array.from(
  new Set([...CALM, ...POINT, ...TOGETHER, ...QUIET, ...SPEAK, IDLE_POSE, PAUSED_POSE]),
);

export interface PoseContext {
  status: 'idle' | 'playing' | 'paused';
  /** track = 音声再生中 / gap = 次の工程までの無音 */
  phase: 'track' | 'gap';
  stage: StageId;
  /** 再生中のセリフ本文 */
  text: string;
  /** キュー内の位置（0 始まり） */
  queueIndex: number;
  queueLength: number;
}

// 筋弛緩法のセリフ内容から動作を判定する。
// 「脱力」を先に判定する（「緊張が解け」のように両方の語が混ざる文があるため）。
const RELEASE_WORDS = /抜|緩|ゆる|リラックス|解け|沈|溶け|温か/;
const TENSE_WORDS = /力を入れ|力を込め|握|ギュッ|締め|すぼめ|寄せ|近づけ|集める|強く/;

/** 同じ位置なら必ず同じ画像になるよう、乱数ではなく添字で選ぶ（再描画で絵が変わらないように）。 */
function pick(pool: string[], seed: number) {
  return pool[Math.abs(seed) % pool.length];
}

export function pickPose(ctx: PoseContext): string {
  if (ctx.status === 'idle') return IDLE_POSE;
  if (ctx.status === 'paused') return PAUSED_POSE;

  const progress = ctx.queueLength > 0 ? ctx.queueIndex / ctx.queueLength : 0;

  // 無音の間は話していないので、口を閉じた穏やかな絵にする
  if (ctx.phase === 'gap') {
    return pick(CALM, ctx.queueIndex);
  }

  switch (ctx.stage) {
    case 'pmr': {
      if (RELEASE_WORDS.test(ctx.text)) return pick(CALM, ctx.queueIndex);
      if (TENSE_WORDS.test(ctx.text)) return pick(TOGETHER, ctx.queueIndex);
      // 案内の文。序盤だけ口を開けた絵を混ぜ、後半は指さし中心で静かにする
      const pool = progress < 0.15 ? [...SPEAK, ...POINT] : POINT;
      return pick(pool, ctx.queueIndex);
    }

    case 'breathing': {
      // 「吸って／止めて／吐いて」のカウントは短いので、落ち着いた絵のまま変えない
      if (ctx.text.length <= 12) return pick(CALM, 0);
      return pick([...QUIET, ...CALM], ctx.queueIndex);
    }

    case 'shuffle':
    default: {
      // 単語が数秒おきに流れるので、1語ごとに絵が変わると落ち着かない。
      // 12語（約2分）ごとにゆっくり切り替える。眠りに近い工程なので口は閉じた絵だけ使う。
      return pick([...CALM, ...QUIET], Math.floor(ctx.queueIndex / 12));
    }
  }
}
