// 更新推送：拉版本清单比对 versionCode，有新版提醒一次。
// 清单地址在 update-config.json（发版脚本 release.sh 会更新），可配多条镜像轮着试。
// 清单拉不到静默失败，不打扰用户；同版本不提醒，同一新版只推一次。
import config from "./update-config.json";

export interface UpdateManifest {
  versionCode: number;
  versionName: string;
  notes: string;
  apkUrl: string;
  publishedAt: string;
}

export interface UpdateState {
  currentVersionCode: number;
  currentVersionName: string;
  latest: UpdateManifest | null;
  lastCheckedAt: string | null;
  /** 本次检查是否发现比当前新的版本 */
  hasUpdate: boolean;
  /** 检查本身是否成功拉到清单（拉不到时 false，界面如实说没查成） */
  checked: boolean;
}

export const CURRENT_VERSION_CODE = config.currentVersionCode;
export const CURRENT_VERSION_NAME = config.currentVersionName;
// 清单托管：优先 GitHub 仓库里的 release/manifest.json（地址永久），
// githubRepo 填上仓库地址（如 https://github.com/lasu76603-crypto/tee-vid）即生效；
// GitHub 国内可能慢，manifestUrls 放备用镜像地址，轮着试、谁通走谁。
export function manifestUrlsFor(githubRepo: string, extra: string[]): string[] {
  const urls: string[] = [];
  const repo = githubRepo.trim().replace(/\/$/, "");
  const match = repo.match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)$/);
  if (match) {
    urls.push(`https://raw.githubusercontent.com/${match[1]}/${match[2]}/main/release/manifest.json`);
  }
  for (const url of extra) {
    if (url.startsWith("https://") && !urls.includes(url)) urls.push(url);
  }
  return urls;
}
export const MANIFEST_URLS: string[] = manifestUrlsFor(
  (config as { githubRepo?: string }).githubRepo ?? "",
  config.manifestUrls,
);

const STORE_KEY = "ddnet-app:update";
const CHECK_THROTTLE_MS = 6 * 60 * 60_000;

interface StoredUpdate {
  latest: UpdateManifest | null;
  lastCheckedAt: string | null;
  notifiedVersionCode: number;
  dismissedVersionCode: number;
}

function readStored(): StoredUpdate {
  try {
    const raw = window.localStorage.getItem(STORE_KEY);
    if (raw) return { latest: null, lastCheckedAt: null, notifiedVersionCode: 0, dismissedVersionCode: 0, ...JSON.parse(raw) };
  } catch {
    // 存储不可用时按空处理
  }
  return { latest: null, lastCheckedAt: null, notifiedVersionCode: 0, dismissedVersionCode: 0 };
}

function writeStored(patch: Partial<StoredUpdate>): StoredUpdate {
  const next = { ...readStored(), ...patch };
  try {
    window.localStorage.setItem(STORE_KEY, JSON.stringify(next));
  } catch {
    // 存不上也不影响本次提醒判断之外的功能
  }
  return next;
}

