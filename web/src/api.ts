// App 本地数据层：空间版的服务端逻辑搬到手机本地。
// 数据直连公开接口（master servers.json / ddnet.org 分数 / 三家皮肤库），
// 收藏、昵称、好友存 localStorage（WebView 里持久化在 app 数据目录）。
// skins.ddnet.org 没开跨域，目录列表走原生桥抓取；浏览器里调试时退回 fetch。

import { CURRENT_VERSION_CODE, MANIFEST_URLS } from "./update";

export type SkinSource = "normal" | "community" | "unknown";

export interface ServerEntry {
  name: string;
  map: string;
  gameType: string;
  players: number;
  maxPlayers: number;
  passworded: boolean;
  communityId: string | null;
  address: string;
}

export interface Overview {
  hasData: boolean;
  fetchedAt: string | null;
  catalogFetchedAt: string | null;
  totals: {
    players: number;
    officialPlayers: number;
    communityPlayers: number;
    officialServers: number;
    communityServers: number;
    countedPlayers: number;
  } | null;
  official: ServerEntry[];
  community: ServerEntry[];
  popular: { name: string; count: number; source: SkinSource }[];
  communitySkins: string[];
  ddstatsSkins: string[];
  communityStats: { official: number; ddstatsNew: number; total: number };
  status: { error: string | null };
}

export interface Favorites {
  servers: { name: string; address: string; map: string }[];
  skins: { name: string; source: SkinSource }[];
}

export interface OnlinePresence {
  serverName: string;
  map: string;
  gameType: string;
  players: number;
  maxPlayers: number;
  address: string;
  location: string;
  communityId: string | null;
  isPlayer: boolean;
  clan: string;
  skinName: string;
}

export interface Player {
  name: string;
  found: boolean;
  online: OnlinePresence | null;
  onlineMatches: number;
  similarOnlineName: string | null;
  onlineError: string | null;
  points: {
    points: number;
    rank: number | null;
    totalPoints: number;
    mapsFinished: number;
    mapsTotal: number;
    favoriteServer: string | null;
    lastFinish: { map: string; type: string; at: string } | null;
    hoursPastYear: number | null;
  } | null;
  pointsError: string | null;
  partners: { name: string; finishes: number }[];
  skin: { name: string; source: SkinSource; origin: "online" | "lastSeen" | "default" };
  fetchedAt: string;
}

export interface FriendStatus {
  name: string;
  online: OnlinePresence | null;
  skin: { name: string; source: SkinSource; origin: "online" | "lastSeen" | "default" };
  points: number | null;
  rank: number | null;
  found: boolean;
}

// ApiResponse 兼容垫片：App.tsx 用 ApiResponse<typeof api, "getOverview"> 取类型。
export type ApiResponse<_Api, K extends keyof typeof api> = Awaited<
  ReturnType<(typeof api)[K]>
>;

// 服务器列表四条官方 master 线路，国内外哪条通走哪条（实测四条都可用）。
const SERVERS_URLS = [
  "https://master1.ddnet.org/ddnet/15/servers.json",
  "https://master2.ddnet.org/ddnet/15/servers.json",
  "https://master3.ddnet.org/ddnet/15/servers.json",
  "https://master4.ddnet.org/ddnet/15/servers.json",
];
const PLAYER_POINTS_URL = "https://ddnet.org/players/?json2=";
// 分数备用源：ddstats 的玩家接口，字段与官方对得上（实测可用）。
const DDSTATS_PLAYER_URL = "https://ddstats.tw/player/json?player=";
const SKIN_LIST_URL = "https://skins.ddnet.org/skin/";
const COMMUNITY_SKIN_LIST_URL = "https://skins.ddnet.org/skin/community/";
const DDSTATS_URL = "https://skins.ddstats.tw/";
const POPULAR_LIMIT = 24;
const FRIEND_LIMIT = 60;
const FRIEND_POINTS_MAX_AGE_MS = 6 * 60 * 60_000;

// ---------- 原生桥 ----------
interface NativeBridge {
  fetchText(id: string, url: string): void;
  copyText(text: string): boolean;
  downloadFile(url: string, filename: string): boolean;
  setWatchList(json: string): void;
  // 设置页改提醒开关时才调：同步原生总开关并起停后台提醒服务。
  // 老版 APK 没有这两个方法，调用处都做可选判断。
  setReminderSettings?(json: string): void;
  remindersEnabled?(): boolean;
  // 更新推送：同步清单地址/开关给后台服务，下载并拉起安装，发新版通知。
  setUpdateConfig?(json: string): void;
  downloadUpdate?(url: string, filename: string): boolean;
  cancelUpdateDownload?(): void;
  installDownloadedUpdateBridge?(): boolean;
  showUpdateNotification?(title: string, text: string, versionCode: number): void;
}
declare global {
  interface Window {
    DDNetNative?: NativeBridge;
    __teevidHandleBack?: () => string;
    __teevidUpdateProgress?: (json: string) => void;
    __ddnetCallbacks?: Record<string, (ok: boolean, text: string) => void>;
  }
}

function nativeFetchText(url: string, timeoutMs = 20_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const bridge = window.DDNetNative;
    if (!bridge) {
      reject(new Error("no native bridge"));
      return;
    }
    const id = `f${Date.now()}-${Math.random().toString(36).slice(2)}`;
    window.__ddnetCallbacks = window.__ddnetCallbacks ?? {};
    const timer = setTimeout(() => {
      delete window.__ddnetCallbacks?.[id];
      reject(new Error("请求超时"));
    }, timeoutMs);
    window.__ddnetCallbacks[id] = (ok, text) => {
      clearTimeout(timer);
      delete window.__ddnetCallbacks?.[id];
      if (ok) resolve(text);
      else reject(new Error(text || "请求失败"));
    };
    bridge.fetchText(id, url);
  });
}

