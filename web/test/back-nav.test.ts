import { describe, expect, test } from "bun:test";
import { createBackStack, decideRootBack } from "../src/back-nav";

describe("系统返回逐层处理", () => {
  test("优先级：皮肤详情 > 设置 > 查别人 > 根页", () => {
    const stack = createBackStack();
    const calls: string[] = [];
    stack.register(10, () => (calls.push("root"), "exit-hint"));
    stack.register(20, () => (calls.push("profile"), "handled"));
    stack.register(30, () => (calls.push("settings"), "handled"));
    const offDetail = stack.register(40, () => (calls.push("detail"), "handled"));

    expect(stack.dispatch()).toBe("handled");
    expect(calls).toEqual(["detail"]); // 详情开着时只关详情

    offDetail();
    expect(stack.dispatch()).toBe("handled");
    expect(calls).toEqual(["detail", "settings"]); // 再按回设置层

    expect(stack.dispatch()).toBe("handled");
    expect(calls).toEqual(["detail", "settings", "settings"]);
  });

  test("处理器返回 null 表示这层没开，继续往下层问", () => {
    const stack = createBackStack();
    stack.register(40, () => null); // 详情没开
    stack.register(30, () => null); // 设置没开
    stack.register(20, () => "handled"); // 正在查别人
    stack.register(10, () => "exit");
    expect(stack.dispatch()).toBe("handled");
  });

  test("逐场景模拟：详情→列表、声明→设置→我的、查别人→自己、登录跳过、根页双击退出", () => {
    // 用可变状态模拟真实界面层级
    const ui = {
      detail: true,
      settings: "license" as "main" | "license" | "update" | null,
      viewingOther: true,
      loginGate: false,
      exitArmedAt: 0,
    };
    const stack = createBackStack();
    stack.register(40, () => {
      if (!ui.detail) return null;
      ui.detail = false;
      return "handled";
    });
    stack.register(30, () => {
      if (!ui.settings) return null;
      ui.settings = ui.settings === "main" ? null : "main";
      return "handled";
    });
    stack.register(20, () => {
      if (!ui.viewingOther) return null;
      ui.viewingOther = false;
      return "handled";
    });
    stack.register(10, () => {
      if (ui.loginGate) {
        ui.loginGate = false; // 登录页按返回 = 跳过进 app，不退出
        return "handled";
      }
      const result = decideRootBack(ui.exitArmedAt, 10_000);
      ui.exitArmedAt = result.armedAt;
      return result.action;
    });

    expect(stack.dispatch()).toBe("handled");
    expect(ui.detail).toBe(false); // 皮肤详情 → 皮肤列表
    expect(stack.dispatch()).toBe("handled");
    expect(ui.settings).toBe("main"); // 开源声明 → 设置
    expect(stack.dispatch()).toBe("handled");
    expect(ui.settings).toBeNull(); // 设置 → 我的
    expect(stack.dispatch()).toBe("handled");
    expect(ui.viewingOther).toBe(false); // 查别人 → 自己主页
    expect(stack.dispatch()).toBe("exit-hint"); // 根页第一次：提示
    // 2 秒内再按：退出（模拟 decideRootBack 的第二次判定）
    expect(decideRootBack(ui.exitArmedAt, 11_500).action).toBe("exit");
    // 超过 2 秒再按：重新提示，不直接退
    expect(decideRootBack(ui.exitArmedAt, 13_000).action).toBe("exit-hint");
  });

  test("登录页按返回是跳过，不是退出", () => {
    const stack = createBackStack();
    let skipped = false;
    stack.register(10, () => {
      skipped = true;
      return "handled";
    });
    expect(stack.dispatch()).toBe("handled");
    expect(skipped).toBe(true);
  });
});
