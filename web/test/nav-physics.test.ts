import { describe, expect, test } from "bun:test";
import {
  NAV_DRAG_THRESHOLD_PX,
  navCapsuleTransform,
  navDragPos,
  navHighlight,
  navReleaseTarget,
  simulateNavSpring,
} from "../src/nav-physics";

describe("底部导航拖胶囊物理", () => {
  test("界内 1:1 跟手：逐帧位置等于手指位置，无累积滞后", () => {
    // 从第 0 格抓住，手指逐帧移到 2.4 格
    for (const finger of [0.02, 0.3, 0.85, 1.5, 2.4]) {
      expect(navDragPos(0, finger, 3)).toBeCloseTo(finger, 10);
    }
    // 从第 3 格往回拖同样 1:1
    expect(navDragPos(3, 1.2, 3)).toBeCloseTo(1.2, 10);
  });

  test("越界才有阻尼橡皮筋，松手能弹回界内", () => {
    expect(navDragPos(0, -0.5, 3)).toBeGreaterThan(-0.5);
    expect(navDragPos(0, -0.5, 3)).toBeLessThan(0);
    expect(navDragPos(3, 3.5, 3)).toBeLessThan(3.5);
    expect(navDragPos(3, 3.5, 3)).toBeGreaterThan(3);
  });

  test("拖动启动阈值小，不出现先不动后跳一截的死区", () => {
    expect(NAV_DRAG_THRESHOLD_PX).toBeLessThanOrEqual(2);
  });

  test("胶囊只平移不变形：任意位置 transform 无 scale、宽度恒定", () => {
    for (const pos of [0, 0.37, 1.5, 2.99, 3]) {
      const transform = navCapsuleTransform(pos);
      expect(transform).toBe(`translateX(${pos * 100}%)`);
      expect(transform).not.toContain("scale");
    }
  });

  test("高亮实时跟随最近项：中点两边都不满格，最近项明显更亮", () => {
    // 胶囊在 0.5：两边高亮相等且都不满，不互相盖住
    expect(navHighlight(0.5, 0)).toBeCloseTo(navHighlight(0.5, 1), 10);
    expect(navHighlight(0.5, 0)).toBeLessThan(0.35);
    // 胶囊到 0.8：第 1 项明显亮于第 0 项
    expect(navHighlight(0.8, 1)).toBeGreaterThan(navHighlight(0.8, 0) + 0.5);
    // 落定在整格：该项满格、邻项熄灭
    expect(navHighlight(2, 2)).toBe(1);
    expect(navHighlight(2, 1)).toBe(0);
    expect(navHighlight(2, 3)).toBe(0);
  });

  test("松手吸附：轻放吸最近，快甩按速度跨页，不飞过头", () => {
    expect(navReleaseTarget(0.4, 0, 3)).toBe(0);
    expect(navReleaseTarget(0.6, 0, 3)).toBe(1);
    expect(navReleaseTarget(0.3, 2.5, 3)).toBe(1); // 快甩向右跨一页
    expect(navReleaseTarget(1.7, -2.5, 3)).toBe(1); // 快甩向左
    expect(navReleaseTarget(2.9, 6, 3)).toBe(3); // 钳在最后一格
    expect(navReleaseTarget(0.1, -6, 3)).toBe(0);
  });

  test("弹簧逐帧：单调收敛、无过冲、约 300ms 内落定", () => {
    const frames = simulateNavSpring(0, 0, 2, 60);
    expect(frames.length).toBeGreaterThan(5);
    for (let i = 1; i < frames.length; i++) {
      expect(frames[i]!.pos).toBeGreaterThanOrEqual(frames[i - 1]!.pos - 1e-9);
      expect(frames[i]!.pos).toBeLessThanOrEqual(2.001); // 不过冲变形回弹
    }
    const last = frames[frames.length - 1]!;
    expect(last.pos).toBeCloseTo(2, 3);
    expect(last.tMs).toBeLessThanOrEqual(420);
  });

  test("弹簧继承松手速度：带速度出发比静止出发先到中点", () => {
    const still = simulateNavSpring(0.3, 0, 1, 60);
    const flicked = simulateNavSpring(0.3, 2.2, 1, 60);
    const reach = (frames: { tMs: number; pos: number }[]) =>
      frames.find((f) => f.pos >= 0.65)?.tMs ?? Infinity;
    expect(reach(flicked)).toBeLessThan(reach(still));
  });
});