async function fetchText(url: string, timeoutMs = 20_000): Promise<string> {
  if (window.DDNetNative) return nativeFetchText(url, timeoutMs);
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`请求失败（HTTP ${response.status}）`);
  return response.text();
}

// ---------- 多线路：测速选快 + 自动切换 ----------
// 每条线路上次成功耗时存本地，下次快的先走；首选 2.5 秒没回来就并行启动下一条，
// 谁先成功用谁，失败的线路记一个大耗时惩罚，下次自动靠后。不拖首屏、不重复下大文件。
function routeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
function orderRoutes(urls: string[]): string[] {
  const latency = readStore<Record<string, number>>("routeLatency", {});
  return urls
    .map((url, index) => ({ url, index, ms: latency[routeHost(url)] ?? 1_500 }))
    .sort((a, b) => a.ms - b.ms || a.index - b.index)
    .map((entry) => entry.url);
}
function recordRouteLatency(url: string, ms: number): void {
  const latency = readStore<Record<string, number>>("routeLatency", {});
  latency[routeHost(url)] = Math.round(ms);
  writeStore("routeLatency", latency);
}
async function fetchRoutedText(
  urls: string[],
  validate: (text: string) => boolean = (text) => text.length > 0,
): Promise<string> {
  const ordered = orderRoutes(urls);
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    let started = 0;
    let failures = 0;
    let lastError: Error = new Error("所有线路都拉不到数据");
    const launch = (index: number): void => {
      if (settled || index >= ordered.length || started > index) return;
      started = index + 1;
      const url = ordered[index]!;
      const startedAt = Date.now();
      fetchText(url)
        .then((text) => {
          if (settled) return;
          if (!validate(text)) throw new Error("这条线路返回的数据不对");
          settled = true;
          recordRouteLatency(url, Date.now() - startedAt);
          resolve(text);
        })
        .catch((error: unknown) => {
          recordRouteLatency(url, 30_000);
          lastError = error instanceof Error ? error : new Error(String(error));
          failures += 1;
          if (settled) return;
          if (failures >= ordered.length) reject(lastError);
          else launch(started);
        });
      if (index + 1 < ordered.length) {
        setTimeout(() => {
          if (!settled) launch(index + 1);
        }, 2_500);
      }
    };
    launch(0);
  });
}
async function fetchJsonRouted(urls: string[]): Promise<unknown> {
  const text = await fetchRoutedText(urls, (candidate) => {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      return isRecord(parsed) && Array.isArray(parsed.servers);
    } catch {
      return false;
    }
  });
  return JSON.parse(text) as unknown;
}

// ---------- 本地存储 ----------
function readStore<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(`ddnet-app:${key}`);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function writeStore(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(`ddnet-app:${key}`, JSON.stringify(value));
  } catch {
    // 存储满/不可用时静默，功能不中断
  }
}

interface FavRow {
  kind: "server" | "skin";
  favKey: string;
  name: string;
  address: string | null;
  map: string | null;
  source: SkinSource | null;
}
interface ProfileRow {
  nickname: string;
  lastSkinName: string | null;
  lastSkinSource: SkinSource | null;
  // 登录时分数接口查没查到这个昵称：false = 未查到仍绑定（界面标注）；
  // 老版本存的昵称没有这个字段，升级后直接视为已登录，不打扰。
  verified?: boolean;
}
interface PlayerCacheRow {
  points: number | null;
  rank: number | null;
  pointsFetchedAt: number | null;
  lastSkinName: string | null;
  lastSkinSource: SkinSource | null;
}
interface SnapshotCache {
  fetchedAt: number;
  official: ServerEntry[];
  community: ServerEntry[];
  popular: { name: string; count: number }[];
  totals: Overview["totals"];
}
interface CatalogCache {
  fetchedAt: number;
  normal: string[];
  community: string[];
  ddstats: string[];
}

export interface AppSettings {
  friendAlerts: boolean;
  vacancyAlerts: boolean;
  updateAlerts: boolean;
  refreshMinutes: number;
}
const DEFAULT_SETTINGS: AppSettings = {
  friendAlerts: true,
  vacancyAlerts: true,
  updateAlerts: true,
  refreshMinutes: 3,
};
function readSettings(): AppSettings {
  const stored = readStore<Partial<AppSettings>>("settings", {});
  return {
    friendAlerts: stored.friendAlerts ?? DEFAULT_SETTINGS.friendAlerts,
    vacancyAlerts: stored.vacancyAlerts ?? DEFAULT_SETTINGS.vacancyAlerts,
    updateAlerts: stored.updateAlerts ?? DEFAULT_SETTINGS.updateAlerts,
    refreshMinutes: [1, 3, 5, 10].includes(stored.refreshMinutes ?? 0)
      ? (stored.refreshMinutes as number)
      : DEFAULT_SETTINGS.refreshMinutes,
  };
}

/** 把好友/收藏服名单同步给原生层，后台轮询提醒用。 */
function syncWatchList(): void {
  try {
    const friends = readStore<string[]>("friends", []);
    const favorites = readStore<FavRow[]>("favorites", []);
    const profile = readStore<ProfileRow | null>("profile", null);
    window.DDNetNative?.setWatchList(
      JSON.stringify({
        friends,
        favoriteServers: favorites
          .filter((row) => row.kind === "server")
          .map((row) => ({ name: row.name, address: row.address ?? row.favKey })),
        selfName: profile?.nickname ?? "",
        settings: readSettings(),
      }),
    );
  } catch {
    // 浏览器调试环境没有原生桥，忽略
  }
  syncUpdateConfig();
}

