import { describe, expect, test } from "bun:test";
import { hasNewerVersion, manifestUrlsFor, parseManifest, shouldNotify } from "../src/update";

const manifest = (versionCode: number) =>
  parseManifest(JSON.stringify({
    versionCode,
    versionName: "9.9",
    notes: "修了个 bug",
    apkUrl: "https://example.com/TeeVid-9.9.apk",
    publishedAt: "2026-12-12T00:00:00+08:00",
  }));

describe("版本清单解析", () => {
  test("字段齐全能解析", () => {
    expect(manifest(6)?.versionCode).toBe(6);
    expect(manifest(6)?.apkUrl).toContain("https://");
  });
  test("坏清单一律当没拉到，防误报", () => {
    expect(parseManifest("不是 json")).toBeNull();
    expect(parseManifest("{}")).toBeNull();
    expect(parseManifest(JSON.stringify({ versionCode: "x", versionName: "1", apkUrl: "https://a" }))).toBeNull();
    expect(parseManifest(JSON.stringify({ versionCode: 6, versionName: "1", apkUrl: "http://a" }))).toBeNull();
    expect(parseManifest(JSON.stringify({ versionCode: 6, versionName: "", apkUrl: "https://a" }))).toBeNull();
  });
});

describe("新版判断", () => {
  test("同版本和旧版本不提醒", () => {
    expect(hasNewerVersion(manifest(5), 5)).toBe(false);
    expect(hasNewerVersion(manifest(4), 5)).toBe(false);
    expect(hasNewerVersion(null, 5)).toBe(false);
  });
  test("版本改名 1.8→1.0.8 按 versionCode 判新版，不误判降级", () => {
    const renamed = parseManifest(JSON.stringify({
      versionCode: 10, versionName: "1.0.8", notes: "",
      apkUrl: "https://example.com/TeeVid-1.0.8.apk", publishedAt: "",
    }));
    expect(hasNewerVersion(renamed, 9)).toBe(true);
    expect(hasNewerVersion(manifest(9), 10)).toBe(false);
  });
  test("更高版本才算新版", () => {
    expect(hasNewerVersion(manifest(6), 5)).toBe(true);
  });
  test("同一新版只推一次，忽略后不再推", () => {
    const fresh = { notifiedVersionCode: 0, dismissedVersionCode: 0 };
    expect(shouldNotify(manifest(6), fresh, 5)).toBe(true);
    expect(shouldNotify(manifest(6), { notifiedVersionCode: 6, dismissedVersionCode: 0 }, 5)).toBe(false);
    expect(shouldNotify(manifest(6), { notifiedVersionCode: 0, dismissedVersionCode: 6 }, 5)).toBe(false);
    // 更高的下一版还能再推
    expect(shouldNotify(manifest(7), { notifiedVersionCode: 6, dismissedVersionCode: 6 }, 5)).toBe(true);
    // 同版本永远不推
    expect(shouldNotify(manifest(5), fresh, 5)).toBe(false);
  });
});

describe("清单地址", () => {
  test("填了 GitHub 仓库就走仓库清单", () => {
    expect(manifestUrlsFor("https://github.com/someone/ddnet-cn", []))
      .toEqual(["https://raw.githubusercontent.com/someone/ddnet-cn/main/release/manifest.json"]);
  });
  test("没填仓库用镜像列表，坏地址过滤", () => {
    expect(manifestUrlsFor("", ["https://a/m.json", "http://b/m.json"]))
      .toEqual(["https://a/m.json"]);
    expect(manifestUrlsFor("不是地址", [])).toEqual([]);
  });
});

import { parseDownloadEvent, downloadPercent, formatBytes } from "../src/update";
describe("app 内下载进度", () => {
  test("解析原生进度事件，坏事件丢弃", () => {
    expect(parseDownloadEvent('{"phase":"downloading","downloaded":50,"total":200,"error":""}')?.downloaded).toBe(50);
    expect(parseDownloadEvent('{"phase":"hacked"}')).toBeNull();
    expect(parseDownloadEvent("不是 json")).toBeNull();
  });
  test("百分比与大小显示", () => {
    expect(downloadPercent({ phase: "downloading", downloaded: 50, total: 200, error: "" })).toBe(25);
    expect(downloadPercent({ phase: "downloading", downloaded: 999, total: 200, error: "" })).toBe(100);
    expect(downloadPercent({ phase: "downloading", downloaded: 5, total: 0, error: "" })).toBeNull();
    expect(formatBytes(269 * 1024)).toBe("269 KB");
    expect(formatBytes(2 * 1024 * 1024)).toBe("2.0 MB");
  });
});
