/**
 * 安卓系统返回键/手势的分层处理：原生层把返回转发到前端，
 * 前端按优先级逐层问「这层开着吗」，开着就关一层。
 * 优先级：皮肤详情 40 > 设置 30 > 查别人主页 20 > 登录页/根页 10。
 * 只有四导航根页才走到退出判定：第一次提示「再按一次退出」，
 * 2 秒内第二次才退（回桌面保状态），不打扰也不误退。
 */

export type BackResult = "handled" | "exit-hint" | "exit";
export type BackHandler = () => BackResult | null;

export interface BackStack {
  register: (priority: number, handler: BackHandler) => () => void;
  dispatch: () => BackResult;
}

export function createBackStack(): BackStack {
  const entries: { priority: number; handler: BackHandler }[] = [];
  return {
    register(priority, handler) {
      const entry = { priority, handler };
      entries.push(entry);
      return () => {
        const index = entries.indexOf(entry);
        if (index >= 0) entries.splice(index, 1);
      };
    },
    dispatch() {
      const sorted = [...entries].sort((a, b) => b.priority - a.priority);
      for (const entry of sorted) {
        const result = entry.handler();
        if (result) return result;
      }
      return "exit-hint";
    },
  };
}

/** 全 app 共用一个返回栈（组件挂载时注册、卸载时注销）。 */
export const backStack = createBackStack();

export const EXIT_CONFIRM_WINDOW_MS = 2000;

/** 根页返回判定：armedAt 是上次提示时刻，2 秒内再按才退出。 */
export function decideRootBack(
  armedAt: number,
  now: number,
): { action: "exit-hint" | "exit"; armedAt: number } {
  if (armedAt > 0 && now - armedAt <= EXIT_CONFIRM_WINDOW_MS) {
    return { action: "exit", armedAt: 0 };
  }
  return { action: "exit-hint", armedAt: now };
}