/** 把更新清单地址和开关同步给原生后台服务，后台定时查新版推通知用。 */
export function syncUpdateConfig(): void {
  try {
    window.DDNetNative?.setUpdateConfig?.(
      JSON.stringify({
        manifestUrls: MANIFEST_URLS,
        currentVersionCode: CURRENT_VERSION_CODE,
        updateAlerts: readSettings().updateAlerts,
      }),
    );
  } catch {
    // 浏览器调试环境没有原生桥，忽略
  }
}

// ---------- 工具 ----------
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
/** 超时先返回错误结果，不让一个慢源拖住整个主页（分数已查到就先显示）。 */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`${label}查询超时`)), ms),
    ),
  ]);
}
async function settle<T>(
  promise: Promise<T>,
): Promise<{ value: T | null; error: string | null }> {
  try {
    return { value: await promise, error: null };
  } catch (error) {
    return { value: null, error: error instanceof Error ? error.message : String(error) };
  }
}
function pickAddress(raw: unknown): string {
  if (!Array.isArray(raw)) return "";
  const list = raw.filter((a): a is string => typeof a === "string");
  const chosen = list.find((a) => a.startsWith("tw-0.6")) ?? list[0] ?? "";
  return chosen.replace(/^[a-z0-9.+-]+:\/\//i, "");
}
function unescapeHtml(value: string): string {
  return value.replace(
    /&(#\d+|#x[0-9a-fA-F]+|amp|lt|gt|quot|apos);/g,
    (whole, entity: string) => {
      if (entity.startsWith("#x")) {
        const code = Number.parseInt(entity.slice(2), 16);
        return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
      }
      if (entity.startsWith("#")) {
        const code = Number.parseInt(entity.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
      }
      switch (entity) {
        case "amp": return "&";
        case "lt": return "<";
        case "gt": return ">";
        case "quot": return '"';
        case "apos": return "'";
        default: return whole;
      }
    },
  );
}
function parseSkinListing(html: string): string[] {
  const names = new Set<string>();
  for (const match of html.matchAll(/href="([^"/]+)\.png"/g)) {
    const encoded = match[1];
    if (!encoded) continue;
    try {
      names.add(decodeURIComponent(encoded));
    } catch {
      names.add(encoded);
    }
  }
  return [...names].sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" }));
}
function parseDdstatsListing(html: string): string[] {
  const names = new Set<string>();
  for (const match of html.matchAll(/skin_name="([^"]+)"/g)) {
    if (match[1]) names.add(unescapeHtml(match[1]));
  }
  return [...names].sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" }));
}
function mergeCommunitySkins(
  officialCommunity: string[],
  ddstats: string[],
  officialNormal: string[],
): { merged: string[]; ddstatsOnly: string[] } {
  const seenLower = new Set(
    [...officialNormal, ...officialCommunity].map((name) => name.toLowerCase()),
  );
  const ddstatsOnly: string[] = [];
  for (const name of ddstats) {
    const key = name.toLowerCase();
    if (seenLower.has(key)) continue;
    seenLower.add(key);
    ddstatsOnly.push(name);
  }
  const merged = [...officialCommunity, ...ddstatsOnly].sort((a, b) =>
    a.localeCompare(b, "en", { sensitivity: "base" }),
  );
  return { merged, ddstatsOnly };
}

// ---------- 数据拉取 ----------
async function fetchChinaServers(): Promise<SnapshotCache> {
  const data = await fetchJsonRouted(SERVERS_URLS);
  const servers = isRecord(data) && Array.isArray(data.servers) ? data.servers : [];
  const official: ServerEntry[] = [];
  const community: ServerEntry[] = [];
  const skinCounts = new Map<string, number>();
  let countedPlayers = 0;
  for (const raw of servers) {
    if (!isRecord(raw) || raw.location !== "as:cn") continue;
    const info = isRecord(raw.info) ? raw.info : {};
    const clients = Array.isArray(info.clients) ? info.clients : [];
    const map = isRecord(info.map) ? info.map : {};
    const communityId = typeof raw.community === "string" ? raw.community : null;
    const entry: ServerEntry = {
      name: typeof info.name === "string" ? info.name : "（未命名服务器）",
      map: typeof map.name === "string" ? map.name : "",
      gameType: typeof info.game_type === "string" ? info.game_type : "",
      players: clients.length,
      maxPlayers: typeof info.max_clients === "number" ? info.max_clients : 0,
      passworded: info.passworded === true,
      communityId,
      address: pickAddress(raw.addresses),
    };
    if (communityId === "ddnet") official.push(entry);
    else community.push(entry);
    for (const client of clients) {
      if (!isRecord(client) || client.is_player === false) continue;
      const skin = isRecord(client.skin) ? client.skin : {};
      const skinName = typeof skin.name === "string" ? skin.name.trim() : "";
      if (!skinName) continue;
      countedPlayers += 1;
      skinCounts.set(skinName, (skinCounts.get(skinName) ?? 0) + 1);
    }
  }
  if (official.length + community.length === 0) throw new Error("服务器列表为空");
  const byPlayers = (a: ServerEntry, b: ServerEntry) =>
    b.players - a.players || a.name.localeCompare(b.name, "zh-Hans-CN");
  official.sort(byPlayers);
  community.sort(byPlayers);
  const popular = [...skinCounts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, POPULAR_LIMIT);
  const officialPlayers = official.reduce((sum, s) => sum + s.players, 0);
  const communityPlayers = community.reduce((sum, s) => sum + s.players, 0);
  return {
    fetchedAt: Date.now(),
    official,
    community,
    popular,
    totals: {
      players: officialPlayers + communityPlayers,
      officialPlayers,
      communityPlayers,
      officialServers: official.length,
      communityServers: community.length,
      countedPlayers,
    },
  };
}

async function fetchSkinCatalog(previous: CatalogCache | null): Promise<CatalogCache> {
  // 三家皮肤库各拉各的：一家不通就用它上次的缓存顶上，其余照常更新，不全盘失败。
  const [normalResult, communityResult, ddstatsResult] = await Promise.all([
    settle(fetchText(SKIN_LIST_URL)),
    settle(fetchText(COMMUNITY_SKIN_LIST_URL)),
    settle(fetchText(DDSTATS_URL)),
  ]);
  const normal =
    normalResult.value !== null ? parseSkinListing(normalResult.value) : (previous?.normal ?? []);
  const community =
    communityResult.value !== null
      ? parseSkinListing(communityResult.value)
      : (previous?.community ?? []);
  const ddstatsParsed =
    ddstatsResult.value !== null ? parseDdstatsListing(ddstatsResult.value) : [];
  const ddstats = ddstatsParsed.length > 0 ? ddstatsParsed : (previous?.ddstats ?? []);
  if (normal.length + community.length + ddstats.length === 0) {
    throw new Error("皮肤库三条线路都没拉到");
  }
  return { fetchedAt: Date.now(), normal, community, ddstats };
}

interface OnlineMatch {
  best: OnlinePresence | null;
  matches: number;
  similarName: string | null;
}

async function fetchOnlinePresenceMap(names: string[]): Promise<Map<string, OnlineMatch>> {
  const data = await fetchJsonRouted(SERVERS_URLS);
  const servers = isRecord(data) && Array.isArray(data.servers) ? data.servers : [];
  const wanted = new Set(names);
  const lowerToName = new Map(names.map((name) => [name.toLowerCase(), name]));
  const candidatesByName = new Map<string, { presence: OnlinePresence; score: number }[]>();
  const similarByName = new Map<string, string>();
  for (const raw of servers) {
    if (!isRecord(raw)) continue;
    const info = isRecord(raw.info) ? raw.info : {};
    const clients = Array.isArray(info.clients) ? info.clients : [];
    const map = isRecord(info.map) ? info.map : {};
    for (const client of clients) {
      if (!isRecord(client) || typeof client.name !== "string") continue;
      if (!wanted.has(client.name)) {
        const similarFor = lowerToName.get(client.name.toLowerCase());
        if (
          similarFor !== undefined &&
          similarFor !== client.name &&
          !similarByName.has(similarFor) &&
          client.is_player !== false
        ) {
          similarByName.set(similarFor, client.name);
        }
        continue;
      }
      const skin = isRecord(client.skin) ? client.skin : {};
      const presence: OnlinePresence = {
        serverName: typeof info.name === "string" ? info.name : "（未命名服务器）",
        map: typeof map.name === "string" ? map.name : "",
        gameType: typeof info.game_type === "string" ? info.game_type : "",
        players: clients.length,
        maxPlayers: typeof info.max_clients === "number" ? info.max_clients : 0,
        address: pickAddress(raw.addresses),
        location: typeof raw.location === "string" ? raw.location : "",
        communityId: typeof raw.community === "string" ? raw.community : null,
        isPlayer: client.is_player !== false,
        clan: typeof client.clan === "string" ? client.clan : "",
        skinName: typeof skin.name === "string" ? skin.name.trim() : "",
      };
      const score =
        (presence.isPlayer ? 4 : 0) +
        (presence.communityId === "ddnet" ? 2 : 0) +
        (presence.location === "as:cn" ? 1 : 0) +
        (presence.skinName ? 1 : 0);
      const list = candidatesByName.get(client.name) ?? [];
      list.push({ presence, score });
      candidatesByName.set(client.name, list);
    }
  }
  const result = new Map<string, OnlineMatch>();
  for (const name of names) {
    const candidates = candidatesByName.get(name) ?? [];
    candidates.sort((a, b) => b.score - a.score || b.presence.players - a.presence.players);
    result.set(name, {
      best: candidates[0]?.presence ?? null,
      matches: candidates.length,
      similarName: candidates.length === 0 ? (similarByName.get(name) ?? null) : null,
    });
  }
  return result;
}

type PlayerPointsResult = {
  points: NonNullable<Player["points"]>;
  partners: { name: string; finishes: number }[];
};

async function fetchOfficialPlayerPoints(name: string): Promise<PlayerPointsResult | null> {
  const data = JSON.parse(
    await fetchText(`${PLAYER_POINTS_URL}${encodeURIComponent(name)}`, 9_000),
  ) as unknown;
  if (!isRecord(data) || !isRecord(data.points)) return null;
  const points = data.points;
  if (typeof points.points !== "number") return null;
  let mapsFinished = 0;
  let mapsTotal = 0;
  if (isRecord(data.types)) {
    for (const typeInfo of Object.values(data.types)) {
      if (!isRecord(typeInfo) || !isRecord(typeInfo.maps)) continue;
      for (const mapInfo of Object.values(typeInfo.maps)) {
        mapsTotal += 1;
        if (isRecord(mapInfo) && typeof mapInfo.finishes === "number" && mapInfo.finishes > 0) {
          mapsFinished += 1;
        }
      }
    }
  }
  const favorite = isRecord(data.favorite_server) ? data.favorite_server : {};
  const lastFinishes = Array.isArray(data.last_finishes) ? data.last_finishes : [];
  const firstFinish = lastFinishes.find(isRecord);
  const partnersRaw = Array.isArray(data.favorite_partners) ? data.favorite_partners : [];
  const partners = partnersRaw
    .flatMap((item) =>
      isRecord(item) &&
      typeof item.name === "string" &&
      item.name &&
      item.name !== name &&
      typeof item.finishes === "number"
        ? [{ name: item.name, finishes: item.finishes }]
        : [],
    )
    .sort((a, b) => b.finishes - a.finishes);
  return {
    partners,
    points: {
      points: points.points,
      rank: typeof points.rank === "number" ? points.rank : null,
      totalPoints: typeof points.total === "number" ? points.total : 0,
      mapsFinished,
      mapsTotal,
      favoriteServer: typeof favorite.server === "string" && favorite.server ? favorite.server : null,
      lastFinish:
        firstFinish && typeof firstFinish.map === "string" && typeof firstFinish.timestamp === "number"
          ? {
              map: firstFinish.map,
              type: typeof firstFinish.type === "string" ? firstFinish.type : "",
              at: new Date(firstFinish.timestamp * 1000).toISOString(),
            }
          : null,
      hoursPastYear:
        typeof data.hours_played_past_365_days === "number" ? data.hours_played_past_365_days : null,
    },
  };
}

async function fetchDdstatsPlayerPoints(name: string): Promise<PlayerPointsResult | null> {
  const data = JSON.parse(
    await fetchText(`${DDSTATS_PLAYER_URL}${encodeURIComponent(name)}`, 9_000),
  ) as unknown;
  if (!isRecord(data) || !isRecord(data.profile)) return null;
  const profile = data.profile;
  if (typeof profile.points !== "number") return null;
  const pointsBlock = isRecord(data.points) ? data.points : {};
  const totalBlock = isRecord(pointsBlock.points) ? pointsBlock.points : {};
  const total = isRecord(totalBlock.Total) ? totalBlock.Total : {};
  const progress = Array.isArray(data.completion_progress) ? data.completion_progress : [];
  let mapsFinished = 0;
  let mapsTotal = 0;
  for (const entry of progress) {
    if (!isRecord(entry)) continue;
    if (typeof entry.maps_finished === "number") mapsFinished += entry.maps_finished;
    if (typeof entry.maps_total === "number") mapsTotal += entry.maps_total;
  }
  const recent = Array.isArray(data.recent_finishes) ? data.recent_finishes : [];
  const firstRecent = recent.find(isRecord);
  const recentMap =
    firstRecent && isRecord(firstRecent.map) ? firstRecent.map : null;
  const teammates = Array.isArray(data.favourite_teammates) ? data.favourite_teammates : [];
  const partners = teammates
    .flatMap((item) =>
      isRecord(item) &&
      typeof item.name === "string" &&
      item.name &&
      item.name !== name &&
      typeof item.ranks_together === "number"
        ? [{ name: item.name, finishes: item.ranks_together }]
        : [],
    )
    .sort((a, b) => b.finishes - a.finishes);
  return {
    partners,
    points: {
      points: profile.points,
      rank: typeof total.rank === "number" && total.rank > 0 ? total.rank : null,
      // ddstats 没有满分数据，0 表示未知，界面不显示这一行，不编数字。
      totalPoints: 0,
      mapsFinished,
      mapsTotal,
      favoriteServer: null,
      lastFinish:
        recentMap &&
        typeof recentMap.map === "string" &&
        typeof firstRecent?.timestamp === "string"
          ? {
              map: recentMap.map,
              type: typeof recentMap.server === "string" ? recentMap.server : "",
              at: new Date(firstRecent.timestamp).toISOString(),
            }
          : null,
      hoursPastYear: null,
    },
  };
}

async function fetchPlayerPoints(name: string): Promise<PlayerPointsResult | null> {
  // 官方先走，不通/没数据自动切 ddstats；两边都报错才算真失败。
  const official = await settle(fetchOfficialPlayerPoints(name));
  if (official.value !== null) return official.value;
  const backup = await settle(fetchDdstatsPlayerPoints(name));
  if (backup.value !== null) return backup.value;
  if (official.error !== null && backup.error !== null) {
    throw new Error(official.error);
  }
  return null;
}

function skinSourceOf(catalog: CatalogCache | null): (skinName: string) => SkinSource {
  const normalSet = new Set(catalog?.normal ?? []);
  const communitySet = new Set(
    catalog ? mergeCommunitySkins(catalog.community, catalog.ddstats, catalog.normal).merged : [],
  );
  return (skinName) =>
    normalSet.has(skinName) ? "normal" : communitySet.has(skinName) ? "community" : "unknown";
}

async function ensureCatalog(force: boolean, wait = true): Promise<CatalogCache | null> {
  const cached = readStore<CatalogCache | null>("catalog", null);
  if (!force && cached && Date.now() - cached.fetchedAt < 24 * 60 * 60_000) return cached;
  const refresh = (async (): Promise<CatalogCache | null> => {
    try {
      const fresh = await fetchSkinCatalog(cached);
      writeStore("catalog", fresh);
      return fresh;
    } catch {
      return cached;
    }
  })();
  if (wait) return refresh;
  // 不等模式（查玩家/好友状态用）：皮肤目录只是用来判断皮肤来源，
  // 三家列表页慢的时候绝不能拖住主页结果——有缓存先用缓存后台更新，
  // 没缓存最多等 5 秒，超时先按未知来源显示，目录拉到后下次刷新纠正。
  if (cached) {
    void refresh;
    return cached;
  }
  return Promise.race([
    refresh,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 5_000)),
  ]);
}

