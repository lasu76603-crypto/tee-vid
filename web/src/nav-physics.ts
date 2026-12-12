/**
 * 底部导航拖胶囊 / 皮肤详情滑动共用的手感物理（ui_animation: iOS 流畅手感）。
 * pos 以「标签」为单位。导航拖动界内严格 1:1 跟手（旧版 0.88 系数会让
 * 胶囊越拖越落后手指，真机录屏可见滞后），阻尼只来自越界橡皮筋和
 * 松手弹簧；皮肤详情保留自己的跟随系数。
 */

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** 越界橡皮筋：excess 越大增量越小，近似对数阻力。dimension 与 excess 同单位。 */
const RUBBER_COEF = 0.45;
export function rubberBand(raw: number, min: number, max: number, dimension = 1): number {
  if (raw < min) {
    const excess = min - raw;
    return min - (excess * dimension * RUBBER_COEF) / (dimension + RUBBER_COEF * excess);
  }
  if (raw > max) {
    const excess = raw - max;
    return max + (excess * dimension * RUBBER_COEF) / (dimension + RUBBER_COEF * excess);
  }
  return raw;
}

/** 由最近 100ms 的采样算手指速度（单位/秒）；停顿后松手速度归零。 */
export function sampleVelocity(samples: { t: number; pos: number }[], now: number): number {
  const recent = samples.filter((sample) => now - sample.t <= 100);
  const first = recent[0];
  const last = recent[recent.length - 1];
  if (!first || !last || last === first || now - last.t > 50) return 0;
  const dt = (last.t - first.t) / 1000;
  if (dt <= 0) return 0;
  return clamp((last.pos - first.pos) / dt, -6, 6);
}

// ---- 导航胶囊 ----
export const NAV_DRAG_THRESHOLD_PX = 2; // 按住胶囊移动超过它就算拖动（旧 6px 死区会先不动后跳）
export const NAV_TAP_CANCEL_PX = 8; // 胶囊外按下拖过它才取消点按（防手抖误取消）
const NAV_SPRING_STIFFNESS = 500;
const NAV_SPRING_DAMPING = 43; // 阻尼比约 0.96：快落位、过冲不可见
const NAV_RELEASE_VELOCITY_SCALE = 0.85; // 松手继承 85% 手指速度（旧 60% 显得松手一顿）
const NAV_RELEASE_PROJECTION_SECONDS = 0.14;

/** 拖动位置：界内与手指严丝合缝，越界才橡皮筋。 */
export function navDragPos(startPos: number, rawPos: number, maxIndex: number): number {
  void startPos; // 1:1 跟手不需要绕抓住点缩放，保留参数让调用处语义完整
  return rubberBand(rawPos, 0, maxIndex);
}

/** 胶囊只平移：宽度恒为一格，拖动中不拉长不变形。 */
export function navCapsuleTransform(pos: number): string {
  return `translateX(${pos * 100}%)`;
}

/**
 * 图标/文字高亮强度 0..1：收窄 falloff，胶囊在两格中间时两边都只亮
 * 一点、最近项明显更亮，不会出现两项同时满格互相盖住。
 */
export function navHighlight(pos: number, index: number): number {
  const t = clamp(1 - Math.abs(pos - index) * 1.55, 0, 1);
  return t * t * (3 - 2 * t); // smoothstep，近落点更干脆
}

/** 松手落点：位置 + 交接速度投影，快甩跨页、轻放吸最近、钳在界内。 */
export function navReleaseTarget(pos: number, fingerVelocity: number, maxIndex: number): number {
  const velocity = fingerVelocity * NAV_RELEASE_VELOCITY_SCALE;
  return clamp(Math.round(pos + velocity * NAV_RELEASE_PROJECTION_SECONDS), 0, maxIndex);
}

export function navReleaseVelocity(fingerVelocity: number): number {
  return clamp(fingerVelocity * NAV_RELEASE_VELOCITY_SCALE, -8, 8);
}

/** 弹簧单帧积分（子步进保证高速度稳定），App 的 rAF 循环与测试共用。 */
export function navSpringStep(
  state: { pos: number; vel: number },
  target: number,
  frameDt: number,
): void {
  const subSteps = Math.max(1, Math.ceil(frameDt / (1 / 240)));
  const dt = frameDt / subSteps;
  for (let i = 0; i < subSteps; i++) {
    const accel = NAV_SPRING_STIFFNESS * (target - state.pos) - NAV_SPRING_DAMPING * state.vel;
    state.vel += accel * dt;
    state.pos += state.vel * dt;
  }
}

export function navSpringSettled(state: { pos: number; vel: number }, target: number): boolean {
  return Math.abs(target - state.pos) < 0.004 && Math.abs(state.vel) < 0.05;
}

/** 逐帧模拟弹簧（测试用）：返回每帧时刻与位置，落定即停。 */
export function simulateNavSpring(
  from: number,
  velocity: number,
  target: number,
  fps: number,
): { tMs: number; pos: number }[] {
  const state = { pos: from, vel: velocity };
  const frames: { tMs: number; pos: number }[] = [];
  const frameDt = 1 / fps;
  for (let frame = 1; frame <= fps * 2; frame++) {
    navSpringStep(state, target, frameDt);
    if (navSpringSettled(state, target)) {
      frames.push({ tMs: frame * frameDt * 1000, pos: target });
      break;
    }
    frames.push({ tMs: frame * frameDt * 1000, pos: state.pos });
  }
  return frames;
}

// ---- 皮肤详情滑动（保留原手感常量，与导航分开调） ----
export const SKIN_DRAG_FOLLOW = 0.88;
export const SKIN_SPRING_STIFFNESS = 200;
export const SKIN_SPRING_DAMPING = 29;
export const SKIN_RELEASE_VELOCITY_SCALE = 0.6;