/** 解析并校验清单，字段不对就当没拉到（防误报）。 */
export function parseManifest(text: string): UpdateManifest | null {
  try {
    const data = JSON.parse(text) as Record<string, unknown>;
    const versionCode = Number(data.versionCode);
    const versionName = String(data.versionName ?? "").trim();
    const apkUrl = String(data.apkUrl ?? "").trim();
    if (!Number.isInteger(versionCode) || versionCode <= 0) return null;
    if (!versionName || !/^https:\/\//.test(apkUrl)) return null;
    return {
      versionCode,
      versionName,
      notes: String(data.notes ?? "").trim(),
      apkUrl,
      publishedAt: String(data.publishedAt ?? "").trim(),
    };
  } catch {
    return null;
  }
}

export function hasNewerVersion(manifest: UpdateManifest | null, current = CURRENT_VERSION_CODE): boolean {
  return manifest !== null && manifest.versionCode > current;
}

/** 同一新版只推一次：推过或用户忽略过就不再推（手动检查仍能看到）。 */
export function shouldNotify(
  manifest: UpdateManifest | null,
  stored: Pick<StoredUpdate, "notifiedVersionCode" | "dismissedVersionCode">,
  current = CURRENT_VERSION_CODE,
): boolean {
  if (!hasNewerVersion(manifest, current) || !manifest) return false;
  return manifest.versionCode > stored.notifiedVersionCode
    && manifest.versionCode > stored.dismissedVersionCode;
}

export function storedUpdateState(): UpdateState {
  const stored = readStored();
  return {
    currentVersionCode: CURRENT_VERSION_CODE,
    currentVersionName: CURRENT_VERSION_NAME,
    latest: stored.latest,
    lastCheckedAt: stored.lastCheckedAt,
    hasUpdate: hasNewerVersion(stored.latest),
    checked: stored.lastCheckedAt !== null,
  };
}

export function markNotified(versionCode: number): void {
  writeStored({ notifiedVersionCode: versionCode });
}

export function dismissUpdate(versionCode: number): void {
  writeStored({ dismissedVersionCode: versionCode });
}

export function wasNotifiedOrDismissed(versionCode: number): boolean {
  const stored = readStored();
  return versionCode <= stored.notifiedVersionCode || versionCode <= stored.dismissedVersionCode;
}

async function fetchManifestText(url: string): Promise<string> {
  const bridge = window.DDNetNative as
    | { fetchText(id: string, url: string): void }
    | undefined;
  if (bridge) {
    return new Promise((resolve, reject) => {
      const id = `u${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const w = window as unknown as {
        __ddnetCallbacks?: Record<string, (ok: boolean, text: string) => void>;
      };
      w.__ddnetCallbacks = w.__ddnetCallbacks ?? {};
      const timer = setTimeout(() => {
        delete w.__ddnetCallbacks?.[id];
        reject(new Error("请求超时"));
      }, 12_000);
      w.__ddnetCallbacks[id] = (ok, text) => {
        clearTimeout(timer);
        delete w.__ddnetCallbacks?.[id];
        if (ok) resolve(text);
        else reject(new Error(text || "请求失败"));
      };
      bridge.fetchText(id, url);
    });
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(12_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

/**
 * 查新版。manual=false 时 6 小时内查过就直接用上次结果，不耗电不刷请求；
 * 清单多条地址轮着试，全拉不到静默返回上次状态（checked=false 表示这次没查成）。
 */
export async function checkForUpdate(manual = false): Promise<UpdateState> {
  const stored = readStored();
  if (!manual && stored.lastCheckedAt) {
    const age = Date.now() - new Date(stored.lastCheckedAt).getTime();
    if (age >= 0 && age < CHECK_THROTTLE_MS) return storedUpdateState();
  }
  for (const url of MANIFEST_URLS) {
    try {
      const manifest = parseManifest(await fetchManifestText(url));
      if (!manifest) continue;
      writeStored({ latest: manifest, lastCheckedAt: new Date().toISOString() });
      return { ...storedUpdateState(), checked: true };
    } catch {
      // 这条线路不通，试下一条；全不通就静默
    }
  }
  return { ...storedUpdateState(), checked: false };
}

/** app 内下载进度：原生层回调的阶段。 */
export type UpdateDownloadPhase =
  | "idle" | "downloading" | "downloaded" | "installing"
  | "need-permission" | "cancelled" | "error";

export interface UpdateDownloadState {
  phase: UpdateDownloadPhase;
  downloaded: number;
  total: number;
  error: string;
}

export function parseDownloadEvent(text: string): UpdateDownloadState | null {
  try {
    const data = JSON.parse(text) as Record<string, unknown>;
    const phases = ["downloading","downloaded","installing","need-permission","cancelled","error"];
    if (!phases.includes(String(data.phase))) return null;
    return {
      phase: data.phase as UpdateDownloadPhase,
      downloaded: Math.max(0, Number(data.downloaded) || 0),
      total: Math.max(0, Number(data.total) || 0),
      error: String(data.error ?? ""),
    };
  } catch {
    return null;
  }
}

export function downloadPercent(state: UpdateDownloadState): number | null {
  if (state.total <= 0) return null;
  return Math.min(100, Math.floor((state.downloaded / state.total) * 100));
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