// 皮肤图存在性探测：<img> 加载不挑跨域，官方优先、ddstats 兜底，与空间版顺序一致。
const skinImageCache = new Map<string, string | null>(
  Object.entries(readStore<Record<string, string>>("skinImageUrls", {})),
);
function rememberSkinImage(cacheKey: string, url: string): void {
  skinImageCache.set(cacheKey, url);
  const stored = readStore<Record<string, string>>("skinImageUrls", {});
  stored[cacheKey] = url;
  const keys = Object.keys(stored);
  if (keys.length > 600) {
    for (const key of keys.slice(0, keys.length - 600)) delete stored[key];
  }
  writeStore("skinImageUrls", stored);
}
function probeImage(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    const img = new Image();
    const timer = setTimeout(() => resolve(false), 10_000);
    img.onload = () => {
      clearTimeout(timer);
      resolve(img.naturalWidth > 0);
    };
    img.onerror = () => {
      clearTimeout(timer);
      resolve(false);
    };
    img.src = url;
  });
}
async function resolveSkinImage(name: string, source: SkinSource): Promise<string | null> {
  const cacheKey = `${source}:${name}`;
  if (skinImageCache.has(cacheKey)) return skinImageCache.get(cacheKey) ?? null;
  if (/[/\\]/.test(name) || name === ".." || name === ".") return null;
  const encoded = encodeURIComponent(name);
  const urls: Record<string, string> = {
    normal: `https://skins.ddnet.org/skin/${encoded}.png`,
    community: `https://skins.ddnet.org/skin/community/${encoded}.png`,
    ddstats: `https://skins.ddstats.tw/${encoded}.png`,
  };
  const order =
    source === "community" ? ["community", "ddstats", "normal"] : ["normal", "community", "ddstats"];
  let found: string | null = null;
  for (const candidate of order) {
    const url = urls[candidate]!;
    if (await probeImage(url)) {
      found = url;
      break;
    }
  }
  // 只记成功的：失败可能是网络问题，下次打开再试，不把破图钉死。
  if (found !== null) rememberSkinImage(cacheKey, found);
  return found;
}

export const api = {
  async getOverview(args: { force?: boolean }): Promise<Overview> {
    const force = args.force ?? false;
    let snapshot = readStore<SnapshotCache | null>("snapshot", null);
    let error: string | null = null;
    const stale = force || !snapshot || Date.now() - snapshot.fetchedAt > 60_000;
    if (stale) {
      try {
        snapshot = await fetchChinaServers();
        writeStore("snapshot", snapshot);
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
    }
    const catalog = await ensureCatalog(false);
    const normalNames = catalog?.normal ?? [];
    const communityNames = catalog?.community ?? [];
    const ddstatsNames = catalog?.ddstats ?? [];
    const { merged, ddstatsOnly } = mergeCommunitySkins(communityNames, ddstatsNames, normalNames);
    const normalSet = new Set(normalNames);
    const communitySet = new Set(merged);
    syncWatchList();
    return {
      hasData: snapshot !== null,
      fetchedAt: snapshot ? new Date(snapshot.fetchedAt).toISOString() : null,
      catalogFetchedAt: catalog ? new Date(catalog.fetchedAt).toISOString() : null,
      totals: snapshot?.totals ?? null,
      official: snapshot?.official ?? [],
      community: snapshot?.community ?? [],
      popular: (snapshot?.popular ?? []).map((skin) => ({
        ...skin,
        source: normalSet.has(skin.name)
          ? ("normal" as const)
          : communitySet.has(skin.name)
            ? ("community" as const)
            : ("unknown" as const),
      })),
      communitySkins: merged,
      ddstatsSkins: ddstatsOnly,
      communityStats: {
        official: communityNames.length,
        ddstatsNew: ddstatsOnly.length,
        total: merged.length,
      },
      status: { error },
    };
  },

  async getSkinImages(args: {
    skins: { name: string; source: SkinSource }[];
  }): Promise<{ images: { name: string; url: string | null }[] }> {
    const unique = new Map<string, { name: string; source: SkinSource }>();
    for (const skin of args.skins) unique.set(`${skin.source}:${skin.name}`, skin);
    const entries = [...unique.values()];
    const images: { name: string; url: string | null }[] = [];
    for (let i = 0; i < entries.length; i += 8) {
      const batch = entries.slice(i, i + 8);
      images.push(
        ...(await Promise.all(
          batch.map(async (skin) => ({
            name: skin.name,
            url: await resolveSkinImage(skin.name, skin.source),
          })),
        )),
      );
    }
    return { images };
  },

  async refreshSnapshot(): Promise<{
    ok: boolean;
    fetchedAt: string | null;
    officialServers: number;
    communityServers: number;
    communitySkins: number;
    error: string | null;
  }> {
    const overview = await api.getOverview({ force: true });
    await ensureCatalog(true);
    return {
      ok: overview.hasData && overview.status.error === null,
      fetchedAt: overview.fetchedAt,
      officialServers: overview.official.length,
      communityServers: overview.community.length,
      communitySkins: overview.communityStats.total,
      error: overview.status.error,
    };
  },

  async listFavorites(_args?: Record<string, never>): Promise<Favorites> {
    const rows = readStore<FavRow[]>("favorites", []);
    return {
      servers: rows
        .filter((row) => row.kind === "server")
        .map((row) => ({ name: row.name, address: row.address ?? row.favKey, map: row.map ?? "" })),
      skins: rows
        .filter((row) => row.kind === "skin")
        .map((row) => ({ name: row.name, source: row.source ?? "unknown" })),
    };
  },

  async addFavorite(args: {
    kind: "server" | "skin";
    name: string;
    address?: string;
    map?: string;
    source?: SkinSource;
  }): Promise<{ ok: boolean }> {
    const rows = readStore<FavRow[]>("favorites", []);
    const favKey = args.kind === "server" ? args.address || args.name : args.name;
    if (!rows.some((row) => row.kind === args.kind && row.favKey === favKey)) {
      rows.push({
        kind: args.kind,
        favKey,
        name: args.name,
        address: args.kind === "server" ? (args.address ?? "") : null,
        map: args.kind === "server" ? (args.map ?? "") : null,
        source: args.kind === "skin" ? (args.source ?? "unknown") : null,
      });
      writeStore("favorites", rows);
    }
    syncWatchList();
    return { ok: true };
  },

  async removeFavorite(args: { kind: "server" | "skin"; key: string }): Promise<{ ok: boolean }> {
    const rows = readStore<FavRow[]>("favorites", []).filter(
      (row) => !(row.kind === args.kind && row.favKey === args.key),
    );
    writeStore("favorites", rows);
    syncWatchList();
    return { ok: true };
  },

  async getProfile(
    _args?: Record<string, never>,
  ): Promise<{ nickname: string | null; verified: boolean }> {
    const profile = readStore<ProfileRow | null>("profile", null);
    return {
      nickname: profile?.nickname ?? null,
      verified: profile?.verified ?? true,
    };
  },

  /** 登录状态：本地存了昵称就是已登录（老版记住的昵称升级后自动算登录）；
   * skipped = 未登录但点过「先逛逛」，不再每次打开都拦在登录页。 */
  async getAuthState(
    _args?: Record<string, never>,
  ): Promise<{ nickname: string | null; verified: boolean; skipped: boolean }> {
    const profile = readStore<ProfileRow | null>("profile", null);
    return {
      nickname: profile?.nickname ?? null,
      verified: profile?.verified ?? true,
      skipped: readStore<boolean>("loginSkipped", false),
    };
  },

  /** 登录前校验昵称：查分数接口（官方不通切 ddstats，与主页同一条路）。
   * found=false 且无 error = 接口通了但没这个人；error = 网络没查成，
   * 不能断定不存在。两种情况界面都允许仍绑定，只是如实标注。 */
  async checkNickname(args: {
    nickname: string;
  }): Promise<{ found: boolean; error: string | null }> {
    const result = await settle(fetchPlayerPoints(args.nickname));
    return { found: result.value !== null, error: result.error };
  },

  async setProfile(args: {
    nickname: string;
    verified?: boolean;
  }): Promise<{ ok: boolean; nickname: string }> {
    const previous = readStore<ProfileRow | null>("profile", null);
    const samePerson = previous?.nickname === args.nickname;
    writeStore("profile", {
      nickname: args.nickname,
      lastSkinName: samePerson ? (previous?.lastSkinName ?? null) : null,
      lastSkinSource: samePerson ? (previous?.lastSkinSource ?? null) : null,
      verified: args.verified ?? (samePerson ? (previous?.verified ?? true) : true),
    } satisfies ProfileRow);
    writeStore("loginSkipped", false);
    syncWatchList();
    return { ok: true, nickname: args.nickname };
  },

  /** 退出登录：只清绑定昵称，好友/收藏保留；留在 app 里，
   * 重新登录去「我的」右上角齿轮的设置页（不弹回首次登录页）。 */
  async logout(_args?: Record<string, never>): Promise<{ ok: boolean }> {
    try {
      window.localStorage.removeItem("ddnet-app:profile");
    } catch {
      // 存储不可用时静默
    }
    writeStore("loginSkipped", true);
    syncWatchList();
    return { ok: true };
  },

  async skipLogin(_args?: Record<string, never>): Promise<{ ok: boolean }> {
    writeStore("loginSkipped", true);
    return { ok: true };
  },

  async getPlayer(args: { name: string }): Promise<Player> {
    const [onlineResult, pointsResult, catalog] = await Promise.all([
      settle(withTimeout(fetchOnlinePresenceMap([args.name]), 10_000, "在线状态")),
      settle(fetchPlayerPoints(args.name)),
      ensureCatalog(false, false),
    ]);
    const cachedPlayer = readStore<Record<string, Player>>("playerFullCache", {})[args.name] ?? null;
    const onlineMatch = onlineResult.value?.get(args.name);
    const online = onlineMatch?.best ?? null;
    const sourceOf = skinSourceOf(catalog);
    const profile = readStore<ProfileRow | null>("profile", null);
    const isSavedPerson = profile?.nickname === args.name;
    let skin: Player["skin"];
    if (online && online.skinName) {
      skin = { name: online.skinName, source: sourceOf(online.skinName), origin: "online" };
      if (isSavedPerson && profile) {
        writeStore("profile", { ...profile, lastSkinName: skin.name, lastSkinSource: skin.source });
      }
    } else if (isSavedPerson && profile?.lastSkinName) {
      skin = {
        name: profile.lastSkinName,
        source: profile.lastSkinSource ?? sourceOf(profile.lastSkinName),
        origin: "lastSeen",
      };
    } else {
      skin = { name: "default", source: "normal", origin: "default" };
    }
    // 断网兜底：分数/伙伴拉不到就用上次存的，fetchedAt 保持旧时间，界面能看出是非实时。
    const usedCachedPoints = pointsResult.value === null && cachedPlayer?.points != null;
    const player: Player = {
      name: args.name,
      found: online !== null || pointsResult.value !== null || cachedPlayer?.found === true,
      online,
      onlineMatches: onlineMatch?.matches ?? 0,
      similarOnlineName: onlineMatch?.similarName ?? null,
      onlineError: onlineResult.error,
      points: pointsResult.value?.points ?? cachedPlayer?.points ?? null,
      pointsError: usedCachedPoints ? null : pointsResult.error,
      partners: pointsResult.value?.partners ?? cachedPlayer?.partners ?? [],
      skin,
      fetchedAt:
        usedCachedPoints && cachedPlayer ? cachedPlayer.fetchedAt : new Date().toISOString(),
    };
    if (pointsResult.value !== null) {
      const all = readStore<Record<string, Player>>("playerFullCache", {});
      all[args.name] = player;
      writeStore("playerFullCache", all);
    }
    return player;
  },

  async getSettings(_args?: Record<string, never>): Promise<AppSettings> {
    const settings = readSettings();
    // 通知栏「关闭提醒」关掉的是原生总开关：设置页如实显示两项都关，
    // 并写回本地，免得界面开着、实际不提醒。
    try {
      if (
        window.DDNetNative?.remindersEnabled &&
        !window.DDNetNative.remindersEnabled() &&
        (settings.friendAlerts || settings.vacancyAlerts)
      ) {
        settings.friendAlerts = false;
        settings.vacancyAlerts = false;
        writeStore("settings", settings);
      }
    } catch {
      // 原生桥不可用时按本地设置显示
    }
    return settings;
  },

  async updateSettings(args: Partial<AppSettings>): Promise<AppSettings> {
    const settings = { ...readSettings(), ...args };
    writeStore("settings", settings);
    syncWatchList();
    try {
      window.DDNetNative?.setReminderSettings?.(JSON.stringify(settings));
    } catch {
      // 浏览器调试环境没有原生桥，设置本身已存本地
    }
    return settings;
  },

  /** 清缓存：只清数据缓存（服务器快照/皮肤目录/玩家分数/线路测速/皮肤图地址），
   * 收藏、好友、登录、设置都不动。 */
  async clearCache(_args?: Record<string, never>): Promise<{ ok: boolean }> {
    for (const key of [
      "snapshot",
      "catalog",
      "playerCache",
      "playerFullCache",
      "routeLatency",
      "skinImageUrls",
    ]) {
      try {
        window.localStorage.removeItem(`ddnet-app:${key}`);
      } catch {
        // 存储不可用时静默
      }
    }
    skinImageCache.clear();
    return { ok: true };
  },

  /** 当前线路：四条 master 里上次测速最快的那条，没测过就如实说还没测。 */
  async getRouteInfo(
    _args?: Record<string, never>,
  ): Promise<{ host: string | null; ms: number | null }> {
    const latency = readStore<Record<string, number>>("routeLatency", {});
    let best: { host: string; ms: number } | null = null;
    for (const url of SERVERS_URLS) {
      const host = routeHost(url);
      const ms = latency[host];
      if (ms !== undefined && ms < 30_000 && (!best || ms < best.ms)) {
        best = { host, ms };
      }
    }
    return best ?? { host: null, ms: null };
  },

  async listFriends(_args?: Record<string, never>): Promise<{ names: string[] }> {
    return { names: readStore<string[]>("friends", []) };
  },

  async addFriend(args: {
    name: string;
  }): Promise<{ ok: boolean; added: boolean; reason: "duplicate" | "self" | "limit" | null; name: string }> {
    const profile = readStore<ProfileRow | null>("profile", null);
    if (profile?.nickname === args.name) {
      return { ok: false, added: false, reason: "self", name: args.name };
    }
    const friends = readStore<string[]>("friends", []);
    if (friends.includes(args.name)) {
      return { ok: true, added: false, reason: "duplicate", name: args.name };
    }
    if (friends.length >= FRIEND_LIMIT) {
      return { ok: false, added: false, reason: "limit", name: args.name };
    }
    friends.push(args.name);
    writeStore("friends", friends);
    syncWatchList();
    return { ok: true, added: true, reason: null, name: args.name };
  },

  async removeFriend(args: { name: string }): Promise<{ ok: boolean }> {
    writeStore(
      "friends",
      readStore<string[]>("friends", []).filter((name) => name !== args.name),
    );
    syncWatchList();
    return { ok: true };
  },

  async getFriendsStatus(args: { names: string[] }): Promise<{
    onlineError: string | null;
    fetchedAt: string;
    friends: FriendStatus[];
  }> {
    const names = [...new Set(args.names)];
    const [onlineResult, catalog] = await Promise.all([
      settle(withTimeout(fetchOnlinePresenceMap(names), 10_000, "好友在线状态")),
      ensureCatalog(false, false),
    ]);
    const sourceOf = skinSourceOf(catalog);
    const cache = readStore<Record<string, PlayerCacheRow>>("playerCache", {});
    const now = Date.now();
    const staleNames = names.filter((name) => {
      const fetchedAt = cache[name]?.pointsFetchedAt;
      return !fetchedAt || now - fetchedAt > FRIEND_POINTS_MAX_AGE_MS;
    });
    for (let i = 0; i < staleNames.length; i += 6) {
      const batch = staleNames.slice(i, i + 6);
      await Promise.all(
        batch.map(async (name) => {
          const result = await settle(fetchPlayerPoints(name));
          if (result.error !== null) return;
          const points = result.value?.points ?? null;
          cache[name] = {
            ...(cache[name] ?? { lastSkinName: null, lastSkinSource: null }),
            points: points?.points ?? null,
            rank: points?.rank ?? null,
            pointsFetchedAt: Date.now(),
          };
        }),
      );
    }
    const friends: FriendStatus[] = names.map((name) => {
      const online = onlineResult.value?.get(name)?.best ?? null;
      const row = cache[name];
      let skin: FriendStatus["skin"];
      if (online && online.skinName) {
        skin = { name: online.skinName, source: sourceOf(online.skinName), origin: "online" };
        cache[name] = {
          ...(row ?? { points: null, rank: null, pointsFetchedAt: null }),
          lastSkinName: skin.name,
          lastSkinSource: skin.source,
        };
      } else if (row?.lastSkinName) {
        skin = {
          name: row.lastSkinName,
          source: row.lastSkinSource ?? sourceOf(row.lastSkinName),
          origin: "lastSeen",
        };
      } else {
        skin = { name: "default", source: "normal", origin: "default" };
      }
      return {
        name,
        online,
        skin,
        points: row?.points ?? null,
        rank: row?.rank ?? null,
        found: online !== null || (row?.points ?? null) !== null,
      };
    });
    writeStore("playerCache", cache);
    return {
      onlineError: onlineResult.error,
      fetchedAt: new Date().toISOString(),
      friends,
    };
  },
};
