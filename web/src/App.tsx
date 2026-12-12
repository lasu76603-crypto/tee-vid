import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, type ApiResponse } from "./api";
import {
  CURRENT_VERSION_NAME,
  checkForUpdate,
  dismissUpdate,
  markNotified,
  storedUpdateState,
  wasNotifiedOrDismissed,
  parseDownloadEvent,
  downloadPercent,
  formatBytes,
  type UpdateDownloadState,
  type UpdateState,
} from "./update";
import {
  NAV_DRAG_THRESHOLD_PX,
  NAV_TAP_CANCEL_PX,
  SKIN_DRAG_FOLLOW,
  SKIN_RELEASE_VELOCITY_SCALE,
  SKIN_SPRING_DAMPING,
  SKIN_SPRING_STIFFNESS,
  clamp,
  navCapsuleTransform,
  navDragPos,
  navHighlight,
  navReleaseTarget,
  navReleaseVelocity,
  navSpringSettled,
  navSpringStep,
  rubberBand,
  sampleVelocity,
} from "./nav-physics";
import { backStack, decideRootBack } from "./back-nav";

// App 版垫片：空间版这两个组件由 SDK 提供，这里用等效的本地实现。
function SafeAreaTopScrim() {
  return <div aria-hidden="true" style={{ height: "env(safe-area-inset-top, 0px)" }} />;
}
function RefreshStatusLine(props: {
  status: { error: string | null };
  className?: string;
  text: { failed: string; [key: string]: string };
  [key: string]: unknown;
}) {
  if (!props.status.error) return null;
  return <span className={props.className}>{props.text.failed}</span>;
}

type Overview = ApiResponse<typeof api, "getOverview">;
type ServerEntry = Overview["official"][number];
type PopularSkin = Overview["popular"][number];
type SkinSource = PopularSkin["source"];
type Favorites = ApiResponse<typeof api, "listFavorites">;
type Tab = "servers" | "skins" | "favorites" | "profile";
type Player = ApiResponse<typeof api, "getPlayer">;
type FriendStatus = ApiResponse<typeof api, "getFriendsStatus">["friends"][number];
type ServerKind = "official" | "community";

interface DetailItem {
  name: string;
  source: SkinSource;
  note?: string;
}

interface Toast {
  id: number;
  text: string;
  kind: "success" | "error" | "info";
  undo?: () => void;
}

const SKIN_BASE = "https://skins.ddnet.org/skin/";
const DDSTATS_SKIN_BASE = "https://skins.ddstats.tw/";
const COMMUNITY_PAGE_SIZE = 48;
const TAB_STORAGE_KEY = "ddnet-xinban-tab";

function skinUrl(name: string, source: "normal" | "community"): string {
  return `${SKIN_BASE}${source === "community" ? "community/" : ""}${encodeURIComponent(name)}.png`;
}

function ddstatsSkinUrl(name: string): string {
  return `${DDSTATS_SKIN_BASE}${encodeURIComponent(name)}.png`;
}

/** 下载兜底顺序与服务端取图一致：已知来源在前，同名优先官方库，ddstats 补独有皮肤。 */
function skinCandidates(name: string, source: SkinSource): string[] {
  if (source === "community")
    return [skinUrl(name, "community"), ddstatsSkinUrl(name), skinUrl(name, "normal")];
  return [skinUrl(name, "normal"), skinUrl(name, "community"), ddstatsSkinUrl(name)];
}

function useDebounced(value: string, delayMs: number): string {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

const TAB_ORDER: Tab[] = ["servers", "skins", "favorites", "profile"];

/**
 * iOS 式流体交互：pos 以「标签」为单位，同一 pos 同时驱动页面轨道、
 * 底部导航胶囊和图标/文字高亮。换功能区只靠拖动/点按底部导航，
 * 拖动必须按住胶囊本身（动画中途也能抓），按别处拖不动、点按照常。
 * 手感物理在 nav-physics.ts：界内 1:1 跟手（旧 0.88 系数越拖越滞后，
 * 真机录屏已证），越界橡皮筋，松手弹簧继承 85% 速度吸附，
 * 胶囊只平移不变形，高亮收窄 falloff 不互相盖住。
 */
interface PagerPhysics {
  pos: number;
  vel: number;
  target: number;
  raf: number;
  last: number;
}

/** 导航文字颜色插值：--dim #9aa7cc -> --accent #ffd23f，按胶囊距离渐变。 */
function navColor(t: number): string {
  const from = [154, 167, 204];
  const to = [255, 210, 63];
  const [r = 0, g = 0, b = 0] = from.map((v, i) => Math.round(v + ((to[i] ?? v) - v) * t));
  return `rgb(${r}, ${g}, ${b})`;
}

interface GestureState {
  pointerId: number;
  startX: number;
  startY: number;
  startPos: number;
  grabOffset: number; // 导航拖动：手指位置（标签单位）与胶囊 pos 的差，抓住不跳
  width: number; // 导航单格宽（px）
  rectLeft: number; // 导航按下时缓存的左边缘，拖动中不再读布局（getBoundingClientRect 每帧强制重排）
  decided: boolean;
  dragging: boolean;
  pausedVel: number | null; // 抓住运动中的弹簧时保存的速度，未拖动松手则恢复
  samples: { t: number; pos: number }[];
}

/** 按在胶囊以外（其他按钮）的一次按下：不拖页，只记移动量，拖过阈值就取消这次点按。 */
interface NavTapPress {
  pointerId: number;
  startX: number;
  startY: number;
  moved: boolean; // 已移动超过阈值：松手不许误触发按钮 click 切换
}


/**
 * 把 DDNet 皮肤精灵图（256x128，HD 为等比放大）合成为完整的 Tee 形象，
 * 带待机弹跳（squash & stretch）、影子缩放和周期眨眼（眼部压扁重绘）。
 * url 来自服务端缓存（getSkinImages）：undefined 还在加载，null 是没找到。
 */
const TeeSkin = memo(function TeeSkin({
  name,
  url,
  hero = false,
  bare = false,
  className = "",
}: {
  name: string;
  url: string | null | undefined;
  hero?: boolean;
  /** bare：不要深蓝底框，小人直接站在卡片的星空底纹上（个人主页用）。 */
  bare?: boolean;
  className?: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  // 只有视口内（或临近视口）的 Tee 才弹跳/眨眼。五页常驻轨道里有 72 个
  // Tee，若全部无限动画 + 眨眼定时器，看不见的页面也在烧帧——这是卡顿主因。
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) setVisible(entry.isIntersecting);
      },
      { rootMargin: "96px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const draw = useCallback((blink: boolean) => {
    const img = imgRef.current;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!img || !canvas || !ctx) return;
    const k = img.naturalWidth / 256;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    const part = (
      sx: number, sy: number, sw: number, sh: number,
      dx: number, dy: number, dw: number, dh: number,
      flip = false,
    ) => {
      ctx.save();
      if (flip) {
        ctx.translate((dx + dw) * 3, 0);
        ctx.scale(-1, 1);
        ctx.drawImage(img, sx * k, sy * k, sw * k, sh * k, 0, dy * 3, dw * 3, dh * 3);
      } else {
        ctx.drawImage(img, sx * k, sy * k, sw * k, sh * k, dx * 3, dy * 3, dw * 3, dh * 3);
      }
      ctx.restore();
    };
    part(192, 64, 64, 32, 8, 32, 64, 30); // 后脚描边
    part(96, 0, 96, 96, 16, 0, 64, 64); // 身体描边
    part(192, 32, 64, 32, 8, 32, 64, 30); // 后脚
    part(0, 0, 96, 96, 16, 0, 64, 64); // 身体
    part(192, 64, 64, 32, 24, 34, 64, 30); // 前脚描边
    part(192, 32, 64, 32, 24, 34, 64, 30); // 前脚
    // 眨眼：眼高从 26 压到 4，垂直居中，看起来像闭眼一瞬
    const eyeH = blink ? 4 : 26;
    const eyeY = 18 + (26 - eyeH) / 2;
    part(64, 96, 32, 32, 38, eyeY, 26, eyeH); // 左眼
    part(64, 96, 32, 32, 47, eyeY, 26, eyeH, true); // 右眼（镜像）
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (url === undefined) {
      setState("loading");
      return;
    }
    if (url === null) {
      setState("failed");
      return;
    }
    setState("loading");
    const img = new Image();
    img.decoding = "async";
    img.onload = () => {
      if (cancelled) return;
      imgRef.current = img;
      draw(false);
      setState("ready");
    };
    img.onerror = () => {
      if (!cancelled) setState("failed");
    };
    img.src = url;
    return () => {
      cancelled = true;
    };
  }, [url, draw]);

  // 眨眼节奏按名字错开，避免一排 Tee 同时眨眼；视口外不跑定时器、不重绘画布
  useEffect(() => {
    if (state !== "ready" || !visible || prefersReducedMotion()) return;
    let hash = 0;
    for (const ch of name) hash = (hash * 31 + ch.charCodeAt(0)) % 997;
    let blinkTimer: ReturnType<typeof setTimeout> | undefined;
    const interval = setInterval(
      () => {
        draw(true);
        blinkTimer = setTimeout(() => draw(false), 140);
      },
      2600 + (hash % 1600),
    );
    return () => {
      clearInterval(interval);
      if (blinkTimer) clearTimeout(blinkTimer);
    };
  }, [state, name, draw, visible]);

  if (state === "failed") {
    return (
      <div
        className={`flex aspect-[3/2] w-full items-center justify-center text-3xl font-black ${bare ? "" : "rounded-xl"} ${className}`}
        style={{
          background: bare ? "transparent" : "var(--tee-backdrop)",
          color: "var(--dim)",
        }}
        role="img"
        aria-label={`皮肤 ${name} 预览加载失败`}
      >
        {name.slice(0, 1).toUpperCase() || "?"}
      </div>
    );
  }
  const animating = state === "ready" && visible;
  return (
    <div
      ref={rootRef}
      className={`relative aspect-[3/2] w-full ${bare ? "" : "overflow-hidden rounded-xl"} ${className}`}
      style={{ background: bare ? "transparent" : "var(--tee-backdrop)" }}
    >
      {state === "ready" && (
        <span
          className={animating ? `tee-shadow ${hero ? "tee-shadow-hero" : ""}` : "tee-shadow-static"}
          aria-hidden="true"
        />
      )}
      <div className={`h-full w-full ${animating ? `tee-idle ${hero ? "tee-idle-hero" : ""}` : ""}`}>
        <canvas
          ref={canvasRef}
          width={288}
          height={192}
          className="h-full w-full transition-opacity duration-300"
          style={{ opacity: state === "ready" ? 1 : 0 }}
          role="img"
          aria-label={`皮肤 ${name} 预览`}
        />
      </div>
      {state === "loading" && (
        <div className="absolute inset-0 flex items-center justify-center">
          <span
            className="h-9 w-9 animate-pulse rounded-full"
            style={{ background: "var(--border)" }}
          />
        </div>
      )}
    </div>
  );
});

/** 批量向服务端要皮肤预览图（服务端抓取并缓存），返回 名字 -> 图片地址。 */
function useSkinImages(
  skins: { name: string; source: SkinSource }[],
  enabled: boolean,
): Map<string, string | null> {
  const key = skins.map((skin) => `${skin.source}:${skin.name}`).join("|");
  const query = useQuery({
    queryKey: ["skin-images", key],
    queryFn: () => api.getSkinImages({ skins }),
    enabled: enabled && skins.length > 0,
    staleTime: Infinity,
  });
  return useMemo(() => {
    const map = new Map<string, string | null>();
    for (const image of query.data?.images ?? []) {
      map.set(image.name, image.url);
    }
    return map;
  }, [query.data]);
}

function Icon({ path, className = "h-5 w-5" }: { path: string; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
      focusable={false}
    >
      <path d={path} />
    </svg>
  );
}

const ICONS = {
  refresh: "M21 12a9 9 0 1 1-2.64-6.36M21 3v6h-6",
  search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM21 21l-4.3-4.3",
  copy: "M16 8h2a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2v-2M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2",
  check: "M4 12.5l5 5L20 6.5",
  lock: "M6 11h12v10H6zM9 11V7a3 3 0 0 1 6 0v4",
  download: "M12 3v12m0 0l-4.5-4.5M12 15l4.5-4.5M4 20h16",
  close: "M5 5l14 14M19 5L5 19",
  server: "M4 5h16v6H4zM4 13h16v6H4zM7.5 8h.01M7.5 16h.01",
  flame:
    "M12 3c.8 2.6-.6 4.2-1.8 5.6C9 10.1 8 11.4 8 13.5a4.5 4.5 0 0 0 9 0c0-1.6-.7-2.8-1.6-4.1-.5 1-1.2 1.7-2.2 2.1.4-2.7-.2-5.7-1.2-8.5z",
  grid: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z",
  star: "M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.7l5.9-.9z",
  chevron: "M6 9l6 6 6-6",
  chevronLeft: "M15 5l-7 7 7 7",
  chevronRight: "M9 5l7 7-7 7",
  map: "M9 4L3 6v14l6-2 6 2 6-2V4l-6 2-6-2zM9 4v14M15 6v14",
  user: "M12 11.5a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM5 20.5c1.4-3.4 4-5 7-5s5.6 1.6 7 5",
  users:
    "M9 11.5a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM3.5 19.5c.8-2.9 2.9-4.5 5.5-4.5s4.7 1.6 5.5 4.5M16 5.2a3.5 3.5 0 0 1 0 6.6M17.8 15.3c1.7.6 3 2 3.7 4.2",
  plus: "M12 5v14M5 12h14",
  gear: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06A1.7 1.7 0 0 0 15 19.4a1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 9 19.4a1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.51 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.4 9c.24.6.86 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1z",
  bell: "M18 9a6 6 0 1 0-12 0c0 6-2.5 7-2.5 7h17S18 15 18 9zM10.3 20a2 2 0 0 0 3.4 0",
  trophy: "M8 4h8v5a4 4 0 0 1-8 0zM8 5H5a3 3 0 0 0 3 4M16 5h3a3 3 0 0 1-3 4M12 13v3M8.5 20h7M12 16c-1.8 0-3 1.6-3 4h6c0-2.4-1.2-4-3-4z",
};

/** 数字滚动到新值，涨绿跌红短暂闪烁。 */
function AnimatedNumber({
  value,
  className = "",
  style,
}: {
  value: number;
  className?: string;
  style?: React.CSSProperties;
}) {
  const [flash, setFlash] = useState<"up" | "down" | null>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const prevRef = useRef(value);
  // 渲染文本固定为初值，之后全靠 effect 写 DOM，避免重渲染把滚动中的数字打回终值
  const initialRef = useRef(value);
  const rafRef = useRef<number>(0);

  // 滚动数字直接写 DOM 文本，不走 setState：刷新时几十行人数同时滚动，
  // 若每帧 setState 会触发几十个组件重渲染，正是刷新瞬间卡顿的来源。
  useEffect(() => {
    const from = prevRef.current;
    if (from === value) return;
    prevRef.current = value;
    setFlash(value > from ? "up" : "down");
    const flashTimer = setTimeout(() => setFlash(null), 1400);
    const write = (next: number) => {
      if (textRef.current) textRef.current.textContent = String(next);
    };
    if (prefersReducedMotion()) {
      write(value);
      return () => clearTimeout(flashTimer);
    }
    // 起点用首帧的 rAF 时间戳、进度钳在 0..1：若用 performance.now() 起算，
    // 帧时间戳与时钟一旦不一致（后台节流/虚拟时间），t 会变负数把数字滚飞。
    let start: number | null = null;
    const duration = 650;
    const tick = (nowMs: number) => {
      if (start === null) start = nowMs;
      const t = clamp((nowMs - start) / duration, 0, 1);
      const eased = 1 - Math.pow(1 - t, 3);
      write(Math.round(from + (value - from) * eased));
      if (t < 1) rafRef.current = requestAnimationFrame(tick);
    };
    cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(tick);
    return () => {
      clearTimeout(flashTimer);
      cancelAnimationFrame(rafRef.current);
    };
  }, [value]);

  return (
    <span
      ref={textRef}
      className={`num transition-colors duration-500 ${className}`}
      style={{
        ...style,
        color:
          flash === "up"
            ? "var(--grass)"
            : flash === "down"
              ? "#ff6b6b"
              : style?.color,
      }}
    >
      {initialRef.current}
    </span>
  );
}

/** 搜索词高亮（大小写不敏感）。 */
function Highlight({ text, query }: { text: string; query: string }) {
  const q = query.trim();
  if (!q) return <>{text}</>;
  const lower = text.toLowerCase();
  const needle = q.toLowerCase();
  const parts: React.ReactNode[] = [];
  let index = 0;
  let key = 0;
  for (;;) {
    const found = lower.indexOf(needle, index);
    if (found === -1) {
      parts.push(text.slice(index));
      break;
    }
    if (found > index) parts.push(text.slice(index, found));
    parts.push(
      <mark key={key++} className="search-hit">
        {text.slice(found, found + needle.length)}
      </mark>,
    );
    index = found + needle.length;
  }
  return <>{parts}</>;
}

function StarButton({
  active,
  label,
  onToggle,
  className = "",
}: {
  active: boolean;
  label: string;
  onToggle: () => void;
  className?: string;
}) {
  const [popping, setPopping] = useState(false);
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={active}
      className={`pressable flex h-[44px] w-[44px] min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-full ${className}`}
      style={{
        background: active ? "rgba(255, 210, 63, 0.18)" : "var(--surface-2)",
        border: `2px solid ${active ? "var(--accent)" : "var(--border)"}`,
        color: active ? "var(--accent)" : "var(--dim)",
      }}
      onClick={(event) => {
        event.stopPropagation();
        setPopping(true);
        setTimeout(() => setPopping(false), 400);
        onToggle();
      }}
    >
      <span className={popping ? "star-pop inline-flex" : "inline-flex"}>
        <svg
          viewBox="0 0 24 24"
          fill={active ? "currentColor" : "none"}
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="h-5 w-5"
          aria-hidden="true"
        >
          <path d={ICONS.star} />
        </svg>
      </span>
    </button>
  );
}

function formatFetchedAt(iso: string | null, now: number): string {
  if (!iso) return "暂无数据";
  const time = new Date(iso).getTime();
  const diffMs = now - time;
  const clock = new Date(iso).toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  if (diffMs < 45_000) return `刚刚更新 · ${clock}`;
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 60) return `${minutes} 分钟前更新 · ${clock}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前更新 · ${clock}`;
  return `${new Date(iso).toLocaleDateString("zh-CN")} ${clock} 更新`;
}

function sourceLabel(source: SkinSource): string {
  return source === "normal" ? "官方皮肤" : source === "community" ? "社区皮肤" : "自制皮肤";
}

async function writeClipboard(text: string): Promise<boolean> {
  if (window.DDNetNative) return window.DDNetNative.copyText(text);
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      const ok = document.execCommand("copy");
      textarea.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

export function App() {
  const queryClient = useQueryClient();
  const [tab, setTabState] = useState<Tab>(() => {
    try {
      // 已登录（本地存了昵称，老版记住的也算）：打开直接进我的主页。
      const profile = JSON.parse(
        window.localStorage.getItem("ddnet-app:profile") ?? "null",
      ) as { nickname?: string } | null;
      if (profile?.nickname) return "profile";
      const saved = window.localStorage.getItem(TAB_STORAGE_KEY);
      // 老版热门/社区两个皮肤页已合并，存的旧标签落到合并后的皮肤页。
      if (saved === "popular" || saved === "community" || saved === "skins") {
        return "skins";
      }
      return saved === "favorites" || saved === "profile" ? saved : "servers";
    } catch {
      return "servers";
    }
  });
  const [serverKind, setServerKind] = useState<ServerKind>("official");
  const [serverQuery, setServerQuery] = useState("");
  const debouncedServerQuery = useDebounced(serverQuery, 150);
  const [onlyOccupied, setOnlyOccupied] = useState(true);
  const [sortBy, setSortBy] = useState<"players" | "name">("players");
  const [mapFilter, setMapFilter] = useState<string | null>(null);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [skinQuery, setSkinQuery] = useState("");
  const debouncedSkinQuery = useDebounced(skinQuery, 150);
  const [communityVisible, setCommunityVisible] = useState(COMMUNITY_PAGE_SIZE);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [detail, setDetail] = useState<{ items: DetailItem[]; index: number } | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialView, setSettingsInitialView] = useState<"main" | "update">("main");
  const [updateInfo, setUpdateInfo] = useState<UpdateState | null>(null);
  const [updateBannerDismissed, setUpdateBannerDismissed] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [lastRefreshAt, setLastRefreshAt] = useState<Date | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const tabRef = useRef<Tab>(tab);
  const toastId = useRef(0);


  const showToast = useCallback(
    (text: string, kind: Toast["kind"] = "success", undo?: () => void) => {
      const id = ++toastId.current;
      setToasts((current) => [...current.slice(-2), { id, text, kind, undo }]);
      setTimeout(
        () => setToasts((current) => current.filter((toast) => toast.id !== id)),
        undo ? 5000 : 2600,
      );
    },
    [],
  );

  // 打开 app 查新版（6 小时内查过不重复拉）；有新版且没推过就弹横幅+发通知，只推一次。
  useEffect(() => {
    const openUpdate = () => {
      setSettingsInitialView("update");
      setSettingsOpen(true);
    };
    if (window.location.hash === "#update") openUpdate();
    window.addEventListener("ddnet-open-update", openUpdate);
    let alertsOn = true;
    try {
      const stored = JSON.parse(window.localStorage.getItem("ddnet-app:settings") ?? "{}");
      alertsOn = stored.updateAlerts !== false;
    } catch {
      alertsOn = true;
    }
    if (alertsOn) {
      checkForUpdate(false)
        .then((state) => {
          setUpdateInfo(state);
          const latest = state.latest;
          if (state.hasUpdate && latest && !wasNotifiedOrDismissed(latest.versionCode)) {
            markNotified(latest.versionCode);
            try {
              window.DDNetNative?.showUpdateNotification?.(
                `TeeVid 有新版 ${latest.versionName}`,
                latest.notes || "点开看看更新内容",
                latest.versionCode,
              );
            } catch {
              // 原生桥不可用时只靠横幅提醒
            }
          }
        })
        .catch(() => {
          // 查不到清单静默，不打扰
        });
    } else {
      setUpdateInfo(storedUpdateState());
    }
    return () => window.removeEventListener("ddnet-open-update", openUpdate);
  }, []);

  // ---- 流体分页引擎：pos 同时驱动页面轨道 / 导航胶囊 / 图标插值 ----
  const initialIndex = useRef(TAB_ORDER.indexOf(tab)).current;
  const physics = useRef<PagerPhysics>({
    pos: initialIndex,
    vel: 0,
    target: initialIndex,
    raf: 0,
    last: 0,
  });
  const trackRef = useRef<HTMLDivElement>(null);
  const capsuleRef = useRef<HTMLSpanElement>(null);
  const navInnerRef = useRef<HTMLDivElement>(null);
  const navItemRefs = useRef<(HTMLSpanElement | null)[]>([]);
  const navButtonRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const gestureRef = useRef<GestureState | null>(null); // 按住胶囊的拖拽
  const navTapRef = useRef<NavTapPress | null>(null); // 按在胶囊以外的按下（只防拖动误触点按）
  const suppressClickAt = useRef(0);
  const panelRefs = useRef<(HTMLDivElement | null)[]>([]);
  const panelRefCallbacks = useRef(
    TAB_ORDER.map((_, i) => (el: HTMLDivElement | null) => {
      panelRefs.current[i] = el;
    }),
  ).current;
  // -1 = 运动中（四页都可见，滑动时邻页要露出来）；>=0 = 已落定在该页，
  // 其余三页 visibility:hidden，浏览器完全跳过它们的绘制与动画。
  const panelVisibilityMode = useRef(-2);
  const navRenderCache = useRef<number[]>([]);

  const renderPos = useCallback((pos: number) => {
    if (trackRef.current) {
      trackRef.current.style.transform = `translateX(${-pos * 100}%)`;
    }
    if (capsuleRef.current) {
      capsuleRef.current.style.transform = navCapsuleTransform(pos);
    }
    const rounded = Math.round(pos);
    const mode = Math.abs(pos - rounded) < 0.001 ? rounded : -1;
    if (mode !== panelVisibilityMode.current) {
      panelVisibilityMode.current = mode;
      for (let i = 0; i < TAB_ORDER.length; i++) {
        const panel = panelRefs.current[i];
        if (panel) panel.style.visibility = mode === -1 || mode === i ? "visible" : "hidden";
      }
    }
    for (let i = 0; i < TAB_ORDER.length; i++) {
      const t = navHighlight(pos, i);
      // 插值没变（远离胶囊的标签）就不写样式，避免每帧无谓的样式失效；
      // 颜色写入会触发绘制，只在 t 真正变化时写。
      if (Math.abs((navRenderCache.current[i] ?? -1) - t) < 0.004) continue;
      navRenderCache.current[i] = t;
      const item = navItemRefs.current[i];
      if (item) {
        item.style.transform = `translateY(${-0.5 * t}px) scale(${0.98 + 0.04 * t})`;
        item.style.opacity = String(0.82 + 0.18 * t);
      }
      const button = navButtonRefs.current[i];
      if (button) button.style.color = navColor(t);
    }
  }, []);

  const stopSpring = useCallback(() => {
    const state = physics.current;
    if (state.raf) cancelAnimationFrame(state.raf);
    state.raf = 0;
  }, []);

  /** 弹簧吸附到目标标签，继承当前/手指速度；运动中改目标只换 target，不跳回。 */
  const springTo = useCallback(
    (target: number, velocity: number) => {
      const state = physics.current;
      state.target = target;
      state.vel = clamp(velocity, -8, 8);
      if (prefersReducedMotion()) {
        stopSpring();
        state.pos = target;
        state.vel = 0;
        renderPos(target);
        return;
      }
      if (state.raf) return; // 已在运动：target/vel 已更新，即完成 retarget
      state.last = performance.now();
      if (trackRef.current) trackRef.current.style.willChange = "transform";
      if (capsuleRef.current) capsuleRef.current.style.willChange = "transform";
      const step = (now: number) => {
        const frameDt = clamp((now - state.last) / 1000, 0, 1 / 30);
        state.last = now;
        navSpringStep(state, state.target, frameDt);
        if (navSpringSettled(state, state.target)) {
          state.pos = state.target;
          state.vel = 0;
          state.raf = 0;
          renderPos(state.pos);
          if (trackRef.current) trackRef.current.style.willChange = "";
          if (capsuleRef.current) capsuleRef.current.style.willChange = "";
          return;
        }
        renderPos(state.pos);
        state.raf = requestAnimationFrame(step);
      };
      state.raf = requestAnimationFrame(step);
    },
    [renderPos, stopSpring],
  );

  const commitTab = useCallback((index: number) => {
    const next = TAB_ORDER[clamp(index, 0, TAB_ORDER.length - 1)] ?? "servers";
    tabRef.current = next;
    try {
      window.localStorage.setItem(TAB_STORAGE_KEY, next);
    } catch {
      // 隐私模式下存不了，不影响使用
    }
    setTabState(next);
  }, []);

  /** 点按切换：与拖动共用同一弹簧，动画中途点别的标签从当前 pos/vel 改向。 */
  const setTab = useCallback(
    (next: Tab) => {
      const index = TAB_ORDER.indexOf(next);
      commitTab(index);
      springTo(index, physics.current.vel);
    },
    [commitTab, springTo],
  );

  useLayoutEffect(() => {
    renderPos(physics.current.pos);
  }, [renderPos]);

  useEffect(() => stopSpring, [stopSpring]);

  const finishDrag = useCallback(
    (gesture: GestureState, suppressClick: boolean) => {
      const state = physics.current;
      const fingerVelocity = sampleVelocity(gesture.samples, performance.now());
      const target = navReleaseTarget(state.pos, fingerVelocity, TAB_ORDER.length - 1);
      commitTab(target);
      springTo(target, navReleaseVelocity(fingerVelocity));
      if (suppressClick) suppressClickAt.current = Date.now();
    },
    [commitTab, springTo],
  );

  // 拖拽（或胶囊外拖动取消点按）松手后紧跟的 click 不许再触发按钮切换
  const suppressClickAfterDrag = useCallback((event: React.MouseEvent) => {
    if (Date.now() - suppressClickAt.current < 400) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, []);

  // 导航按下分两种（用户确认）：手指落在黄色胶囊当前占的那一格里才算抓住
  // 胶囊，能拖；落在别处只是普通按下，拖不动、也不暂停正在跑的弹簧，
  // 没拖动松手就是点按，交给按钮 click 走同一弹簧切换。
  // 命中按 pos 的当前视觉位置算：动画中途胶囊滑到哪，抓住哪儿都能拖。
  const onNavPointerDown = useCallback(
    (event: React.PointerEvent) => {
      if (gestureRef.current || navTapRef.current) return;
      if (event.pointerType === "mouse" && event.button !== 0) return;
      const rect = navInnerRef.current?.getBoundingClientRect();
      if (!rect || rect.width === 0) return;
      const state = physics.current;
      const cellWidth = rect.width / TAB_ORDER.length;
      const fingerUnits = (event.clientX - rect.left) / cellWidth;
      const onCapsule = fingerUnits >= state.pos && fingerUnits < state.pos + 1;
      if (!onCapsule) {
        navTapRef.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          moved: false,
        };
        return;
      }
      let pausedVel: number | null = null;
      if (state.raf) {
        pausedVel = state.vel;
        stopSpring();
      }
      gestureRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startPos: state.pos,
        grabOffset: fingerUnits - state.pos,
        width: cellWidth,
        rectLeft: rect.left,
        decided: false,
        dragging: false,
        pausedVel,
        samples: [{ t: performance.now(), pos: state.pos }],
      };
    },
    [stopSpring],
  );

  const onNavPointerMove = useCallback(
    (event: React.PointerEvent) => {
      const tap = navTapRef.current;
      if (tap && tap.pointerId === event.pointerId) {
        // 胶囊外按下后拖过阈值：这次点按作废，松手不许误触发切换。
        // 捕获指针后松手事件必达导航，click 也改投导航容器被拦下。
        if (
          !tap.moved &&
          Math.hypot(event.clientX - tap.startX, event.clientY - tap.startY) >=
            NAV_TAP_CANCEL_PX
        ) {
          tap.moved = true;
          navInnerRef.current?.setPointerCapture(event.pointerId);
        }
        return;
      }
      const gesture = gestureRef.current;
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      // 取合并事件里最新一帧，安卓 WebView 攒事件时也不落后手指
      const native = event.nativeEvent;
      const coalesced =
        typeof native.getCoalescedEvents === "function" ? native.getCoalescedEvents() : [];
      const latest = coalesced[coalesced.length - 1] ?? native;
      const dx = latest.clientX - gesture.startX;
      if (!gesture.decided) {
        if (Math.abs(dx) < NAV_DRAG_THRESHOLD_PX) return;
        gesture.decided = true;
        gesture.dragging = true;
        navInnerRef.current?.setPointerCapture(event.pointerId);
        if (trackRef.current) trackRef.current.style.willChange = "transform";
        if (capsuleRef.current) capsuleRef.current.style.willChange = "transform";
      }
      const fingerUnits = (latest.clientX - gesture.rectLeft) / gesture.width;
      const raw = fingerUnits - gesture.grabOffset;
      // 界内 1:1 跟手，越界才橡皮筋（nav-physics）
      const pos = navDragPos(gesture.startPos, raw, TAB_ORDER.length - 1);
      physics.current.pos = pos;
      gesture.samples.push({ t: performance.now(), pos });
      if (gesture.samples.length > 24) gesture.samples.shift();
      physics.current.vel = sampleVelocity(gesture.samples, performance.now());
      renderPos(pos);
    },
    [renderPos],
  );

  /**
   * 导航按下结束。insideNav=false 表示指针在导航外松开（鼠标拖出导航）：
   * 不会有按钮 click 跟来，只做清理/恢复弹簧，不设 click 拦截。
   * 容器内的 pointerup 先于 window 冒泡处理，window 那次看到引用已清、直接返回。
   */
  const endNavPointer = useCallback(
    (
      pointerId: number,
      cancelled: boolean,
      clientX: number,
      clientY: number,
      insideNav: boolean,
    ) => {
      const tap = navTapRef.current;
      const gesture = gestureRef.current;
      const isTap = tap !== null && tap.pointerId === pointerId;
      const isGesture = gesture !== null && gesture.pointerId === pointerId;
      if (!isTap && !isGesture) return;
      // 指针操作结束就把焦点从导航按钮上放掉，不留焦点框尾巴
      // （点按的 click 仍会正常触发，blur 不取消 click）。
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.classList.contains("nav-tab")) {
        active.blur();
      }
      if (isTap && tap) {
        navTapRef.current = null;
        const dragged =
          tap.moved ||
          Math.hypot(clientX - tap.startX, clientY - tap.startY) >= NAV_TAP_CANCEL_PX;
        if (insideNav && !cancelled && dragged) suppressClickAt.current = Date.now();
        return;
      }
      if (isGesture && gesture) {
        gestureRef.current = null;
        if (gesture.dragging) {
          finishDrag(gesture, insideNav && !cancelled);
        } else {
          // 没横拖但滑出点按范围（如按住胶囊上下滑走）：同样取消点按。
          const slidAway =
            Math.hypot(clientX - gesture.startX, clientY - gesture.startY) >=
            NAV_DRAG_THRESHOLD_PX;
          if (insideNav && !cancelled && slidAway) suppressClickAt.current = Date.now();
          if ((cancelled || !insideNav || slidAway) && gesture.pausedVel !== null) {
            // 没有 click 来接管时恢复被暂停的弹簧；导航内真点按松手
            // 交给 click 切换（同弹簧继承当前速度）。
            springTo(physics.current.target, gesture.pausedVel);
          }
        }
      }
    },
    [finishDrag, springTo],
  );

  const onNavPointerEnd = useCallback(
    (event: React.PointerEvent) => {
      endNavPointer(
        event.pointerId,
        event.type === "pointercancel",
        event.clientX,
        event.clientY,
        true,
      );
    },
    [endNavPointer],
  );

  // 鼠标在导航外松开时容器收不到 pointerup，靠 window 兜底清理，
  // 免得按下状态残留把之后的拖动全挡住（触摸有隐式捕获，容器先处理）。
  useEffect(() => {
    const onWindowPointerEnd = (event: PointerEvent) => {
      endNavPointer(
        event.pointerId,
        event.type === "pointercancel",
        event.clientX,
        event.clientY,
        false,
      );
    };
    window.addEventListener("pointerup", onWindowPointerEnd);
    window.addEventListener("pointercancel", onWindowPointerEnd);
    return () => {
      window.removeEventListener("pointerup", onWindowPointerEnd);
      window.removeEventListener("pointercancel", onWindowPointerEnd);
    };
  }, [endNavPointer]);

  // 输入方式标记：手机 WebView 会把点按误判为 :focus-visible，在没圆角
  // 的导航按钮上画出直角矩形焦点框（用户三次反馈的透明方框）。捕获阶段
  // 先于焦点绘制把方式记在 <html> 上，CSS 据此只给真键盘 Tab 画焦点圈。
  useEffect(() => {
    const root = document.documentElement;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Tab") root.dataset.inputModality = "keyboard";
    };
    const onPointerDown = () => {
      root.dataset.inputModality = "pointer";
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, []);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    setCommunityVisible(COMMUNITY_PAGE_SIZE);
  }, [debouncedSkinQuery]);

  // 登录门：未绑定且没跳过时先显示登录页；已绑定（含老版记住的昵称）
  // 直接进主页。登录成功/跳过/退出都走这里统一刷新状态。
  const authQuery = useQuery({
    queryKey: ["auth"],
    queryFn: () => api.getAuthState({}),
  });
  const onLoggedIn = useCallback(
    (nickname: string, verified: boolean) => {
      queryClient.invalidateQueries({ queryKey: ["auth"] });
      queryClient.invalidateQueries({ queryKey: ["profile"] });
      queryClient.invalidateQueries({ queryKey: ["player", nickname] });
      queryClient.invalidateQueries({ queryKey: ["friends-status"] });
      setTab("profile");
      showToast(
        verified
          ? `已登录 ${nickname}，这是你的主页`
          : `已绑定 ${nickname}（未查到分数记录，主页里会标注）`,
        verified ? "success" : "info",
      );
    },
    [queryClient, setTab, showToast],
  );
  const onSkipLogin = useCallback(async () => {
    await api.skipLogin({});
    queryClient.invalidateQueries({ queryKey: ["auth"] });
    setTab("servers");
  }, [queryClient, setTab]);

  // 系统返回逐层处理（原生层转发到 window.__teevidHandleBack）：
  // 皮肤详情(40) → 设置(30，SettingsPanel 自注册) → 查别人(20，
  // ProfilePanel 自注册) → 登录页/根页(10)。根页第一次提示、2 秒内
  // 第二次才退回桌面，不再一按返回就退出。
  const exitArmedAt = useRef(0);
  const loginGate = !authQuery.isPending && !authQuery.data?.nickname && !authQuery.data?.skipped;
  useEffect(() => {
    const offDetail = backStack.register(40, () => {
      if (!detail) return null;
      setDetail(null);
      return "handled";
    });
    const offRoot = backStack.register(10, () => {
      if (loginGate) {
        void onSkipLogin(); // 登录页按返回 = 跳过进 app，不退出
        return "handled";
      }
      const result = decideRootBack(exitArmedAt.current, Date.now());
      exitArmedAt.current = result.armedAt;
      if (result.action === "exit-hint") showToast("再按一次退出 TeeVid", "info");
      return result.action;
    });
    window.__teevidHandleBack = () => backStack.dispatch();
    return () => {
      offDetail();
      offRoot();
    };
  }, [detail, loginGate, onSkipLogin, showToast]);

  const settingsQuery = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.getSettings({}),
  });
  const overview = useQuery({
    queryKey: ["overview"],
    queryFn: () => api.getOverview({ force: false }),
    // 设置里的刷新间隔：服务器/皮肤数据按这个节奏自动更新（后台提醒同节奏）。
    refetchInterval: (settingsQuery.data?.refreshMinutes ?? 3) * 60_000,
  });

  const favoritesQuery = useQuery({
    queryKey: ["favorites"],
    queryFn: () => api.listFavorites({}),
  });
  const favorites: Favorites = favoritesQuery.data ?? { servers: [], skins: [] };
  const favServerKeys = useMemo(
    () => new Set(favorites.servers.map((fav) => fav.address)),
    [favorites],
  );
  const favSkinNames = useMemo(
    () => new Set(favorites.skins.map((fav) => fav.name)),
    [favorites],
  );

  const invalidateFavorites = useCallback(
    () => queryClient.invalidateQueries({ queryKey: ["favorites"] }),
    [queryClient],
  );
  const addFavorite = useMutation({
    mutationFn: (args: {
      kind: "server" | "skin";
      name: string;
      address: string;
      map: string;
      source: SkinSource;
    }) => api.addFavorite(args),
    onSuccess: invalidateFavorites,
    onError: () => showToast("收藏没保存上，再试一次", "error"),
  });
  const removeFavorite = useMutation({
    mutationFn: (args: { kind: "server" | "skin"; key: string }) =>
      api.removeFavorite(args),
    onSuccess: invalidateFavorites,
    onError: () => showToast("取消收藏失败，再试一次", "error"),
  });

  const addFavoriteMutate = addFavorite.mutate;
  const removeFavoriteMutate = removeFavorite.mutate;

  const toggleServerFavorite = useCallback(
    (server: ServerEntry, withUndo = false) => {
      const key = server.address || server.name;
      if (favServerKeys.has(key)) {
        removeFavoriteMutate({ kind: "server", key });
        showToast(
          `已取消收藏服务器`,
          "info",
          withUndo
            ? () =>
                addFavoriteMutate({
                  kind: "server",
                  name: server.name,
                  address: server.address,
                  map: server.map,
                  source: "unknown",
                })
            : undefined,
        );
      } else {
        addFavoriteMutate({
          kind: "server",
          name: server.name,
          address: server.address,
          map: server.map,
          source: "unknown",
        });
        showToast("已收藏服务器，去「收藏」页能看到它");
      }
    },
    [favServerKeys, addFavoriteMutate, removeFavoriteMutate, showToast],
  );

  const toggleSkinFavorite = useCallback(
    (name: string, source: SkinSource, withUndo = false) => {
      if (favSkinNames.has(name)) {
        removeFavoriteMutate({ kind: "skin", key: name });
        showToast(
          `已取消收藏皮肤 ${name}`,
          "info",
          withUndo
            ? () =>
                addFavoriteMutate({
                  kind: "skin",
                  name,
                  address: "",
                  map: "",
                  source,
                })
            : undefined,
        );
      } else {
        addFavoriteMutate({ kind: "skin", name, address: "", map: "", source });
        showToast(`已收藏皮肤 ${name}`);
      }
    },
    [favSkinNames, addFavoriteMutate, removeFavoriteMutate, showToast],
  );

  const refresh = useMutation({
    mutationFn: () => api.getOverview({ force: true }),
    onSuccess: (data) => {
      queryClient.setQueryData(["overview"], data);
      if (data.status.error) {
        showToast("没拉到最新数据，下面是最近一次的记录", "error");
      } else {
        setLastRefreshAt(new Date());
        showToast("已刷新到最新数据");
      }
    },
    onError: () => showToast("刷新失败，检查一下网络再试", "error"),
  });

  const copyText = useCallback(
    async (text: string, key: string, toastText: string) => {
      const ok = await writeClipboard(text);
      if (ok) {
        setCopiedKey(key);
        setTimeout(
          () => setCopiedKey((current) => (current === key ? null : current)),
          1600,
        );
        showToast(toastText);
      } else {
        showToast("复制失败，长按手动复制试试", "error");
      }
    },
    [showToast],
  );

  const data = overview.data;
  const totals = data?.totals ?? null;
  const isStale = Boolean(data?.status.error) && Boolean(data?.hasData);

  const servers = useMemo(() => {
    const list = (serverKind === "official" ? data?.official : data?.community) ?? [];
    const query = debouncedServerQuery.trim().toLowerCase();
    const filtered = list.filter((server) => {
      if (mapFilter && server.map !== mapFilter) return false;
      if (onlyOccupied && server.players === 0) return false;
      if (!query) return true;
      return (
        server.name.toLowerCase().includes(query) ||
        server.map.toLowerCase().includes(query) ||
        server.gameType.toLowerCase().includes(query)
      );
    });
    return [...filtered].sort((a, b) =>
      sortBy === "players"
        ? b.players - a.players || a.name.localeCompare(b.name, "zh-Hans-CN")
        : a.name.localeCompare(b.name, "zh-Hans-CN"),
    );
  }, [data, serverKind, debouncedServerQuery, onlyOccupied, sortBy, mapFilter]);

  const applyMapFilter = useCallback((map: string) => {
    setMapFilter(map);
    setServerQuery("");
    setOnlyOccupied(false);
    setExpandedKey(null);
  }, []);

  const hottest = useMemo(() => {
    if (!data) return null;
    const tagged: { server: ServerEntry; kind: ServerKind }[] = [
      ...data.official.map((server) => ({ server, kind: "official" as const })),
      ...data.community.map((server) => ({ server, kind: "community" as const })),
    ];
    tagged.sort((a, b) => b.server.players - a.server.players);
    return tagged[0] && tagged[0].server.players > 0 ? tagged[0] : null;
  }, [data]);

  const communitySkins = useMemo(() => {
    const list = data?.communitySkins ?? [];
    const query = debouncedSkinQuery.trim().toLowerCase();
    if (!query) return list;
    return list.filter((name) => name.toLowerCase().includes(query));
  }, [data, debouncedSkinQuery]);

  // ddstats 独有（官方社区库没有）的皮肤名集合：卡片打「新库」标、详情标来源。
  const ddstatsSkinSet = useMemo(() => new Set(data?.ddstatsSkins ?? []), [data]);

  const topCount = data?.popular[0]?.count ?? 0;
  // 皮肤页单搜索框通搜：热门精选和全部皮肤都按同一个词过滤。
  const filteredPopular = useMemo(() => {
    const list = data?.popular ?? [];
    const query = debouncedSkinQuery.trim().toLowerCase();
    if (!query) return list;
    return list.filter((skin) => skin.name.toLowerCase().includes(query));
  }, [data, debouncedSkinQuery]);

  const popularImages = useSkinImages(
    useMemo(
      () => (data?.popular ?? []).map((skin) => ({ name: skin.name, source: skin.source })),
      [data],
    ),
    Math.abs(TAB_ORDER.indexOf(tab) - 1) <= 1,
  );
  const visibleCommunity = communitySkins.slice(0, communityVisible);
  const communityImages = useSkinImages(
    useMemo(
      () => visibleCommunity.map((name) => ({ name, source: "community" as const })),
      // visibleCommunity 每渲染都是新数组，按内容拼 key 比较
      // eslint-disable-next-line react-hooks/exhaustive-deps
      [visibleCommunity.join("|")],
    ),
    Math.abs(TAB_ORDER.indexOf(tab) - 1) <= 1,
  );
  const favoriteSkinImages = useSkinImages(
    useMemo(
      () => favorites.skins.map((skin) => ({ name: skin.name, source: skin.source })),
      [favorites],
    ),
    Math.abs(TAB_ORDER.indexOf(tab) - 2) <= 1,
  );

  const liveByAddress = useMemo(() => {
    const map = new Map<string, { server: ServerEntry; kind: ServerKind }>();
    for (const server of data?.official ?? []) {
      if (server.address) map.set(server.address, { server, kind: "official" });
    }
    for (const server of data?.community ?? []) {
      if (server.address) map.set(server.address, { server, kind: "community" });
    }
    return map;
  }, [data]);

  const officialShare =
    totals && totals.players > 0 ? (totals.officialPlayers / totals.players) * 100 : 50;

  const openPopularDetail = (index: number) => {
    if (!data) return;
    setDetail({
      items: filteredPopular.map((skin, i) => ({
        name: skin.name,
        source: skin.source,
        note: `中国服 ${skin.count} 人在用 · 热门第 ${(data.popular.findIndex((item) => item.name === skin.name) + 1) || i + 1} 名`,
      })),
      index,
    });
  };
  const openCommunityDetail = (name: string) => {
    const index = communitySkins.indexOf(name);
    setDetail({
      items: communitySkins.map((skinName) => ({
        name: skinName,
        source: "community" as const,
        note: ddstatsSkinSet.has(skinName) ? "ddstats 新库" : "官方社区库",
      })),
      index: Math.max(0, index),
    });
  };
  const openFavoriteSkinDetail = (index: number) => {
    setDetail({
      items: favorites.skins.map((skin) => ({
        name: skin.name,
        source: skin.source,
        note: "我收藏的皮肤",
      })),
      index,
    });
  };

  const onToggleExpand = useCallback((key: string) => {
    setExpandedKey((current) => (current === key ? null : key));
  }, []);
  const toggleServerFavoriteUndo = useCallback(
    (server: ServerEntry) => toggleServerFavorite(server, true),
    [toggleServerFavorite],
  );
  // 每行只传自己的布尔状态，配合 ServerRow 的 memo：展开/复制一行时
  // 其余几十行不重渲染（以前传 expandedKey/copiedKey 会让全表重渲染）。
  const serverRowProps = (server: ServerEntry) => {
    const key = server.address || server.name;
    return {
      expanded: expandedKey === key,
      onToggleExpand,
      onMapFilter: applyMapFilter,
      query: debouncedServerQuery,
      copiedAddr: copiedKey === `addr:${key}`,
      copiedMap: copiedKey === `map:${key}`,
      onCopy: copyText,
      isFav: favServerKeys.has(key),
      onToggleFavorite: toggleServerFavorite,
    };
  };

  // 非服务器页的小刷新按钮：大计分卡只在服务器页，这三页只留一个小按钮，
  // 不占地方；数据非实时时边框变橙 + 橙点提醒，点它重新拉。
  const miniRefreshButton = (pageLabel: string) => (
    <button
      type="button"
      onClick={() => refresh.mutate()}
      disabled={refresh.isPending || overview.isPending}
      aria-label={
        isStale ? `${pageLabel}：非实时数据，点击刷新` : `刷新${pageLabel}数据`
      }
      className="pressable flex h-[44px] w-[104px] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-full px-3.5 text-sm font-black disabled:opacity-50"
      style={{
        background: "var(--surface)",
        border: `2px solid ${isStale ? "var(--heat)" : "var(--border)"}`,
        color: isStale ? "var(--heat)" : "var(--dim)",
      }}
    >
      <span className={refresh.isPending ? "animate-spin" : ""}>
        <Icon path={ICONS.refresh} className="h-4 w-4" />
      </span>
      {refresh.isPending ? "刷新中" : "刷新"}
      {isStale && !refresh.isPending && (
        <span
          aria-hidden="true"
          className="h-2 w-2 rounded-full"
          style={{ background: "var(--heat)" }}
        />
      )}
    </button>
  );

  const pageFooter = (
    <footer className="mt-8 text-center text-xs" style={{ color: "var(--dim)" }}>
      数据来源：
      <a
        href="https://master1.ddnet.org/ddnet/15/servers.json"
        target="_blank"
        rel="noreferrer"
        className="-my-2.5 inline-flex min-h-[44px] min-w-[44px] items-center justify-center px-1.5 underline underline-offset-2"
      >
        DDNet 服务器列表
      </a>
      {" · "}
      <a
        href="https://skins.ddnet.org/skin/community/"
        target="_blank"
        rel="noreferrer"
        className="-my-2.5 inline-flex min-h-[44px] min-w-[44px] items-center justify-center px-1.5 underline underline-offset-2"
      >
        DDNet 皮肤库
      </a>
      {" · "}
      <a
        href="https://skins.ddstats.tw/"
        target="_blank"
        rel="noreferrer"
        className="-my-2.5 inline-flex min-h-[44px] min-w-[44px] items-center justify-center px-1.5 underline underline-offset-2"
      >
        DDStats 皮肤库
      </a>
    </footer>
  );

  const dataPlaceholder = (forTab: Tab) =>
    overview.isPending ? (
      <SkeletonSection tab={forTab} />
    ) : (
      <section className="panel mt-3 p-6 text-center">
        <p className="text-lg font-black">没能拉到数据</p>
        <p className="mt-1 text-sm" style={{ color: "var(--dim)" }}>
          网络或 DDNet 服务器列表暂时不可用。
        </p>
        <button
          type="button"
          onClick={() => overview.refetch()}
          className="pressable mt-4 rounded-full px-5 py-2 font-black"
          style={{ background: "var(--accent)", color: "var(--on-accent)" }}
        >
          重新拉取
        </button>
      </section>
    );

  const panelProps = (value: Tab) => ({
    ref: panelRefCallbacks[TAB_ORDER.indexOf(value)],
    className: "h-full w-full shrink-0 overflow-y-auto overscroll-contain",
    style: { touchAction: "pan-y" as const },
    inert: tab !== value,
    "aria-hidden": tab !== value,
    "data-tab-panel": value,
  });

  // 登录门（所有 hooks 已跑完才到这里，数据在登录页背后照常预拉，登录完秒开主页）
  if (authQuery.isPending) {
    return (
      <div
        className="flex h-dvh flex-col items-center justify-center gap-3"
        style={{ background: "var(--bg)", color: "var(--dim)" }}
        aria-busy="true"
      >
        <SafeAreaTopScrim />
        <span className="animate-spin">
          <Icon path={ICONS.refresh} className="h-6 w-6" />
        </span>
        <p className="text-sm font-bold">正在打开…</p>
      </div>
    );
  }
  if (!authQuery.data?.nickname && !authQuery.data?.skipped) {
    return (
      <LoginScreen onLoggedIn={onLoggedIn} onSkip={() => void onSkipLogin()} />
    );
  }

  return (
    <div
      className="flex h-dvh flex-col overflow-hidden"
      style={{ background: "var(--bg)", color: "var(--text)" }}
    >
      <SafeAreaTopScrim />
      {/* 流体分页：四页常驻横向轨道，各自纵向滚动；换页只由底部导航拖动/点按
          触发（内容区不横滑），轨道与导航胶囊共用同一 pos 同步滑入。 */}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        <div
          ref={trackRef}
          className="flex h-full"
          style={{ transform: `translateX(${-initialIndex * 100}%)` }}
        >
          <div {...panelProps("servers")}>
            <div
              className="mx-auto w-full max-w-3xl px-4 pb-8 pt-4 transition-opacity duration-300"
              style={{ opacity: refresh.isPending ? 0.55 : 1 }}
            >
              {/* 计分牌总览只在服务器页：随页面轨道一起滑走，纵向滚动照常。 */}
              {/* 街机计分牌总览 */}
              <section
                className="panel scoreboard overflow-hidden"
                aria-label="中国服务器总览"
                style={{ touchAction: "pan-y" }}
              >
                <div className="px-4 pb-3 pt-3.5">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <p className="flex flex-wrap items-center gap-2 text-sm font-bold tracking-wide">
                        中国服现在在线
                        {data?.hasData && (
                          <span
                            className="rounded-full px-2 py-0.5 text-xs font-black"
                            style={{
                              background: isStale ? "var(--heat)" : "var(--grass)",
                              color: isStale ? "#3a2403" : "#0d2b05",
                            }}
                          >
                            {isStale ? "非实时 · 最近一次数据" : "实时"}
                          </span>
                        )}
                      </p>
                      <p className="mt-0.5 flex items-baseline gap-1.5">
                        {totals ? (
                          <AnimatedNumber
                            value={totals.players}
                            className="text-6xl font-black leading-none"
                            style={{ color: "var(--accent)" }}
                          />
                        ) : (
                          <span
                            className="num text-6xl font-black leading-none"
                            style={{ color: "var(--accent)" }}
                          >
                            —
                          </span>
                        )}
                        <span className="text-base font-bold" style={{ color: "var(--dim)" }}>
                          人
                        </span>
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => refresh.mutate()}
                      disabled={refresh.isPending || overview.isPending}
                      aria-label="刷新服务器数据"
                      className="pressable flex min-h-[44px] min-w-[44px] shrink-0 items-center gap-1.5 rounded-full px-3.5 py-1.5 text-sm font-black disabled:opacity-50"
                      style={{ background: "var(--accent)", color: "var(--on-accent)" }}
                    >
                      <span className={refresh.isPending ? "animate-spin" : ""}>
                        <Icon path={ICONS.refresh} />
                      </span>
                      {refresh.isPending ? "刷新中" : "刷新"}
                    </button>
                  </div>

                  {totals && (
                    <>
                      <div
                        className="mt-3 flex h-2.5 overflow-hidden rounded-full"
                        style={{ background: "var(--surface-2)" }}
                        role="img"
                        aria-label={`官方 CHN ${totals.officialPlayers} 人，社区中国服 ${totals.communityPlayers} 人`}
                      >
                        <div
                          className="bar-anim"
                          style={{ width: `${officialShare}%`, background: "var(--official)" }}
                        />
                        <div style={{ flex: 1, background: "var(--grass)" }} />
                      </div>
                      <div className="mt-1.5 flex flex-nowrap items-center justify-between gap-x-1 text-xs leading-snug">
                        <span className="whitespace-nowrap">
                          <span
                            className="mr-1 inline-block h-2.5 w-2.5 rounded-full align-middle"
                            style={{ background: "var(--official)" }}
                          />
                          官方 CHN{" "}
                          <AnimatedNumber
                            value={totals.officialPlayers}
                            className="font-black"
                            style={{ color: "var(--official)" }}
                          />人·<span className="num">{totals.officialServers}</span>台
                        </span>
                        <span className="whitespace-nowrap">
                          <span
                            className="mr-1 inline-block h-2.5 w-2.5 rounded-full align-middle"
                            style={{ background: "var(--grass)" }}
                          />
                          社区中国服{" "}
                          <AnimatedNumber
                            value={totals.communityPlayers}
                            className="font-black"
                            style={{ color: "var(--grass)" }}
                          />人·<span className="num">{totals.communityServers}</span>台
                        </span>
                      </div>
                    </>
                  )}

                  {hottest && (
                    <button
                      type="button"
                      className="pressable pressable-soft mt-3 flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left text-sm"
                      style={{ background: "var(--surface-2)", border: "2px solid var(--border)" }}
                      aria-label={`最热服务器 ${hottest.server.name}，点开看`}
                      onClick={() => {
                        setTab("servers");
                        setServerKind(hottest.kind);
                        setOnlyOccupied(true);
                        setMapFilter(null);
                        setServerQuery(hottest.server.name);
                      }}
                    >
                      <span style={{ color: "var(--heat)" }}>
                        <Icon path={ICONS.flame} />
                      </span>
                      <span className="min-w-0 flex-1 break-words leading-tight">
                        最热 <span className="font-bold">{hottest.server.name}</span>
                        <span style={{ color: "var(--dim)" }}>
                          {" "}
                          · 地图 {hottest.server.map || "—"}
                        </span>
                      </span>
                      <span className="shrink-0 font-black" style={{ color: "var(--heat)" }}>
                        <AnimatedNumber value={hottest.server.players} /> 人
                      </span>
                    </button>
                  )}

                  <div className="mt-2 text-xs leading-snug" style={{ color: "var(--dim)" }}>
                    {overview.isPending ? (
                      <span>正在拉取中国服务器数据…</span>
                    ) : data ? (
                      <>
                        <span>
                          {refresh.isPending
                            ? "刷新中，旧数据先看着…"
                            : lastRefreshAt
                              ? `已更新 ${lastRefreshAt.toLocaleTimeString("zh-CN", { hour12: false })}`
                              : formatFetchedAt(data.fetchedAt, now)}
                        </span>
                        <RefreshStatusLine
                          status={data.status}
                          mutation={refresh}
                          locale="zh-CN"
                          className="ml-1.5 inline"
                          text={{
                            refreshing: "正在刷新…",
                            updated: "数据已更新",
                            lastUpdated: "上次成功更新 {time}",
                            failed: "这次没拉到最新数据，下面是最近一次的记录",
                            slow: "刷新有点慢，稍等一下",
                          }}
                        />
                      </>
                    ) : (
                      <span>数据拉取失败，点右上角刷新重试</span>
                    )}
                  </div>
                </div>
                <div className="grass-strip h-2" aria-hidden="true" />
              </section>

              {isStale && data && (
                <div
                  className="mt-2.5 flex items-center gap-2.5 rounded-2xl px-3.5 py-2.5 text-sm font-bold"
                  style={{ background: "rgba(255, 159, 46, 0.16)", border: "2px solid var(--heat)", color: "var(--heat)" }}
                  role="status"
                >
                  <span className="min-w-0 flex-1">
                    非实时数据 · {formatFetchedAt(data.fetchedAt, now)}，拉到最新会自动替换
                  </span>
                  <button
                    type="button"
                    onClick={() => refresh.mutate()}
                    disabled={refresh.isPending}
                    className="pressable shrink-0 rounded-full px-3.5 py-1.5 font-black disabled:opacity-50"
                    style={{ background: "var(--heat)", color: "#3a2403" }}
                  >
                    {refresh.isPending ? "刷新中" : "重试"}
                  </button>
                </div>
              )}
              {!data && dataPlaceholder("servers")}
              {data && (
            <section key="servers" className="mt-3" aria-label="中国服务器列表">
              {/* 官方 / 社区滑动切换 */}
              <div
                className="panel relative grid grid-cols-2 p-1.5"
                role="group"
                aria-label="服务器类型"
              >
                <span
                  aria-hidden="true"
                  className="segment-indicator absolute bottom-1.5 top-1.5 rounded-xl"
                  style={{
                    left: 6,
                    width: "calc(50% - 6px)",
                    transform: serverKind === "community" ? "translateX(100%)" : "translateX(0)",
                    background: "var(--surface-2)",
                    border: `2px solid ${serverKind === "official" ? "var(--official)" : "var(--grass)"}`,
                  }}
                />
                {(
                  [
                    ["official", "官方 CHN 服", totals?.officialServers, totals?.officialPlayers, "var(--official)"],
                    ["community", "社区中国服", totals?.communityServers, totals?.communityPlayers, "var(--grass)"],
                  ] as [ServerKind, string, number | undefined, number | undefined, string][]
                ).map(([kind, label, serverCount, playerCount, color]) => (
                  <button
                    key={kind}
                    type="button"
                    onClick={(event) => {
                      setServerKind(kind);
                      setExpandedKey(null);
                      // 指针点按后放掉焦点，不留白框尾巴（键盘保留焦点位置）
                      if (document.documentElement.dataset.inputModality !== "keyboard") {
                        event.currentTarget.blur();
                      }
                    }}
                    aria-pressed={serverKind === kind}
                    aria-label={label}
                    className="segment-btn relative z-10 rounded-xl px-3 py-2.5 text-left"
                    style={{ opacity: serverKind === kind ? 1 : 0.65 }}
                  >
                    <span className="flex items-center gap-1.5 text-base font-black">
                      <span className="h-2.5 w-2.5 rounded-full" style={{ background: color }} />
                      {label}
                    </span>
                    <span className="mt-0.5 block text-sm" style={{ color: "var(--dim)" }}>
                      {playerCount !== undefined ? (
                        <AnimatedNumber value={playerCount} className="font-bold" style={{ color }} />
                      ) : (
                        "—"
                      )}{" "}
                      人 · <span className="num">{serverCount ?? "—"}</span> 台
                    </span>
                  </button>
                ))}
              </div>

              <div className="mt-3.5 flex flex-wrap items-center gap-2">
                <SearchInput
                  value={serverQuery}
                  onChange={setServerQuery}
                  placeholder="搜服务器名 / 地图 / 模式"
                  label="搜索服务器或地图"
                />
                <button
                  type="button"
                  className="chip pressable px-4 py-2 text-sm"
                  data-active={onlyOccupied}
                  aria-pressed={onlyOccupied}
                  onClick={() => setOnlyOccupied((value) => !value)}
                >
                  只看有人
                </button>
                <button
                  type="button"
                  className="chip pressable px-4 py-2 text-sm"
                  aria-label={`当前按${sortBy === "players" ? "人数" : "名称"}排序，点击切换`}
                  onClick={() => setSortBy((value) => (value === "players" ? "name" : "players"))}
                >
                  按{sortBy === "players" ? "人数" : "名称"}排序
                </button>
              </div>

              {mapFilter && (
                <div className="mt-3 flex items-center gap-2">
                  <span
                    className="flex max-w-full items-center gap-1.5 rounded-full py-0.5 pl-3.5 pr-0.5 text-sm font-black"
                    style={{ background: "var(--accent)", color: "var(--on-accent)" }}
                  >
                    <Icon path={ICONS.map} className="h-4 w-4" />
                    地图 {mapFilter} · 共 {servers.length} 台
                    <button
                      type="button"
                      aria-label="清除地图筛选"
                      onClick={() => setMapFilter(null)}
                      className="pressable flex h-[44px] w-[44px] min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-full"
                      style={{ background: "rgba(42, 31, 0, 0.16)" }}
                    >
                      <Icon path={ICONS.close} className="h-4 w-4" />
                    </button>
                  </span>
                </div>
              )}

              <p className="mt-3 text-xs" style={{ color: "var(--dim)" }}>
                {serverKind === "official" ? "官方 CHN 服" : "社区中国服"} · 显示{" "}
                <span className="num">{servers.length}</span> 台 · 共{" "}
                <span className="num">{servers.reduce((sum, s) => sum + s.players, 0)}</span> 人
                {onlyOccupied ? "（已隐藏空服）" : ""} · 点一行展开详情
              </p>

              {servers.length === 0 ? (
                <EmptyState
                  title="没有符合的服务器"
                  hint={onlyOccupied ? "可能都在空着，或者搜索词对不上。" : "换个搜索词试试。"}
                >
                  {onlyOccupied && (
                    <button
                      type="button"
                      onClick={() => setOnlyOccupied(false)}
                      className="pressable rounded-full px-5 py-2 font-black"
                      style={{ background: "var(--accent)", color: "var(--on-accent)" }}
                    >
                      显示全部服务器
                    </button>
                  )}
                  {serverQuery && (
                    <button
                      type="button"
                      onClick={() => setServerQuery("")}
                      className="chip pressable px-5 py-2 text-sm"
                    >
                      清除搜索
                    </button>
                  )}
                  {mapFilter && (
                    <button
                      type="button"
                      onClick={() => setMapFilter(null)}
                      className="chip pressable px-5 py-2 text-sm"
                    >
                      清除地图筛选
                    </button>
                  )}
                </EmptyState>
              ) : (
                <ul className="mt-3 space-y-2">
                  {servers.map((server, index) => (
                    <ServerRow
                      key={`${server.address || server.name}-${index}`}
                      server={server}
                      rank={index + 1}
                      {...serverRowProps(server)}
                    />
                  ))}
                </ul>
              )}
            </section>
          )}
              {pageFooter}
            </div>
          </div>
          <div {...panelProps("skins")}>
            <div
              className="mx-auto w-full max-w-3xl px-4 pb-8 pt-4 transition-opacity duration-300"
              style={{ opacity: refresh.isPending ? 0.55 : 1 }}
            >
              {!data && dataPlaceholder("skins")}
              {data && (
            <section key="skins" aria-label="皮肤">
              <div className="flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <SearchInput
                    value={skinQuery}
                    onChange={setSkinQuery}
                    placeholder="搜皮肤名，如 nanami"
                    label="搜索皮肤"
                    large
                  />
                </div>
                {miniRefreshButton("皮肤")}
              </div>
              <h2 className="mt-5 flex items-center gap-2 text-lg font-black">
                <span style={{ color: "var(--heat)" }}>
                  <Icon path={ICONS.flame} className="h-6 w-6" />
                </span>
                热门精选
                <span className="text-sm font-bold" style={{ color: "var(--dim)" }}>
                  中国服正在用
                </span>
              </h2>
              <p className="mt-1 text-sm leading-snug" style={{ color: "var(--dim)" }}>
                按中国服玩家当前正在用的皮肤统计
                {totals ? (
                  <>
                    ，共统计 <span className="num">{totals.countedPlayers}</span> 名玩家
                  </>
                ) : null}
                。点皮肤看大图，左右滑换下一个，点复制拿皮肤名。
              </p>
              {debouncedSkinQuery.trim() && filteredPopular.length === 0 ? (
                <p className="mt-3 text-sm" style={{ color: "var(--dim)" }}>
                  热门精选里没有「{debouncedSkinQuery.trim()}」，下面全部皮肤里找找。
                </p>
              ) : data.popular.length === 0 ? (
                <EmptyState
                  icon={ICONS.flame}
                  title="暂时没有统计到皮肤"
                  hint="中国服里没人时这里会空着，刷新一下再看。"
                />
              ) : (
                <>
                  {filteredPopular.slice(0, 1).map((skin) => (
                    <article
                      key={skin.name}
                      className="panel mt-3 overflow-hidden"
                      style={{ borderColor: "var(--accent)" }}
                    >
                      <div className="flex items-center gap-4 p-4">
                        <button
                          type="button"
                          className="pressable relative block w-36 shrink-0 rounded-2xl sm:w-44"
                          aria-label={`查看皮肤 ${skin.name} 大图`}
                          onClick={() => openPopularDetail(0)}
                        >
                          <TeeSkin name={skin.name} url={popularImages.get(skin.name)} hero />
                          <span
                            className="num absolute left-2 top-2 rounded-full px-2.5 py-0.5 text-sm font-black"
                            style={{ background: "var(--accent)", color: "var(--on-accent)" }}
                          >
                            #1
                          </span>
                        </button>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-start gap-2">
                            <p className="min-w-0 flex-1 break-words text-xl font-black leading-tight [overflow-wrap:anywhere]" title={skin.name}>
                              {skin.name}
                            </p>
                            <StarButton
                              active={favSkinNames.has(skin.name)}
                              label={`${favSkinNames.has(skin.name) ? "取消收藏" : "收藏"}皮肤 ${skin.name}`}
                              onToggle={() => toggleSkinFavorite(skin.name, skin.source)}
                            />
                          </div>
                          <p className="mt-1 text-sm" style={{ color: "var(--dim)" }}>
                            <AnimatedNumber
                              value={skin.count}
                              className="text-lg font-black"
                              style={{ color: "var(--heat)" }}
                            />{" "}
                            人在用
                            {totals && totals.countedPlayers > 0
                              ? ` · ${((skin.count / totals.countedPlayers) * 100).toFixed(1)}%`
                              : ""}
                            {" · "}
                            {sourceLabel(skin.source)}
                          </p>
                          <CopyButton
                            name={skin.name}
                            copied={copiedKey === `skin:${skin.name}`}
                            onCopy={() =>
                              copyText(skin.name, `skin:${skin.name}`, `已复制皮肤名 ${skin.name}`)
                            }
                            className="mt-3 w-full max-w-44"
                          />
                        </div>
                      </div>
                      <div className="grass-strip" aria-hidden="true" />
                    </article>
                  ))}

                  {filteredPopular.length > 1 && (
                    <ul className="mt-3 grid grid-cols-2 gap-3">
                      {filteredPopular.slice(1, 3).map((skin, offset) => (
                        <li key={skin.name} className="panel card-in p-3" style={{ animationDelay: `${offset * 70}ms` }}>
                          <div className="relative">
                            <button
                              type="button"
                              className="pressable block w-full rounded-xl text-left"
                              aria-label={`查看皮肤 ${skin.name} 大图`}
                              onClick={() => openPopularDetail(offset + 1)}
                            >
                              <span className="relative block">
                                <TeeSkin name={skin.name} url={popularImages.get(skin.name)} />
                                <span
                                  className="num absolute left-2 top-2 rounded-full px-2 py-0.5 text-xs font-black"
                                  style={{ background: "var(--heat)", color: "#3a2403" }}
                                >
                                  #{offset + 2}
                                </span>
                              </span>
                              <span className="mt-2 block break-words text-base font-black leading-tight [overflow-wrap:anywhere]" title={skin.name}>
                                {skin.name}
                              </span>
                            </button>
                            <StarButton
                              active={favSkinNames.has(skin.name)}
                              label={`${favSkinNames.has(skin.name) ? "取消收藏" : "收藏"}皮肤 ${skin.name}`}
                              onToggle={() => toggleSkinFavorite(skin.name, skin.source)}
                              className="absolute right-1.5 top-1.5"
                            />
                          </div>
                          <p className="mt-0.5 text-sm" style={{ color: "var(--dim)" }}>
                            <AnimatedNumber
                              value={skin.count}
                              className="font-black"
                              style={{ color: "var(--heat)" }}
                            />{" "}
                            人在用 · {sourceLabel(skin.source)}
                          </p>
                          <CopyButton
                            name={skin.name}
                            copied={copiedKey === `skin:${skin.name}`}
                            onCopy={() =>
                              copyText(skin.name, `skin:${skin.name}`, `已复制皮肤名 ${skin.name}`)
                            }
                            className="mt-2.5 w-full"
                          />
                        </li>
                      ))}
                    </ul>
                  )}

                  {filteredPopular.length > 3 && (
                    <ul className="mt-3 space-y-2">
                      {filteredPopular.slice(3).map((skin, offset) => (
                        <li
                          key={skin.name}
                          className="panel card-in flex items-center gap-3 px-3.5 py-2.5"
                          style={{ animationDelay: `${Math.min(offset, 10) * 45}ms` }}
                        >
                          <span
                            className="num w-8 shrink-0 text-center text-base font-black"
                            style={{ color: "var(--dim)" }}
                          >
                            {offset + 4}
                          </span>
                          <button
                            type="button"
                            className="pressable block w-16 shrink-0 rounded-xl sm:w-20"
                            aria-label={`查看皮肤 ${skin.name} 大图`}
                            onClick={() => openPopularDetail(offset + 3)}
                          >
                            <TeeSkin name={skin.name} url={popularImages.get(skin.name)} />
                          </button>
                          <div className="min-w-0 flex-1">
                            <p className="break-words text-base font-black leading-tight [overflow-wrap:anywhere]" title={skin.name}>
                              {skin.name}
                            </p>
                            <p className="text-sm" style={{ color: "var(--dim)" }}>
                              <AnimatedNumber
                                value={skin.count}
                                className="font-black"
                                style={{ color: "var(--heat)" }}
                              />{" "}
                              人在用 · {sourceLabel(skin.source)}
                            </p>
                            <div
                              className="mt-1.5 h-2 overflow-hidden rounded-full"
                              style={{ background: "var(--surface-2)" }}
                              aria-hidden="true"
                            >
                              <div
                                className="occupancy bar-anim h-full rounded-full"
                                style={{
                                  width: `${topCount > 0 ? Math.max(6, (skin.count / topCount) * 100) : 0}%`,
                                  backgroundColor: "var(--heat)",
                                }}
                              />
                            </div>
                          </div>
                          <div className="flex shrink-0 flex-col items-center gap-1.5">
                            <StarButton
                              active={favSkinNames.has(skin.name)}
                              label={`${favSkinNames.has(skin.name) ? "取消收藏" : "收藏"}皮肤 ${skin.name}`}
                              onToggle={() => toggleSkinFavorite(skin.name, skin.source)}
                            />
                            <CopyButton
                              name={skin.name}
                              copied={copiedKey === `skin:${skin.name}`}
                              onCopy={() =>
                                copyText(skin.name, `skin:${skin.name}`, `已复制皮肤名 ${skin.name}`)
                              }
                              compact
                              className="px-3"
                            />
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              )}
              <h2 className="mt-8 flex items-center gap-2 text-lg font-black">
                <span style={{ color: "var(--accent)" }}>
                  <Icon path={ICONS.grid} className="h-6 w-6" />
                </span>
                全部皮肤
              </h2>
              <p className="mt-1 text-xs" style={{ color: "var(--dim)" }}>
                {debouncedSkinQuery.trim() ? (
                  <>
                    找到 <span className="num">{communitySkins.length}</span> 个
                  </>
                ) : (
                  <>
                    全部皮肤共 <span className="num">{communitySkins.length}</span> 个
                    {data.communityStats.ddstatsNew > 0 && (
                      <>
                        （官方库 <span className="num">{data.communityStats.official}</span>{" "}
                        个 + ddstats 新库{" "}
                        <span className="num">{data.communityStats.ddstatsNew}</span>{" "}
                        个，同名（含大小写）已去重）
                      </>
                    )}
                  </>
                )}
                ，已显示{" "}
                <span className="num">{Math.min(communityVisible, communitySkins.length)}</span>{" "}
                个。点皮肤看大图，星标收藏，点复制拿皮肤名。
              </p>

              {communitySkins.length === 0 ? (
                <EmptyState
                  title={data.communitySkins.length === 0 ? "皮肤目录还没拉到" : "没找到这个皮肤"}
                  hint={
                    data.communitySkins.length === 0
                      ? "点右上角刷新再试一次。"
                      : "换个关键词，或者只输一部分名字。"
                  }
                >
                  {skinQuery && (
                    <button
                      type="button"
                      onClick={() => setSkinQuery("")}
                      className="pressable rounded-full px-5 py-2 font-black"
                      style={{ background: "var(--accent)", color: "var(--on-accent)" }}
                    >
                      清除搜索
                    </button>
                  )}
                </EmptyState>
              ) : (
                <>
                  <ul className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
                    {visibleCommunity.map((name, index) => (
                      <li
                        key={name}
                        className="panel card-in p-2.5"
                        style={{ animationDelay: `${Math.min(index % COMMUNITY_PAGE_SIZE, 12) * 18}ms` }}
                      >
                        <div className="relative">
                          <button
                            type="button"
                            className="pressable block w-full rounded-xl text-left"
                            aria-label={`查看皮肤 ${name} 大图`}
                            onClick={() => openCommunityDetail(name)}
                          >
                            <TeeSkin name={name} url={communityImages.get(name)} />
                            <span className="mt-2 flex items-center gap-1.5">
                              <span
                                className="min-w-0 flex-1 break-words text-sm font-bold leading-snug [overflow-wrap:anywhere]"
                                title={name}
                              >
                                <Highlight text={name} query={debouncedSkinQuery} />
                              </span>
                              {ddstatsSkinSet.has(name) && (
                                <span
                                  className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-black"
                                  style={{
                                    background: "rgba(255, 210, 63, 0.16)",
                                    color: "var(--accent)",
                                  }}
                                >
                                  新库
                                </span>
                              )}
                            </span>
                          </button>
                          <StarButton
                            active={favSkinNames.has(name)}
                            label={`${favSkinNames.has(name) ? "取消收藏" : "收藏"}皮肤 ${name}`}
                            onToggle={() => toggleSkinFavorite(name, "community")}
                            className="absolute right-1 top-1"
                          />
                        </div>
                        <CopyButton
                          name={name}
                          copied={copiedKey === `skin:${name}`}
                          onCopy={() =>
                            copyText(name, `skin:${name}`, `已复制皮肤名 ${name}`)
                          }
                          compact
                          className="mt-2 w-full"
                        />
                      </li>
                    ))}
                  </ul>
                  {communityVisible < communitySkins.length && (
                    <button
                      type="button"
                      onClick={() =>
                        setCommunityVisible((value) => value + COMMUNITY_PAGE_SIZE)
                      }
                      className="pressable mt-4 w-full rounded-full py-3 text-base font-black"
                      style={{
                        background: "var(--surface)",
                        border: "2px solid var(--accent)",
                        color: "var(--accent)",
                      }}
                    >
                      显示更多（还剩{" "}
                      <span className="num">{communitySkins.length - communityVisible}</span> 个）
                    </button>
                  )}
                </>
              )}
            </section>
          )}
              {pageFooter}
            </div>
          </div>
          <div {...panelProps("favorites")}>
            <div
              className="mx-auto w-full max-w-3xl px-4 pb-8 pt-4 transition-opacity duration-300"
              style={{ opacity: refresh.isPending ? 0.55 : 1 }}
            >
<section key="favorites" aria-label="我的收藏">
              <div className="flex items-center justify-between gap-3">
                <h2 className="flex min-w-0 items-center gap-2 text-lg font-black">
                  <span style={{ color: "var(--accent)" }}>
                    <Icon path={ICONS.star} className="h-6 w-6" />
                  </span>
                  收藏的服务器
                  <span className="num text-sm font-bold" style={{ color: "var(--dim)" }}>
                    {favorites.servers.length} 台
                  </span>
                </h2>
                {miniRefreshButton("收藏")}
              </div>
              {favorites.servers.length === 0 ? (
                <EmptyState
                  icon={ICONS.star}
                  title="还没收藏服务器"
                  hint="在服务器列表里点星标，常去的服就收在这里，人数地图实时更新。"
                >
                  <button
                    type="button"
                    onClick={() => setTab("servers")}
                    className="pressable rounded-full px-5 py-2 font-black"
                    style={{ background: "var(--accent)", color: "var(--on-accent)" }}
                  >
                    去服务器页看看
                  </button>
                </EmptyState>
              ) : (
                <ul className="mt-3 space-y-2">
                  {favorites.servers.map((fav) => {
                    const live = liveByAddress.get(fav.address);
                    if (live) {
                      return (
                        <ServerRow
                          key={fav.address}
                          server={live.server}
                          kindLabel={live.kind === "official" ? "官方 CHN" : "社区中国服"}
                          {...serverRowProps(live.server)}
                          onToggleFavorite={toggleServerFavoriteUndo}
                        />
                      );
                    }
                    return (
                      <li key={fav.address} className="panel flex items-center gap-3 px-3.5 py-3">
                        <div className="min-w-0 flex-1">
                          <p className="break-words text-base font-black leading-snug">{fav.name}</p>
                          <p className="mt-0.5 text-sm" style={{ color: "var(--dim)" }}>
                            现在不在中国服列表里（可能关服或换了地址）
                            {fav.map ? ` · 收藏时地图 ${fav.map}` : ""}
                          </p>
                          <p className="num mt-0.5 text-sm" style={{ color: "var(--dim)" }}>
                            {fav.address}
                          </p>
                        </div>
                        <button
                          type="button"
                          aria-label={`复制服务器地址 ${fav.address}`}
                          onClick={() =>
                            copyText(fav.address, `addr:${fav.address}`, `已复制地址 ${fav.address}`)
                          }
                          className="pressable flex h-11 shrink-0 items-center gap-1.5 rounded-full px-3.5 text-sm font-black"
                          style={{
                            background:
                              copiedKey === `addr:${fav.address}`
                                ? "var(--grass)"
                                : "var(--surface-2)",
                            border: "2px solid var(--border)",
                            color:
                              copiedKey === `addr:${fav.address}` ? "#0d2b05" : "var(--text)",
                          }}
                        >
                          <Icon
                            path={copiedKey === `addr:${fav.address}` ? ICONS.check : ICONS.copy}
                            className="h-4 w-4"
                          />
                          {copiedKey === `addr:${fav.address}` ? "已复制" : "复制地址"}
                        </button>
                        <StarButton
                          active
                          label={`取消收藏服务器 ${fav.name}`}
                          onToggle={() => {
                            removeFavoriteMutate({ kind: "server", key: fav.address });
                            showToast("已取消收藏服务器", "info", () =>
                              addFavoriteMutate({
                                kind: "server",
                                name: fav.name,
                                address: fav.address,
                                map: fav.map,
                                source: "unknown",
                              }),
                            );
                          }}
                        />
                      </li>
                    );
                  })}
                </ul>
              )}

              <h2 className="mt-7 flex items-center gap-2 text-lg font-black">
                <span style={{ color: "var(--heat)" }}>
                  <Icon path={ICONS.flame} className="h-6 w-6" />
                </span>
                收藏的皮肤
                <span className="num text-sm font-bold" style={{ color: "var(--dim)" }}>
                  {favorites.skins.length} 个
                </span>
              </h2>
              {favorites.skins.length === 0 ? (
                <EmptyState
                  icon={ICONS.star}
                  title="还没收藏皮肤"
                  hint="在皮肤页点星标，喜欢的皮肤就收在这里。"
                >
                  <button
                    type="button"
                    onClick={() => setTab("skins")}
                    className="pressable rounded-full px-5 py-2 font-black"
                    style={{ background: "var(--accent)", color: "var(--on-accent)" }}
                  >
                    去皮肤页看看
                  </button>
                </EmptyState>
              ) : (
                <ul className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
                  {favorites.skins.map((skin, index) => (
                    <li
                      key={skin.name}
                      className="panel card-in p-2.5"
                      style={{ animationDelay: `${Math.min(index, 12) * 30}ms` }}
                    >
                      <div className="relative">
                        <button
                          type="button"
                          className="pressable block w-full rounded-xl text-left"
                          aria-label={`查看皮肤 ${skin.name} 大图`}
                          onClick={() => openFavoriteSkinDetail(index)}
                        >
                          <TeeSkin name={skin.name} url={favoriteSkinImages.get(skin.name)} />
                          <span className="mt-2 block break-words text-sm font-bold leading-snug [overflow-wrap:anywhere]" title={skin.name}>
                            {skin.name}
                          </span>
                        </button>
                        <StarButton
                          active
                          label={`取消收藏皮肤 ${skin.name}`}
                          onToggle={() => toggleSkinFavorite(skin.name, skin.source, true)}
                          className="absolute right-1 top-1"
                        />
                      </div>
                      <p className="mt-0.5 text-xs" style={{ color: "var(--dim)" }}>
                        {sourceLabel(skin.source)}
                      </p>
                      <CopyButton
                        name={skin.name}
                        copied={copiedKey === `skin:${skin.name}`}
                        onCopy={() =>
                          copyText(skin.name, `skin:${skin.name}`, `已复制皮肤名 ${skin.name}`)
                        }
                        compact
                        className="mt-2 w-full"
                      />
                    </li>
                  ))}
                </ul>
              )}
            </section>
              {pageFooter}
            </div>
          </div>
          <div {...panelProps("profile")}>
            <div className="mx-auto w-full max-w-3xl px-4 pb-8 pt-4">
              <ProfilePanel
                isActive={tab === "profile"}
                copiedKey={copiedKey}
                onCopy={copyText}
                favSkinNames={favSkinNames}
                onToggleSkinFavorite={toggleSkinFavorite}
                onOpenSkinDetail={(name, source, note) =>
                  setDetail({ items: [{ name, source, note }], index: 0 })
                }
                showToast={showToast}
                onOpenSettings={() => setSettingsOpen(true)}
              />
              <footer className="mt-8 text-center text-xs" style={{ color: "var(--dim)" }}>
                数据来源：
                <a
                  href="https://ddnet.org/players/"
                  target="_blank"
                  rel="noreferrer"
                  className="-my-2.5 inline-flex min-h-[44px] min-w-[44px] items-center justify-center px-1.5 underline underline-offset-2"
                >
                  DDNet 玩家分数
                </a>
                {" · "}
                <a
                  href="https://master1.ddnet.org/ddnet/15/servers.json"
                  target="_blank"
                  rel="noreferrer"
                  className="-my-2.5 inline-flex min-h-[44px] min-w-[44px] items-center justify-center px-1.5 underline underline-offset-2"
                >
                  DDNet 服务器列表
                </a>
              </footer>
            </div>
          </div>
        </div>
      </div>
      {/* 底部导航占位（导航本身 fixed，含安全区） */}
      <div className="h-16 shrink-0 pb-safe" style={{ boxSizing: "content-box" }} aria-hidden="true" />

      {/* 底部大按钮导航，带滑动指示器 */}
      <nav
        className="fixed inset-x-0 bottom-0 z-40 pb-safe"
        style={{ background: "var(--surface)", borderTop: "2px solid var(--border)" }}
        aria-label="板块切换"
      >
        <div
          ref={navInnerRef}
          className="relative mx-auto grid w-full max-w-3xl touch-none select-none grid-cols-4"
          onPointerDown={onNavPointerDown}
          onPointerMove={onNavPointerMove}
          onPointerUp={onNavPointerEnd}
          onPointerCancel={onNavPointerEnd}
          onClickCapture={suppressClickAfterDrag}
        >
          <span
            ref={capsuleRef}
            aria-hidden="true"
            className="pointer-events-none absolute left-0 top-0 h-full w-1/4"
            style={{ transform: `translateX(${initialIndex * 100}%)` }}
          >
            <span
              className="absolute inset-x-1.5 inset-y-1 block rounded-full"
              style={{ background: "var(--surface-2)", border: "2px solid var(--accent)" }}
            />
          </span>
          {(
            [
              ["servers", "服务器", ICONS.server],
              ["skins", "皮肤", ICONS.grid],
              ["favorites", "收藏", ICONS.star],
              ["profile", "我的", ICONS.user],
            ] as [Tab, string, string][]
          ).map(([value, label, icon], index) => (
            <button
              key={value}
              ref={(el) => {
                navButtonRefs.current[index] = el;
              }}
              type="button"
              onClick={(event) => {
                setTab(value);
                // 指针点按后放掉焦点（键盘 Enter 切换时保留焦点位置）
                if (document.documentElement.dataset.inputModality !== "keyboard") {
                  event.currentTarget.blur();
                }
              }}
              aria-pressed={tab === value}
              aria-label={label}
              className="nav-tab relative z-10 flex h-16 items-center justify-center whitespace-nowrap text-xs font-black sm:text-sm"
            >
              <span
                ref={(el) => {
                  navItemRefs.current[index] = el;
                }}
                className="nav-item-inner flex flex-col items-center justify-center gap-0.5"
              >
                <span className="relative">
                  <Icon path={icon} className="h-6 w-6" />
                  {value === "favorites" &&
                    favorites.servers.length + favorites.skins.length > 0 && (
                      <span
                        key={favorites.servers.length + favorites.skins.length}
                        className="badge-pop num absolute -right-3 -top-1.5 rounded-full px-1.5 text-[10px] font-black leading-4"
                        style={{ background: "var(--accent)", color: "var(--on-accent)" }}
                      >
                        {favorites.servers.length + favorites.skins.length}
                      </span>
                    )}
                </span>
                {label}
              </span>
            </button>
          ))}
        </div>
      </nav>

      {/* Toast 提示 */}
      <div
        className="pointer-events-none fixed inset-x-0 bottom-24 z-[60] flex flex-col items-center gap-2 px-4"
        aria-live="polite"
      >
        {toasts.map((toast) => (
          <div
            key={toast.id}
            className="toast-in pointer-events-auto flex max-w-full items-center gap-2.5 rounded-full py-2.5 pl-4 pr-2.5 text-sm font-bold shadow-lg"
            style={{
              background:
                toast.kind === "error"
                  ? "#5b1f24"
                  : toast.kind === "info"
                    ? "var(--surface-2)"
                    : "#173d0d",
              border: `2px solid ${
                toast.kind === "error"
                  ? "#ff6b6b"
                  : toast.kind === "info"
                    ? "var(--border)"
                    : "var(--grass)"
              }`,
              color: "var(--text)",
            }}
            role="status"
          >
            <span
              style={{
                color:
                  toast.kind === "error"
                    ? "#ff6b6b"
                    : toast.kind === "info"
                      ? "var(--dim)"
                      : "var(--grass)",
              }}
            >
              <Icon
                path={toast.kind === "error" ? ICONS.close : ICONS.check}
                className="h-4 w-4"
              />
            </span>
            <span className="min-w-0 break-words">{toast.text}</span>
            {toast.undo && (
              <button
                type="button"
                className="pressable min-h-11 shrink-0 rounded-full px-4 py-2 font-black"
                style={{ background: "var(--accent)", color: "var(--on-accent)" }}
                onClick={() => {
                  toast.undo?.();
                  setToasts((current) => current.filter((item) => item.id !== toast.id));
                }}
              >
                撤销
              </button>
            )}
          </div>
        ))}
      </div>

      {updateInfo?.hasUpdate && updateInfo.latest && !updateBannerDismissed && !settingsOpen && (
        <div
          className="fixed inset-x-4 z-40 mx-auto flex max-w-3xl items-center gap-3 rounded-3xl px-4 py-3"
          style={{
            bottom: "calc(env(safe-area-inset-bottom, 0px) + 92px)",
            background: "var(--surface)",
            border: "2px solid var(--accent)",
            color: "var(--text)",
            boxShadow: "0 12px 32px rgba(0,0,0,0.45)",
          }}
          role="status"
        >
          <span className="min-w-0 flex-1">
            <span className="block text-base font-black">
              有新版 {updateInfo.latest.versionName}
            </span>
            <span className="mt-0.5 block break-words text-sm leading-snug" style={{ color: "var(--dim)" }}>
              {updateInfo.latest.notes || "点开看看更新内容"}
            </span>
          </span>
          <button
            type="button"
            className="pressable min-h-[44px] shrink-0 rounded-full px-4 py-2 text-sm font-black"
            style={{ background: "var(--accent)", color: "var(--on-accent)" }}
            onClick={() => {
              setSettingsInitialView("update");
              setSettingsOpen(true);
            }}
          >
            去更新
          </button>
          <button
            type="button"
            aria-label="忽略这个新版"
            className="pressable flex h-[44px] w-[44px] shrink-0 items-center justify-center rounded-full"
            style={{ color: "var(--dim)" }}
            onClick={() => {
              if (updateInfo.latest) dismissUpdate(updateInfo.latest.versionCode);
              setUpdateBannerDismissed(true);
            }}
          >
            <Icon path={ICONS.close} className="h-5 w-5" />
          </button>
        </div>
      )}

      {settingsOpen && (
        <SettingsPanel
          initialView={settingsInitialView}
          onClose={() => {
            setSettingsOpen(false);
            setSettingsInitialView("main");
          }}
          showToast={showToast}
          onLoggedIn={(nickname, verified) => {
            setSettingsOpen(false);
            onLoggedIn(nickname, verified);
          }}
        />
      )}

      {detail && (
        <SkinDetail
          items={detail.items}
          index={detail.index}
          onIndexChange={(index) => setDetail((current) => (current ? { ...current, index } : current))}
          onClose={() => setDetail(null)}
          copiedKey={copiedKey}
          onCopy={copyText}
          favSkinNames={favSkinNames}
          onToggleFavorite={toggleSkinFavorite}
          showToast={showToast}
        />
      )}
    </div>
  );
}

function formatCount(value: number): string {
  return value.toLocaleString("zh-CN");
}

/** 统计大数字按位数缩字号：三格等宽，#20,609 这类长数字不许被卡片裁掉。 */
function statFontSize(text: string): number {
  const len = text.length;
  if (len <= 5) return 24;
  if (len === 6) return 21;
  if (len === 7) return 19;
  if (len === 8) return 17;
  if (len === 9) return 15;
  return 13;
}

/**
 * 昵称登录表单（登录页 / 主页未登录 / 换号共用）：DDNet 没有账号密码，
 * 昵称就是身份。登录时先查分数接口校验：查到直接绑定；没查到如实提示
 * 检查拼写和大小写，但允许仍绑定（verified=false，主页标注未查到）；
 * 网络没查成也允许绑定，不把人拦死在登录页。
 */
function LoginForm({
  onLoggedIn,
  submitLabel = "登录",
}: {
  onLoggedIn: (nickname: string, verified: boolean) => void;
  submitLabel?: string;
}) {
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [pending, setPending] = useState<{ name: string; kind: "notfound" | "network" } | null>(
    null,
  );

  const bind = async (name: string, verified: boolean) => {
    setChecking(true);
    try {
      await api.setProfile({ nickname: name, verified });
      onLoggedIn(name, verified);
    } catch {
      setError("没保存上，再试一次");
    } finally {
      setChecking(false);
    }
  };

  const onSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    // await 之后 event.currentTarget 会变空，先把表单元素存下来再用。
    const form = event.currentTarget;
    const name = input.trim();
    if (!name) {
      setError("先填你的游戏昵称");
      return;
    }
    setError(null);
    setPending(null);
    setChecking(true);
    try {
      const result = await api.checkNickname({ nickname: name });
      if (result.found) {
        await bind(name, true);
        return;
      }
      setPending({ name, kind: result.error ? "network" : "notfound" });
    } catch {
      setPending({ name, kind: "network" });
    } finally {
      setChecking(false);
    }
    if (document.documentElement.dataset.inputModality !== "keyboard") {
      (form.querySelector("input") as HTMLInputElement | null)?.blur();
    }
  };

  return (
    <form onSubmit={(event) => void onSubmit(event)}>
      <label className="relative block">
        <span className="sr-only">游戏昵称</span>
        <span
          className="pointer-events-none absolute left-4 top-1/2 -translate-y-1/2"
          style={{ color: "var(--dim)" }}
        >
          <Icon path={ICONS.user} className="h-5 w-5" />
        </span>
        <input
          name="nickname"
          value={input}
          onChange={(event) => {
            setInput(event.target.value);
            setError(null);
            setPending(null);
          }}
          placeholder="你的游戏昵称"
          aria-label="游戏昵称"
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          className="w-full rounded-full py-3 pl-12 pr-4 text-base outline-none"
          style={{
            background: "var(--bg)",
            border: `2px solid ${error ? "#ff6b6b" : "var(--border)"}`,
            color: "var(--text)",
          }}
        />
      </label>
      {error && (
        <p className="mt-2 text-sm font-bold" style={{ color: "#ff6b6b" }} role="alert">
          {error}
        </p>
      )}
      {pending ? (
        <div
          className="card-in mt-3 rounded-2xl px-4 py-3 text-left"
          style={{ background: "rgba(255, 159, 46, 0.14)", border: "2px solid var(--heat)" }}
          role="alert"
        >
          <p className="text-sm font-bold leading-snug" style={{ color: "var(--heat)" }}>
            {pending.kind === "notfound"
              ? `没查到「${pending.name}」的分数记录`
              : "网络没查成，还不能确认这个昵称"}
          </p>
          <p className="mt-1 text-sm leading-snug" style={{ color: "var(--dim)" }}>
            {pending.kind === "notfound"
              ? "检查一下拼写和大小写，要和游戏里一模一样。只玩社区服、还没在官方服通关也会查不到，可以仍绑定，主页会标注未查到。"
              : "可以先绑定，网络恢复后主页会自动刷新数据。"}
          </p>
          <div className="mt-3 flex gap-2">
            <button
              type="button"
              disabled={checking}
              onClick={() => void bind(pending.name, false)}
              className="pressable min-h-[44px] flex-1 rounded-full px-4 py-2.5 font-black disabled:opacity-50"
              style={{ background: "var(--accent)", color: "var(--on-accent)" }}
            >
              {checking ? "绑定中" : "仍绑定这个昵称"}
            </button>
            <button
              type="button"
              disabled={checking}
              onClick={() => setPending(null)}
              className="chip pressable min-h-[44px] px-4 py-2.5 text-sm disabled:opacity-50"
            >
              改一下
            </button>
          </div>
        </div>
      ) : (
        <button
          type="submit"
          disabled={checking}
          className="pressable mt-3 min-h-[52px] w-full rounded-full px-5 py-3 text-lg font-black disabled:opacity-60"
          style={{ background: "var(--accent)", color: "var(--on-accent)" }}
        >
          {checking ? "正在查这个昵称…" : submitLabel}
        </button>
      )}
      <p className="mt-2.5 text-center text-xs leading-snug" style={{ color: "var(--dim)" }}>
        DDNet 没有密码，昵称就是身份 · 大小写要和游戏里一致
      </p>
    </form>
  );
}

/** 首次打开的登录页：星空计分牌 + 草地带，和主页同一套样子；可跳过先逛。 */
function LoginScreen({
  onLoggedIn,
  onSkip,
}: {
  onLoggedIn: (nickname: string, verified: boolean) => void;
  onSkip: () => void;
}) {
  const skinImages = useSkinImages(
    useMemo(() => [{ name: "default", source: "normal" as const }], []),
    true,
  );
  return (
    <div
      className="flex h-dvh flex-col overflow-y-auto"
      style={{ background: "var(--bg)", color: "var(--text)" }}
    >
      <SafeAreaTopScrim />
      <main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center px-4 py-8">
        <section
          className="panel scoreboard card-in overflow-hidden"
          aria-label="登录 TeeVid"
        >
          <div className="px-5 pb-5 pt-6 text-center">
            <div className="mx-auto w-40">
              <TeeSkin name="default" url={skinImages.get("default")} hero bare />
            </div>
            <p className="text-sm font-black tracking-wide" style={{ color: "var(--accent)" }}>TeeVid</p>
            <h1 className="mt-1 text-[26px] font-black leading-tight">登录你的主页</h1>
            <p
              className="mx-auto mt-1.5 max-w-xs text-sm leading-snug"
              style={{ color: "var(--dim)" }}
            >
              填上游戏昵称，皮肤、在不在线、总分排名和好友，打开就是你的。
            </p>
            <div className="mt-5 text-left">
              <LoginForm onLoggedIn={onLoggedIn} />
            </div>
          </div>
          <div className="grass-strip" aria-hidden="true" />
        </section>
        <button
          type="button"
          onClick={onSkip}
          className="pressable mx-auto mt-4 min-h-[44px] rounded-full px-5 py-2.5 text-sm font-black"
          style={{ color: "var(--dim)" }}
        >
          先逛逛服务器和皮肤
        </button>
      </main>
    </div>
  );
}

/** 设置开关：整行可点，44px 以上，状态靠颜色+位置双通道。 */
function SettingToggle({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className="pressable pressable-soft flex w-full items-center gap-3 px-4 py-3 text-left"
    >
      <span className="min-w-0 flex-1">
        <span className="block text-base font-bold">{label}</span>
        <span className="mt-0.5 block text-sm leading-snug" style={{ color: "var(--dim)" }}>
          {hint}
        </span>
      </span>
      <span
        aria-hidden="true"
        className="relative h-8 w-14 shrink-0 rounded-full"
        style={{
          background: checked ? "var(--grass)" : "var(--surface-2)",
          border: `2px solid ${checked ? "var(--grass)" : "var(--border)"}`,
          transition: "background-color 0.2s ease, border-color 0.2s ease",
        }}
      >
        <span
          className="absolute top-1/2 h-6 w-6 rounded-full"
          style={{
            left: 2,
            background: checked ? "#0d2b05" : "var(--dim)",
            transform: `translate(${checked ? 24 : 0}px, -50%)`,
            transition: "transform 0.22s cubic-bezier(0.34, 1.4, 0.64, 1)",
          }}
        />
      </span>
    </button>
  );
}

function SettingsGroup({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section aria-label={title} className="mt-6">
      <h3 className="px-1 text-sm font-black tracking-wide" style={{ color: "var(--dim)" }}>
        {title}
      </h3>
      <div className="panel mt-2 divide-y overflow-hidden" style={{ borderColor: "var(--border)" }}>
        {children}
      </div>
    </section>
  );
}

/**
 * 设置页：从「我的」右上角齿轮进入，不占底部导航。
 * 账号（登录/换号/退出）、提醒开关、数据（刷新间隔/线路/清缓存）、
 * 关于（版本/开源声明）四组；设置存本地，重启保留，提醒开关真实接后台服务。
 */
function SettingsPanel({
  onClose,
  showToast,
  onLoggedIn,
  initialView = "main",
}: {
  onClose: () => void;
  initialView?: "main" | "update";
  showToast: (text: string, kind?: Toast["kind"], undo?: () => void) => void;
  onLoggedIn: (nickname: string, verified: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [view, setView] = useState<"main" | "license" | "update">(initialView);
  const [updateState, setUpdateState] = useState<UpdateState>(() => storedUpdateState());
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [downloadState, setDownloadState] = useState<UpdateDownloadState>({
    phase: "idle", downloaded: 0, total: 0, error: "",
  });
  const downloadingUpdate = downloadState.phase === "downloading";
  // 原生层 app 内下载进度回调
  useEffect(() => {
    window.__teevidUpdateProgress = (json: string) => {
      const next = parseDownloadEvent(json);
      if (next) setDownloadState(next);
    };
    return () => { delete window.__teevidUpdateProgress; };
  }, []);
  const [showSwitch, setShowSwitch] = useState(false);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const profileQuery = useQuery({
    queryKey: ["profile"],
    queryFn: () => api.getProfile({}),
  });
  const settingsQuery = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.getSettings({}),
  });
  const routeQuery = useQuery({
    queryKey: ["route-info"],
    queryFn: () => api.getRouteInfo({}),
  });
  const nickname = profileQuery.data?.nickname ?? null;
  const settings = settingsQuery.data;

  // 系统返回：确认框开着先关框；子页（声明/更新/换号）回设置主页；
  // 设置主页回我的。与页面内返回按钮同一逻辑。
  useEffect(() => {
    return backStack.register(30, () => {
      if (confirmLogout || confirmClear) {
        setConfirmLogout(false);
        setConfirmClear(false);
        return "handled";
      }
      if (showSwitch) {
        setShowSwitch(false);
        return "handled";
      }
      if (view !== "main") {
        setView("main");
        return "handled";
      }
      onClose();
      return "handled";
    });
  }, [view, showSwitch, confirmLogout, confirmClear, onClose]);

  const update = useMutation({
    mutationFn: (args: Partial<{ friendAlerts: boolean; vacancyAlerts: boolean; updateAlerts: boolean; refreshMinutes: number }>) =>
      api.updateSettings(args),
    onSuccess: (next) => {
      queryClient.setQueryData(["settings"], next);
    },
    onError: () => showToast("设置没保存上，再试一次", "error"),
  });
  const logout = useMutation({
    mutationFn: () => api.logout({}),
    onSuccess: () => {
      setShowSwitch(false);
      setConfirmLogout(false);
      queryClient.invalidateQueries({ queryKey: ["auth"] });
      queryClient.invalidateQueries({ queryKey: ["profile"] });
      showToast("已退出登录，好友和收藏都还在", "info");
    },
    onError: () => showToast("退出没成功，再试一次", "error"),
  });
  const clearCache = useMutation({
    mutationFn: () => api.clearCache({}),
    onSuccess: () => {
      setConfirmClear(false);
      queryClient.invalidateQueries({ queryKey: ["overview"] });
      queryClient.invalidateQueries({ queryKey: ["route-info"] });
      queryClient.invalidateQueries({ queryKey: ["skin-images"] });
      showToast("缓存已清，收藏、好友和登录都还在");
    },
    onError: () => showToast("清缓存没成功，再试一次", "error"),
  });

  return (
    <div
      className="settings-in fixed inset-0 z-50 overflow-y-auto overscroll-contain"
      style={{ background: "var(--bg)", color: "var(--text)" }}
      role="dialog"
      aria-label={view === "license" ? "开源声明" : view === "update" ? "检查更新" : "设置"}
    >
      <SafeAreaTopScrim />
      <div className="mx-auto w-full max-w-3xl px-4 pb-10 pt-4">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => (view !== "main" ? setView("main") : onClose())}
            aria-label={view !== "main" ? "返回设置" : "返回我的主页"}
            className="pressable flex h-[44px] w-[44px] shrink-0 items-center justify-center rounded-full"
            style={{
              background: "var(--surface)",
              border: "2px solid var(--border)",
              color: "var(--dim)",
            }}
          >
            <Icon path={ICONS.chevronLeft} className="h-5 w-5" />
          </button>
          <h2 className="flex items-center gap-2 text-xl font-black">
            {view === "main" && (
              <span style={{ color: "var(--accent)" }}>
                <Icon path={ICONS.gear} className="h-6 w-6" />
              </span>
            )}
            {view === "license" ? "开源声明" : view === "update" ? "检查更新" : "设置"}
          </h2>
        </div>

        {view === "update" ? (
          <div className="panel mt-4 px-5 py-5">
            <p className="text-base font-black">
              {updateState.hasUpdate && updateState.latest
                ? `有新版 ${updateState.latest.versionName}`
                : "已经是最新版了"}
            </p>
            <p className="mt-2 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
              当前版本 {updateState.currentVersionName}
              {updateState.latest
                ? ` · 最新版本 ${updateState.latest.versionName}`
                : " · 还没查到最新版本"}
              {updateState.lastCheckedAt
                ? ` · 上次检查 ${new Date(updateState.lastCheckedAt).toLocaleString("zh-CN", { hour12: false })}`
                : " · 还没检查过"}
            </p>
            {updateState.hasUpdate && updateState.latest && (
              <>
                {updateState.latest.notes && (
                  <p className="mt-3 whitespace-pre-line text-[15px] leading-relaxed">
                    {updateState.latest.notes}
                  </p>
                )}
                <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>
                  在 app 内下载，下载完直接拉起安装，不跳浏览器；覆盖装不丢收藏、好友和登录。
                </p>
                {downloadState.phase === "downloading" && (
                  <div className="mt-4" role="status" aria-live="polite">
                    <div className="h-2.5 overflow-hidden rounded-full" style={{ background: "var(--surface)" }}>
                      <div className="h-full rounded-full transition-[width] duration-150"
                        style={{ background: "var(--accent)", width: `${downloadPercent(downloadState) ?? 30}%` }} />
                    </div>
                    <p className="mt-2 text-sm" style={{ color: "var(--dim)" }}>
                      正在 app 内下载 {downloadPercent(downloadState) !== null ? `${downloadPercent(downloadState)}% · ` : ""}
                      {formatBytes(downloadState.downloaded)}
                      {downloadState.total > 0 ? ` / ${formatBytes(downloadState.total)}` : ""}
                    </p>
                  </div>
                )}
                {downloadState.phase === "need-permission" && (
                  <p className="mt-3 text-sm leading-relaxed" style={{ color: "var(--dim)" }}>
                    下载好了。系统还没允许 TeeVid 安装应用：刚打开的设置页里把「允许安装未知应用」打开，
                    回来点「继续安装」就行，不用重新下载。
                  </p>
                )}
                {downloadState.phase === "error" && (
                  <p className="mt-3 text-sm" role="alert" style={{ color: "var(--danger, #ff7a7a)" }}>
                    {downloadState.error || "下载失败"}，可以重试，或复制链接到浏览器下载。
                  </p>
                )}
                {downloadState.phase === "cancelled" && (
                  <p className="mt-3 text-sm" style={{ color: "var(--dim)" }}>已取消下载。</p>
                )}
                <div className="mt-4 flex gap-2">
                  {downloadState.phase === "downloading" ? (
                    <button type="button" className="chip pressable min-h-[44px] flex-1 px-4 py-2.5 text-sm"
                      onClick={() => window.DDNetNative?.cancelUpdateDownload?.()}>
                      取消下载
                    </button>
                  ) : downloadState.phase === "need-permission" || downloadState.phase === "downloaded" ? (
                    <button type="button"
                      className="pressable min-h-[44px] flex-1 rounded-full px-4 py-2.5 text-sm font-black"
                      style={{ background: "var(--accent)", color: "var(--on-accent)" }}
                      onClick={() => {
                        const ok = window.DDNetNative?.installDownloadedUpdateBridge?.() ?? false;
                        if (!ok) setDownloadState({ phase: "idle", downloaded: 0, total: 0, error: "" });
                      }}>
                      继续安装
                    </button>
                  ) : (
                    <button type="button"
                      className="pressable min-h-[44px] flex-1 rounded-full px-4 py-2.5 text-sm font-black"
                      style={{ background: "var(--accent)", color: "var(--on-accent)" }}
                      onClick={() => {
                        const latest = updateState.latest;
                        if (!latest) return;
                        setDownloadState({ phase: "downloading", downloaded: 0, total: 0, error: "" });
                        let ok = false;
                        try {
                          ok = window.DDNetNative?.downloadUpdate?.(
                            latest.apkUrl, `TeeVid-${latest.versionName}.apk`) ?? false;
                        } catch { ok = false; }
                        if (!ok) setDownloadState({ phase: "error", downloaded: 0, total: 0,
                          error: "下载没拉起来" });
                      }}>
                      {downloadState.phase === "error" ? "重试下载" : `在 app 内下载并安装 ${updateState.latest.versionName}`}
                    </button>
                  )}
                  <button type="button" className="chip pressable min-h-[44px] px-4 py-2.5 text-sm"
                    onClick={() => {
                      const latest = updateState.latest;
                      if (!latest) return;
                      let ok = false;
                      try { ok = window.DDNetNative?.copyText(latest.apkUrl) ?? false; } catch { ok = false; }
                      showToast(ok ? "下载链接已复制" : "复制失败", ok ? "success" : "error");
                    }}>
                    复制链接
                  </button>
                </div>
              </>
            )}
            <button
              type="button"
              disabled={checkingUpdate}
              className="chip pressable mt-4 min-h-[44px] w-full px-4 py-2.5 text-sm disabled:opacity-50"
              onClick={async () => {
                setCheckingUpdate(true);
                const next = await checkForUpdate(true);
                setUpdateState(next);
                setCheckingUpdate(false);
                showToast(
                  !next.checked
                    ? "没查成，网络或清单暂时拉不到，过会儿再试"
                    : next.hasUpdate && next.latest
                      ? `有新版 ${next.latest.versionName}`
                      : "已经是最新版了",
                  next.checked ? "success" : "error",
                );
              }}
            >
              {checkingUpdate ? "正在检查…" : "手动检查更新"}
            </button>
          </div>
        ) : view === "license" ? (
          <div className="panel mt-4 px-5 py-5 text-[15px] leading-relaxed">
            <p className="text-base font-black">先说清：这是非官方小工具</p>
            <p className="mt-2" style={{ color: "var(--dim)" }}>
              这个 app 是个人做的小工具，不是 DDNet 官方出品，也没和 DDNet
              官方有任何合作关系。查服务器、皮肤、分数和好友在线，数据都是实时从下面这些公开来源拉的：
            </p>
            <ul className="mt-3 list-disc space-y-1.5 pl-5" style={{ color: "var(--dim)" }}>
              <li>DDNet 官方服务器列表（master1～master4.ddnet.org）和玩家分数接口（ddnet.org）</li>
              <li>DDNet 官方皮肤库（skins.ddnet.org，含社区皮肤目录）</li>
              <li>DDStats 皮肤库与玩家接口（skins.ddstats.tw / ddstats.tw，官方不通时的备用源）</li>
            </ul>
            <p className="mt-4 text-base font-black">皮肤和名字归谁</p>
            <p className="mt-2" style={{ color: "var(--dim)" }}>
              每张皮肤的版权归它的原作者，app 里只是展示和提供下载，收藏的也只是皮肤名字。DDNet
              的名称和图标归 DDNet 项目所有，桌面图标现在临时借用官方图标，以后会换成自己的。DDNet
              本身是开源游戏，源码在 github.com/ddnet/ddnet。
            </p>
            <p className="mt-4 text-base font-black">用到的开源组件</p>
            <ul className="mt-2 list-disc space-y-1.5 pl-5" style={{ color: "var(--dim)" }}>
              <li>React 19.2.5、React DOM 19.2.5 — MIT 许可</li>
              <li>TanStack Query 5.100.10 — MIT 许可</li>
              <li>Tailwind CSS 4.1.13 — MIT 许可</li>
              <li>bun-plugin-tailwind 0.0.15（打包时用）— MIT 许可</li>
            </ul>
            <p className="mt-3" style={{ color: "var(--dim)" }}>
              上面这些组件的许可都是 MIT：可以用、可以改、可以分发，但要保留版权声明，出了问题原作者不负责。这个
              这个 app 自己的代码已在 GitHub 开源（github.com/lasu76603-crypto/tee-vid），同样按 MIT 许可。
            </p>
            <p className="mt-4 text-base font-black">你的数据放哪</p>
            <p className="mt-2" style={{ color: "var(--dim)" }}>
              登录昵称、收藏、好友和设置都只存在你手机里，不上传到任何服务器。DDNet
              没有账号密码，所以这里也没有密码可存。清缓存只清数据缓存，不动收藏、好友和登录。
            </p>
          </div>
        ) : (
          <>
            <SettingsGroup title="账号">
              {nickname ? (
                <>
                  <div className="flex items-center gap-2 px-4 py-3.5">
                    <span style={{ color: "var(--grass)" }}>
                      <Icon path={ICONS.check} className="h-5 w-5" />
                    </span>
                    <span className="min-w-0 flex-1 break-words text-base font-bold leading-snug">
                      已登录 {nickname}
                      {profileQuery.data && !profileQuery.data.verified
                        ? " · 未查到分数记录"
                        : ""}
                    </span>
                  </div>
                  <div className="flex gap-2 px-4 py-3">
                    <button
                      type="button"
                      onClick={() => {
                        setShowSwitch((value) => !value);
                        setConfirmLogout(false);
                      }}
                      aria-expanded={showSwitch}
                      className="chip pressable min-h-[44px] flex-1 px-4 py-2.5 text-sm"
                    >
                      换号
                    </button>
                    {confirmLogout ? (
                      <button
                        type="button"
                        onClick={() => logout.mutate()}
                        disabled={logout.isPending}
                        className="pressable min-h-[44px] flex-1 rounded-full px-4 py-2.5 text-sm font-black disabled:opacity-50"
                        style={{ background: "#ff6b6b", color: "#2b0505" }}
                      >
                        {logout.isPending ? "退出中" : "确认退出"}
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setConfirmLogout(true);
                          setShowSwitch(false);
                        }}
                        className="chip pressable min-h-[44px] flex-1 px-4 py-2.5 text-sm"
                      >
                        退出登录
                      </button>
                    )}
                  </div>
                  {showSwitch && (
                    <div className="px-4 py-4">
                      <p className="text-base font-black">换绑昵称</p>
                      <p className="mt-1 text-sm leading-snug" style={{ color: "var(--dim)" }}>
                        手动加的好友保留，常一起玩的伙伴按新昵称更新。
                      </p>
                      <div className="mt-3">
                        <LoginForm onLoggedIn={onLoggedIn} submitLabel="换绑并登录" />
                      </div>
                    </div>
                  )}
                </>
              ) : (
                <div className="px-4 py-4">
                  <p className="text-base font-black">登录你的主页</p>
                  <p className="mt-1 text-sm leading-snug" style={{ color: "var(--dim)" }}>
                    填游戏昵称登录，不用密码。登录后打开 app 直接显示你的主页。
                  </p>
                  <div className="mt-3">
                    <LoginForm onLoggedIn={onLoggedIn} />
                  </div>
                </div>
              )}
            </SettingsGroup>

            <SettingsGroup title="提醒">
              {settings ? (
                <>
                  <SettingToggle
                    label="好友上线提醒"
                    hint="手动加的好友刚上线时弹一条通知"
                    checked={settings.friendAlerts}
                    onChange={(next) => update.mutate({ friendAlerts: next })}
                  />
                  <SettingToggle
                    label="更新提醒"
                    hint="有新版时弹一条通知，打开 app 也会提醒"
                    checked={settings.updateAlerts}
                    onChange={(next) => update.mutate({ updateAlerts: next })}
                  />
                  <SettingToggle
                    label="收藏服空位提醒"
                    hint="收藏的服务器刚空出位置时弹一条通知"
                    checked={settings.vacancyAlerts}
                    onChange={(next) => update.mutate({ vacancyAlerts: next })}
                  />
                </>
              ) : (
                <p className="px-4 py-4 text-sm" style={{ color: "var(--dim)" }}>
                  正在读设置…
                </p>
              )}
            </SettingsGroup>

            <SettingsGroup title="数据">
              <div className="px-4 py-3.5">
                <p className="text-base font-bold">刷新间隔</p>
                <p className="mt-0.5 text-sm leading-snug" style={{ color: "var(--dim)" }}>
                  服务器和皮肤数据自动更新、后台提醒检查的节奏
                </p>
                <div className="mt-3 grid grid-cols-4 gap-2" role="group" aria-label="刷新间隔">
                  {[1, 3, 5, 10].map((minutes) => (
                    <button
                      key={minutes}
                      type="button"
                      aria-pressed={settings?.refreshMinutes === minutes}
                      onClick={() => update.mutate({ refreshMinutes: minutes })}
                      className="chip pressable min-h-[44px] px-2 py-2 text-sm"
                      data-active={settings?.refreshMinutes === minutes}
                    >
                      {minutes} 分钟
                    </button>
                  ))}
                </div>
              </div>
              <div className="flex items-center gap-3 px-4 py-3.5">
                <span className="min-w-0 flex-1">
                  <span className="block text-base font-bold">当前线路</span>
                  <span className="mt-0.5 block text-sm leading-snug" style={{ color: "var(--dim)" }}>
                    {routeQuery.data?.host
                      ? `${routeQuery.data.host} · 上次 ${routeQuery.data.ms} 毫秒，四条线路自动选快的`
                      : "还没测速，拉一次服务器数据就知道了"}
                  </span>
                </span>
              </div>
              <div className="px-4 py-3.5">
                {confirmClear ? (
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => clearCache.mutate()}
                      disabled={clearCache.isPending}
                      className="pressable min-h-[44px] flex-1 rounded-full px-4 py-2.5 text-sm font-black disabled:opacity-50"
                      style={{ background: "#ff6b6b", color: "#2b0505" }}
                    >
                      {clearCache.isPending ? "清理中" : "确认清缓存"}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmClear(false)}
                      className="chip pressable min-h-[44px] px-4 py-2.5 text-sm"
                    >
                      先不清
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmClear(true)}
                    className="chip pressable min-h-[44px] w-full px-4 py-2.5 text-sm"
                  >
                    清缓存（不动收藏、好友和登录）
                  </button>
                )}
              </div>
            </SettingsGroup>

            <SettingsGroup title="关于">
              <div className="flex items-center gap-3 px-4 py-3.5">
                <span className="min-w-0 flex-1 text-base font-bold">TeeVid</span>
                <span className="num shrink-0 text-sm" style={{ color: "var(--dim)" }}>
                  版本 {CURRENT_VERSION_NAME}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setView("update")}
                className="pressable pressable-soft flex w-full items-center gap-3 px-4 py-3.5 text-left"
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-base font-bold">检查更新</span>
                  <span className="mt-0.5 block text-sm leading-snug" style={{ color: "var(--dim)" }}>
                    {updateState.hasUpdate && updateState.latest
                      ? `有新版 ${updateState.latest.versionName}，点开下载`
                      : updateState.lastCheckedAt
                        ? `上次检查 ${new Date(updateState.lastCheckedAt).toLocaleString("zh-CN", { hour12: false })}`
                        : "看看有没有新版"}
                  </span>
                </span>
                <span style={{ color: "var(--dim)" }}>
                  <Icon path={ICONS.chevronRight} className="h-5 w-5" />
                </span>
              </button>
              <button
                type="button"
                onClick={() => setView("license")}
                className="pressable pressable-soft flex w-full items-center gap-3 px-4 py-3.5 text-left"
              >
                <span className="min-w-0 flex-1">
                  <span className="block text-base font-bold">开源声明</span>
                  <span className="mt-0.5 block text-sm leading-snug" style={{ color: "var(--dim)" }}>
                    数据来源、皮肤版权和用到的开源组件
                  </span>
                </span>
                <span style={{ color: "var(--dim)" }}>
                  <Icon path={ICONS.chevronRight} className="h-5 w-5" />
                </span>
              </button>
            </SettingsGroup>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * 个人主页（「我的」页）：记住的昵称打开直接显示，也能换昵称查别人
 * （查别人不覆盖登录昵称，想换绑再点「换绑为我的昵称」）。
 * 在线状态与分数都实时查官方数据，每分钟自动刷新一次，也可手动刷新；
 * 查无此人 / 只查到一半 / 网络失败都如实显示，不编数、不编皮肤。
 */
function ProfilePanel({
  isActive,
  copiedKey,
  onCopy,
  favSkinNames,
  onToggleSkinFavorite,
  onOpenSkinDetail,
  showToast,
  onOpenSettings,
}: {
  isActive: boolean;
  copiedKey: string | null;
  onCopy: (text: string, key: string, toastText: string) => void;
  favSkinNames: Set<string>;
  onToggleSkinFavorite: (name: string, source: SkinSource) => void;
  onOpenSkinDetail: (name: string, source: SkinSource, note: string) => void;
  showToast: (text: string, kind?: Toast["kind"], undo?: () => void) => void;
  onOpenSettings: () => void;
}) {
  const queryClient = useQueryClient();
  const sectionRef = useRef<HTMLElement>(null);
  const profileQuery = useQuery({
    queryKey: ["profile"],
    queryFn: () => api.getProfile({}),
  });
  const savedNickname = profileQuery.data?.nickname ?? null;
  const savedVerified = profileQuery.data?.verified ?? true;
  const [input, setInput] = useState("");
  const [queriedName, setQueriedName] = useState<string | null>(null);
  const [inputError, setInputError] = useState<string | null>(null);
  const effectiveName = queriedName ?? savedNickname;
  const viewingOther =
    effectiveName !== null && savedNickname !== null && effectiveName !== savedNickname;

  const playerQuery = useQuery({
    queryKey: ["player", effectiveName],
    queryFn: () => api.getPlayer({ name: effectiveName ?? "" }),
    enabled: isActive && effectiveName !== null,
    staleTime: 30_000,
    refetchInterval: isActive && effectiveName !== null ? 60_000 : false,
  });
  // 只认当前查询对象的结果：换昵称查询时旧卡片（自己的主页）绝不冒充
  // 新结果显示，宁可显示「正在查 X」骨架，也不能让人以为搜了没反应。
  const player: Player | undefined =
    playerQuery.data && playerQuery.data.name === effectiveName
      ? playerQuery.data
      : undefined;
  const playerPending =
    effectiveName !== null && (playerQuery.isPending || player === undefined) && !playerQuery.isError;

  const skinImages = useSkinImages(
    useMemo(
      () =>
        player
          ? [{ name: player.skin.name, source: player.skin.source }]
          : [{ name: "default", source: "normal" as const }],
      [player],
    ),
    isActive,
  );

  const saveNickname = useMutation({
    mutationFn: (nickname: string) => api.setProfile({ nickname, verified: true }),
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["auth"] });
      queryClient.invalidateQueries({ queryKey: ["profile"] });
      // 换绑后回到「我的」视角；手动好友保留，伙伴随新昵称的玩家数据更新。
      setQueriedName(null);
      setInput("");
      queryClient.invalidateQueries({ queryKey: ["player", data.nickname] });
      queryClient.invalidateQueries({ queryKey: ["friends-status"] });
      showToast(`已登录 ${data.nickname}，手动好友保留，伙伴按新昵称更新`);
    },
    onError: () => showToast("昵称没保存上，再试一次", "error"),
  });

  const backToMine = () => {
    setQueriedName(null);
    setInput("");
    setInputError(null);
    sectionRef.current
      ?.closest("[data-tab-panel]")
      ?.scrollTo({ top: 0, behavior: prefersReducedMotion() ? "auto" : "smooth" });
  };

  // 系统返回：查别人时回自己主页（与页面内「回我的主页」一致）；
  // 看自己主页时不拦截，交给根页退出判定。
  useEffect(() => {
    return backStack.register(20, () => {
      if (!viewingOther) return null;
      backToMine();
      return "handled";
    });
  });

  const queryName = (name: string) => {
    setInputError(null);
    if (name === effectiveName) {
      playerQuery.refetch();
    } else {
      setQueriedName(name);
    }
    // 结果区在搜索框下方：提交后滚回面板顶部，让「正在查/结果」落在眼前，
    // 不让人搜完还停在好友列表位置以为没显示。
    sectionRef.current
      ?.closest("[data-tab-panel]")
      ?.scrollTo({ top: 0, behavior: prefersReducedMotion() ? "auto" : "smooth" });
  };

  // 点好友看他的主页：只换查询对象，不覆盖记住的昵称；滚回面板顶部看卡片。
  const viewFriend = (name: string) => {
    setInput(name);
    queryName(name);
    sectionRef.current
      ?.closest("[data-tab-panel]")
      ?.scrollTo({ top: 0, behavior: prefersReducedMotion() ? "auto" : "smooth" });
  };

  // 刷新主页时好友在线状态一起刷新
  const refreshAll = () => {
    playerQuery.refetch();
    queryClient.invalidateQueries({ queryKey: ["friends-status"] });
  };

  const onSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const name = input.trim();
    if (!name) {
      setInputError("先填个游戏昵称再查");
      return;
    }
    queryName(name);
    if (document.documentElement.dataset.inputModality !== "keyboard") {
      (event.currentTarget.querySelector("input") as HTMLInputElement | null)?.blur();
    }
  };

  const online = player?.online ?? null;
  const points = player?.points ?? null;
  const partialError = player
    ? player.onlineError && player.pointsError
      ? "在线状态和分数都没拉到"
      : player.onlineError
        ? "在线状态没拉到，下面分数是准的"
        : player.pointsError
          ? "分数没拉到，下面在线状态是准的"
          : null
    : null;

  return (
    <section aria-label="个人主页" ref={sectionRef}>
      <div className="flex items-center justify-between gap-3">
        <h2 className="flex min-w-0 flex-1 items-center gap-1.5 text-[17px] font-black leading-tight">
          <span className="shrink-0" style={{ color: "var(--accent)" }}>
            <Icon path={ICONS.user} className="h-5 w-5" />
          </span>
          <span className="min-w-0 break-words leading-tight [overflow-wrap:anywhere]">
            {viewingOther ? `正在看 ${effectiveName} 的主页` : "我的主页"}
          </span>
        </h2>
        <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          onClick={onOpenSettings}
          aria-label="打开设置"
          className="pressable flex h-[44px] w-[44px] shrink-0 items-center justify-center rounded-full"
          style={{
            background: "var(--surface)",
            border: "2px solid var(--border)",
            color: "var(--dim)",
          }}
        >
          <span className="gear-turn inline-flex">
            <Icon path={ICONS.gear} className="h-5 w-5" />
          </span>
        </button>
        {effectiveName && (
          <button
            type="button"
            onClick={refreshAll}
            disabled={playerQuery.isFetching}
            aria-label="刷新在线状态、分数和好友状态"
            className="pressable flex h-[44px] w-[96px] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-full px-3 text-[13px] font-black disabled:opacity-50"
            style={{
              background: "var(--surface)",
              border: "2px solid var(--border)",
              color: "var(--dim)",
            }}
          >
            <span className={playerQuery.isFetching ? "animate-spin" : ""}>
              <Icon path={ICONS.refresh} className="h-3.5 w-3.5" />
            </span>
            {playerQuery.isFetching ? "刷新中" : "刷新"}
          </button>
        )}
        </div>
      </div>

      <form onSubmit={onSubmit} className="mt-2.5 flex items-stretch gap-2">
        <label className="relative min-w-0 flex-1">
          <span className="sr-only">游戏昵称</span>
          <span
            className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2"
            style={{ color: "var(--dim)" }}
          >
            <Icon path={ICONS.search} className="h-[18px] w-[18px]" />
          </span>
          <input
            name="name"
            required={false}
            value={input}
            onChange={(event) => {
              setInput(event.target.value);
              setInputError(null);
            }}
            placeholder={
              savedNickname ? "换个昵称查查别人" : "填你的游戏昵称，如 deen"
            }
            aria-label="游戏昵称"
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            className="h-full w-full rounded-full py-2 pl-10 pr-3.5 text-base outline-none"
            style={{
              background: "var(--surface)",
              border: `2px solid ${inputError ? "#ff6b6b" : "var(--border)"}`,
              color: "var(--text)",
            }}
          />
        </label>
        <button
          type="submit"
          className="pressable shrink-0 rounded-full px-4 text-[15px] font-black"
          style={{ background: "var(--accent)", color: "var(--on-accent)" }}
        >
          查询
        </button>
      </form>
      {inputError ? (
        <p className="mt-1.5 break-words text-[13px] font-bold leading-snug" style={{ color: "#ff6b6b" }} role="alert">
          {inputError}
        </p>
      ) : (
        <p className="mt-1.5 break-words text-[11px] leading-tight" style={{ color: "var(--dim)" }}>
          昵称大小写要和游戏里一致 · 查别人不覆盖你的登录昵称
        </p>
      )}

      {savedNickname && (
        <div
          className="mt-2.5 flex items-center gap-2 rounded-2xl px-3.5 py-2"
          style={{ background: "var(--surface)", border: "2px solid var(--border)" }}
        >
          <span className="flex min-w-0 flex-1 items-center gap-1.5 text-sm font-bold">
            <span style={{ color: "var(--grass)" }}>
              <Icon path={ICONS.check} className="h-4 w-4" />
            </span>
            <span className="min-w-0 break-words leading-tight [overflow-wrap:anywhere]">
              已登录 {savedNickname}
              {!savedVerified && !points ? " · 未查到分数记录" : ""}
            </span>
          </span>
          {viewingOther ? (
            <button
              type="button"
              onClick={backToMine}
              className="pressable min-h-[44px] shrink-0 rounded-full px-4 py-2 text-sm font-black"
              style={{ background: "var(--accent)", color: "var(--on-accent)" }}
            >
              回到我的主页
            </button>
          ) : (
            <span className="shrink-0 text-xs" style={{ color: "var(--dim)" }}>
              换号 / 退出在右上角设置里
            </span>
          )}
        </div>
      )}
      {profileQuery.isPending || playerPending ? (
        <div className="panel scoreboard mt-3 overflow-hidden" aria-label="正在查询玩家" aria-busy="true">
          <p className="px-4 pt-4 text-sm font-black" style={{ color: "var(--dim)" }} role="status">
            正在查 {effectiveName ?? "你的主页"} 的在线状态和分数…
          </p>
          <div className="flex items-center gap-3 px-4 pt-3 sm:gap-4">
            <div className="skeleton aspect-[3/2] w-28 shrink-0 rounded-xl sm:w-36" />
            <div className="min-w-0 flex-1">
              <div className="skeleton h-7 w-2/3 rounded-full" />
              <div className="skeleton mt-2.5 h-4 w-1/2 rounded-full" />
              <div className="skeleton mt-3 h-8 w-24 rounded-full" />
            </div>
          </div>
          <div className="mt-4 px-4">
            <div className="skeleton h-11 rounded-full" />
          </div>
          <div className="grid grid-cols-3 gap-2 px-4 pb-4 pt-3">
            {[0, 1, 2].map((index) => (
              <div key={index} className="skeleton h-16 rounded-xl" />
            ))}
          </div>
          <div className="grass-strip" aria-hidden="true" />
        </div>
      ) : !effectiveName ? (
        <div className="panel scoreboard mt-3 overflow-hidden text-center">
          <div className="px-4 pb-5 pt-5">
            <div className="mx-auto w-44">
              <TeeSkin name="default" url={skinImages.get("default")} hero bare />
            </div>
            <p className="mt-3 text-lg font-black">登录你的主页</p>
            <p className="mx-auto mt-1 max-w-xs text-sm leading-snug" style={{ color: "var(--dim)" }}>
              填上游戏昵称登录，皮肤小人、现在在不在线、总分排名和好友都在这里，下次打开直接显示。
            </p>
            <button
              type="button"
              onClick={onOpenSettings}
              className="pressable mt-4 min-h-[52px] w-full max-w-sm rounded-full px-5 py-3 text-lg font-black"
              style={{ background: "var(--accent)", color: "var(--on-accent)" }}
            >
              去设置里登录
            </button>
          </div>
          <div className="grass-strip" aria-hidden="true" />
        </div>
      ) : playerQuery.isError && !player ? (
        <EmptyState
          title="这次没查成"
          hint="网络或 DDNet 接口暂时不可用，稍等一下再试。"
        >
          <button
            type="button"
            onClick={() => playerQuery.refetch()}
            className="pressable rounded-full px-5 py-2 font-black"
            style={{ background: "var(--accent)", color: "var(--on-accent)" }}
          >
            重新查询
          </button>
        </EmptyState>
      ) : player && !player.found ? (
        <EmptyState
          title={
            player.onlineError || player.pointsError
              ? "这次没查完整"
              : `没查到「${player.name}」`
          }
          hint={
            player.onlineError || player.pointsError
              ? "有一部分数据没拉到，还不能断定这个昵称不存在，刷新再试。"
              : "他现在不在线，官方服也没有分数记录。检查一下拼写和大小写，或者他还没在官方服通关过。"
          }
        >
          {player.similarOnlineName && (
            <button
              type="button"
              onClick={() => {
                setInput(player.similarOnlineName ?? "");
                queryName(player.similarOnlineName ?? "");
              }}
              className="pressable rounded-full px-5 py-2 font-black"
              style={{ background: "var(--accent)", color: "var(--on-accent)" }}
            >
              查正在线的「{player.similarOnlineName}」
            </button>
          )}
          <button
            type="button"
            onClick={() => playerQuery.refetch()}
            className="chip pressable px-5 py-2 text-sm"
          >
            重新查询
          </button>
        </EmptyState>
      ) : player ? (
        <>
          {partialError && (
            <div
              className="mt-3 flex items-center gap-2.5 rounded-2xl px-3.5 py-2.5 text-sm font-bold"
              style={{
                background: "rgba(255, 159, 46, 0.16)",
                border: "2px solid var(--heat)",
                color: "var(--heat)",
              }}
              role="status"
            >
              <span className="min-w-0 flex-1">{partialError}</span>
              <button
                type="button"
                onClick={() => playerQuery.refetch()}
                disabled={playerQuery.isFetching}
                className="pressable shrink-0 rounded-full px-3.5 py-1.5 font-black disabled:opacity-50"
                style={{ background: "var(--heat)", color: "#3a2403" }}
              >
                重试
              </button>
            </div>
          )}

          <article
            className="panel scoreboard card-in mt-3 overflow-hidden"
            aria-label={`${player.name} 的主页`}
            style={{
              borderColor: online ? "var(--grass)" : undefined,
              opacity: playerQuery.isFetching ? 0.75 : 1,
              transition: "opacity 0.2s ease",
            }}
          >
            <div className="flex items-center gap-3 px-4 pt-5 sm:gap-4">
              <button
                type="button"
                className="pressable relative block w-28 shrink-0 rounded-2xl sm:w-36"
                aria-label={`查看皮肤 ${player.skin.name} 大图`}
                onClick={() =>
                  onOpenSkinDetail(
                    player.skin.name,
                    player.skin.source,
                    `${player.name} 的皮肤`,
                  )
                }
              >
                <TeeSkin
                  name={player.skin.name}
                  url={skinImages.get(player.skin.name)}
                  hero
                  bare
                />
              </button>
              <div className="min-w-0 flex-1">
                <p
                  className={`break-words font-black leading-tight ${
                    player.name.length > 12
                      ? "text-[21px]"
                      : player.name.length > 9
                        ? "text-2xl"
                        : "text-[26px]"
                  }`}
                >
                  {player.name}
                </p>
                {online?.clan && (
                  <p className="mt-1 break-words text-sm leading-snug" style={{ color: "var(--dim)" }}>
                    战队 {online.clan}
                  </p>
                )}
                <p
                  className="mt-1 break-words text-sm leading-snug [overflow-wrap:anywhere]"
                  style={{ color: "var(--dim)" }}
                  title={`皮肤 ${player.skin.name} · ${sourceLabel(player.skin.source)}`}
                >
                  皮肤{" "}
                  <span className="font-bold" style={{ color: "var(--text)" }}>
                    {player.skin.name}
                  </span>{" "}
                  · {sourceLabel(player.skin.source)}
                </p>
                {player.skin.origin !== "online" && (
                  <p className="mt-0.5 break-words text-xs leading-snug" style={{ color: "var(--dim)" }}>
                    {player.skin.origin === "lastSeen"
                      ? "上次在线时用的皮肤"
                      : "没查到他的皮肤，default 示意"}
                  </p>
                )}
                <p className="mt-3">
                  {online ? (
                    <span
                      className="inline-flex items-center gap-2 whitespace-nowrap rounded-full px-3 py-1 text-sm font-black"
                      style={{ background: "var(--grass)", color: "#0d2b05" }}
                    >
                      <span className="online-dot h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: "#0d2b05" }} aria-hidden="true" />
                      {online.isPlayer ? "在线" : "在线 · 旁观中"}
                    </span>
                  ) : (
                    <span
                      className="inline-flex items-center gap-2 whitespace-nowrap rounded-full px-3 py-1 text-sm font-black"
                      style={{
                        background: "var(--surface-2)",
                        border: "2px solid var(--border)",
                        color: "var(--dim)",
                      }}
                    >
                      <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: "var(--dim)" }} aria-hidden="true" />
                      {player.onlineError ? "在线状态未知" : "离线"}
                    </span>
                  )}
                </p>
              </div>
            </div>

            <div className="mt-4 flex items-center gap-2 px-4">
              <CopyButton
                name={player.skin.name}
                copied={copiedKey === `skin:${player.skin.name}`}
                onCopy={() =>
                  onCopy(
                    player.skin.name,
                    `skin:${player.skin.name}`,
                    `已复制皮肤名 ${player.skin.name}`,
                  )
                }
                className="min-w-0 flex-1 px-4"
              />
              <StarButton
                active={favSkinNames.has(player.skin.name)}
                label={`${favSkinNames.has(player.skin.name) ? "取消收藏" : "收藏"}皮肤 ${player.skin.name}`}
                onToggle={() =>
                  onToggleSkinFavorite(player.skin.name, player.skin.source)
                }
              />
            </div>

            <div className="px-4 pb-4 pt-3">
              {online ? (
                <div
                  className="rounded-xl px-3.5 py-3"
                  style={{
                    background: "rgba(105, 219, 79, 0.12)",
                    border: "2px solid var(--grass-dark)",
                  }}
                >
                  <p className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="font-black" style={{ color: "var(--grass)" }}>
                      {online.isPlayer ? "正在玩" : "正在旁观"}
                    </span>
                    <span
                      className="rounded-full px-2 py-0.5 text-xs font-black"
                      style={{ background: "var(--surface-2)", color: "var(--dim)" }}
                    >
                      {online.communityId === "ddnet" ? "DDNet 官方服" : "社区服"}
                    </span>
                  </p>
                  <p className="mt-1 break-words text-base font-black leading-snug">
                    {online.serverName}
                  </p>
                  <p className="mt-0.5 text-sm" style={{ color: "var(--dim)" }}>
                    地图{" "}
                    <span className="font-bold" style={{ color: "var(--text)" }}>
                      {online.map || "—"}
                    </span>
                    {online.gameType ? ` · ${online.gameType}` : ""} ·{" "}
                    <span className="whitespace-nowrap">
                      房间{" "}
                      <span className="num font-bold" style={{ color: "var(--text)" }}>
                        {online.players}
                        {online.maxPlayers > 0 ? `/${online.maxPlayers}` : ""}
                      </span>{" "}
                      人
                    </span>
                  </p>
                  {player.onlineMatches > 1 && (
                    <p className="mt-1 text-xs" style={{ color: "var(--heat)" }}>
                      有 {player.onlineMatches} 个同名玩家同时在线，上面显示的是其中一个。
                    </p>
                  )}
                  {online.address && (
                    <button
                      type="button"
                      aria-label={`复制服务器地址 ${online.address}`}
                      onClick={() =>
                        onCopy(
                          online.address,
                          `addr:${online.address}`,
                          `已复制地址 ${online.address}，去游戏里粘贴连接`,
                        )
                      }
                      className="pressable mt-2.5 flex items-center gap-1.5 rounded-full px-4 py-2 text-sm font-black"
                      style={
                        copiedKey === `addr:${online.address}`
                          ? { background: "var(--grass)", color: "#0d2b05" }
                          : { background: "var(--accent)", color: "var(--on-accent)" }
                      }
                    >
                      <Icon
                        path={copiedKey === `addr:${online.address}` ? ICONS.check : ICONS.copy}
                        className="h-4 w-4"
                      />
                      {copiedKey === `addr:${online.address}` ? "已复制" : "复制地址去找他"}
                    </button>
                  )}
                </div>
              ) : (
                <div
                  className="rounded-xl px-3.5 py-3 text-sm"
                  style={{
                    background: "var(--surface-2)",
                    border: "2px solid var(--border)",
                    color: "var(--dim)",
                  }}
                >
                  {player.onlineError
                    ? "在线状态这次没拉到，点刷新再看。"
                    : "现在不在任何 DDNet 服务器里，上线后这里会显示他在哪个服、玩什么地图。"}
                  {player.similarOnlineName && (
                    <>
                      {" "}
                      有个大小写不同的「{player.similarOnlineName}」正在线，
                      <button
                        type="button"
                        onClick={() => {
                          setInput(player.similarOnlineName ?? "");
                          queryName(player.similarOnlineName ?? "");
                        }}
                        className="pressable inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md px-1.5 font-black underline decoration-dotted underline-offset-4"
                        style={{ color: "var(--accent)", marginTop: "-12px", marginBottom: "-12px" }}
                      >
                        查他看看
                      </button>
                    </>
                  )}
                </div>
              )}

              {points ? (
                <>
                  <div className="mt-3 grid grid-cols-3 gap-2">
                    <div
                      className="min-w-0 rounded-xl px-1.5 py-3.5 text-center"
                      style={{ background: "var(--surface-2)", border: "2px solid var(--border)" }}
                    >
                      <p className="stat-num whitespace-nowrap font-black leading-none" style={{ color: "var(--accent)", fontSize: `min(${statFontSize(formatCount(points.points))}px, 5vw)` }}>
                        {formatCount(points.points)}
                      </p>
                      <p className="mt-2 whitespace-nowrap text-sm font-bold">总分</p>
                      {points.totalPoints > 0 && (
                        <p className="stat-num mt-1 break-words text-[11px] leading-tight" style={{ color: "var(--dim)" }}>
                          满分 {formatCount(points.totalPoints)}
                        </p>
                      )}
                    </div>
                    <div
                      className="min-w-0 rounded-xl px-1.5 py-3.5 text-center"
                      style={{ background: "var(--surface-2)", border: "2px solid var(--border)" }}
                    >
                      <p className="stat-num whitespace-nowrap font-black leading-none" style={{ color: "var(--official)", fontSize: `min(${statFontSize(points.rank !== null ? `#${formatCount(points.rank)}` : "—")}px, 5vw)` }}>
                        {points.rank !== null ? `#${formatCount(points.rank)}` : "—"}
                      </p>
                      <p className="mt-2 whitespace-nowrap text-sm font-bold">全球排名</p>
                      <p className="mt-1 break-words text-[11px] leading-tight" style={{ color: "var(--dim)" }}>
                        DDNet 官方服
                      </p>
                    </div>
                    <div
                      className="min-w-0 rounded-xl px-1.5 py-3.5 text-center"
                      style={{ background: "var(--surface-2)", border: "2px solid var(--border)" }}
                    >
                      <p className="stat-num whitespace-nowrap font-black leading-none" style={{ color: "var(--grass)", fontSize: `min(${statFontSize(formatCount(points.mapsFinished))}px, 5vw)` }}>
                        {formatCount(points.mapsFinished)}
                      </p>
                      <p className="mt-2 whitespace-nowrap text-sm font-bold">通关地图</p>
                      <p className="stat-num mt-1 break-words text-[11px] leading-tight" style={{ color: "var(--dim)" }}>
                        共 {formatCount(points.mapsTotal)} 张
                      </p>
                    </div>
                  </div>
                  {(points.lastFinish || points.favoriteServer || points.hoursPastYear !== null) && (
                    <dl className="mt-3 space-y-1.5 text-sm" style={{ color: "var(--dim)" }}>
                      {points.lastFinish && (
                        <div className="flex flex-wrap gap-x-2">
                          <dt className="shrink-0 font-bold">最近通关</dt>
                          <dd className="min-w-0 break-words">
                            <span className="font-bold" style={{ color: "var(--text)" }}>
                              {points.lastFinish.map}
                            </span>
                            {points.lastFinish.type ? ` · ${points.lastFinish.type}` : ""} ·{" "}
                            {new Date(points.lastFinish.at).toLocaleDateString("zh-CN")}
                          </dd>
                        </div>
                      )}
                      {points.favoriteServer && (
                        <div className="flex flex-wrap gap-x-2">
                          <dt className="shrink-0 font-bold">常去服务器</dt>
                          <dd>{points.favoriteServer} 官方服</dd>
                        </div>
                      )}
                      {points.hoursPastYear !== null && (
                        <div className="flex flex-wrap gap-x-2">
                          <dt className="shrink-0 font-bold">过去一年</dt>
                          <dd>
                            游玩 <span className="num">{formatCount(points.hoursPastYear)}</span> 小时
                          </dd>
                        </div>
                      )}
                    </dl>
                  )}
                </>
              ) : (
                !player.pointsError && (
                  <p
                    className="mt-3 rounded-xl px-3.5 py-3 text-sm"
                    style={{
                      background: "var(--surface-2)",
                      border: "2px solid var(--border)",
                      color: "var(--dim)",
                    }}
                  >
                    官方服暂无分数记录，可能只玩社区服，或者还没在官方服通关过。
                  </p>
                )
              )}

              <p className="mt-3 text-xs" style={{ color: "var(--dim)" }}>
                更新于{" "}
                {new Date(player.fetchedAt).toLocaleTimeString("zh-CN", { hour12: false })}
                ，在线状态每分钟自动刷新。
              </p>
            </div>
            <div className="grass-strip" aria-hidden="true" />
          </article>

          <div className="mt-3 flex flex-wrap gap-2">
            {effectiveName !== savedNickname && (
              <button
                type="button"
                onClick={() => saveNickname.mutate(player.name)}
                disabled={saveNickname.isPending}
                className="pressable min-h-[44px] flex-1 rounded-full px-5 py-2.5 text-base font-black disabled:opacity-50"
                style={{ background: "var(--accent)", color: "var(--on-accent)" }}
              >
                {saveNickname.isPending
                  ? "保存中"
                  : savedNickname
                    ? `换绑为我的昵称（替换 ${savedNickname}）`
                    : "登录为我的昵称"}
              </button>
            )}
            {viewingOther && (
              <button
                type="button"
                onClick={() => {
                  setQueriedName(null);
                  setInput("");
                  setInputError(null);
                }}
                className="chip pressable min-h-[44px] px-5 py-2.5 text-sm"
              >
                回到我的主页
              </button>
            )}
            {effectiveName === savedNickname && (
              <p className="flex items-center gap-1.5 text-sm font-bold" style={{ color: "var(--grass)" }}>
                <Icon path={ICONS.check} className="h-4 w-4" />
                这是你的主页，下次打开直接显示
              </p>
            )}
          </div>
        </>
      ) : null}

      <FriendsSection
        isActive={isActive}
        partners={player?.partners ?? []}
        ownerName={effectiveName}
        savedNickname={savedNickname}
        viewingOther={viewingOther}
        onViewFriend={viewFriend}
        showToast={showToast}
      />
    </section>
  );
}

interface FriendEntry {
  name: string;
  manual: boolean;
  finishes: number | null; // 伙伴的一起通关次数；纯手动好友为 null
}

/**
 * 好友列表：手动加的好友（存服务端）+ 常一起玩的伙伴（官方
 * favorite_partners，按一起通关次数排），同名去重合并、标明来源。
 * 在线排前面并显示服务器与地图，离线灰显；点卡片看他的主页。
 * 在线状态每分钟自动刷新，主页手动刷新时也一起刷新。
 */
function FriendsSection({
  isActive,
  partners,
  ownerName,
  savedNickname,
  viewingOther,
  onViewFriend,
  showToast,
}: {
  isActive: boolean;
  partners: Player["partners"];
  ownerName: string | null;
  savedNickname: string | null;
  viewingOther: boolean;
  onViewFriend: (name: string) => void;
  showToast: (text: string, kind?: Toast["kind"], undo?: () => void) => void;
}) {
  const queryClient = useQueryClient();
  const [friendInput, setFriendInput] = useState("");
  const [friendError, setFriendError] = useState<string | null>(null);

  const friendsQuery = useQuery({
    queryKey: ["friends"],
    queryFn: () => api.listFriends({}),
  });
  const manualNames = useMemo(
    () => friendsQuery.data?.names ?? [],
    [friendsQuery.data],
  );

  const entries = useMemo<FriendEntry[]>(() => {
    const byName = new Map<string, FriendEntry>();
    for (const name of manualNames) {
      byName.set(name, { name, manual: true, finishes: null });
    }
    for (const partner of partners) {
      if (partner.name === ownerName) continue;
      const existing = byName.get(partner.name);
      if (existing) existing.finishes = partner.finishes;
      else byName.set(partner.name, { name: partner.name, manual: false, finishes: partner.finishes });
    }
    return [...byName.values()];
  }, [manualNames, partners, ownerName]);

  const statusNames = useMemo(() => entries.map((entry) => entry.name), [entries]);
  const statusQuery = useQuery({
    queryKey: ["friends-status", statusNames.join("\n")],
    queryFn: () => api.getFriendsStatus({ names: statusNames }),
    enabled: isActive && statusNames.length > 0,
    staleTime: 30_000,
    refetchInterval: isActive && statusNames.length > 0 ? 60_000 : false,
    placeholderData: keepPreviousData,
  });
  const statusByName = useMemo(() => {
    const map = new Map<string, FriendStatus>();
    for (const friend of statusQuery.data?.friends ?? []) map.set(friend.name, friend);
    return map;
  }, [statusQuery.data]);
  const onlineError = statusQuery.data?.onlineError ?? null;

  const sorted = useMemo(() => {
    const rank = (entry: FriendEntry) => {
      const status = statusByName.get(entry.name);
      return {
        online: status?.online ? 0 : 1,
        manual: entry.manual ? 0 : 1,
        finishes: -(entry.finishes ?? 0),
      };
    };
    return [...entries].sort((a, b) => {
      const ra = rank(a);
      const rb = rank(b);
      return (
        ra.online - rb.online ||
        ra.manual - rb.manual ||
        ra.finishes - rb.finishes ||
        a.name.localeCompare(b.name, "zh-Hans-CN")
      );
    });
  }, [entries, statusByName]);
  const onlineCount = sorted.filter(
    (entry) => statusByName.get(entry.name)?.online,
  ).length;

  const skinImages = useSkinImages(
    useMemo(
      () =>
        sorted.flatMap((entry) => {
          const status = statusByName.get(entry.name);
          return status ? [{ name: status.skin.name, source: status.skin.source }] : [];
        }),
      [sorted, statusByName],
    ),
    isActive,
  );

  const invalidateFriends = () => {
    queryClient.invalidateQueries({ queryKey: ["friends"] });
    queryClient.invalidateQueries({ queryKey: ["friends-status"] });
  };

  const addFriend = useMutation({
    mutationFn: (name: string) => api.addFriend({ name }),
    onSuccess: (data) => {
      if (data.added) {
        showToast(`已添加好友 ${data.name}`);
        setFriendInput("");
        setFriendError(null);
      } else if (data.reason === "duplicate") {
        showToast(`${data.name} 已经是你的好友了`, "info");
      } else if (data.reason === "self") {
        showToast("这是你自己，不用加好友", "info");
      } else {
        showToast("好友加满了，先删几个再加", "error");
      }
      invalidateFriends();
    },
    onError: () => showToast("好友没加上，再试一次", "error"),
  });

  const removeFriend = useMutation({
    mutationFn: (name: string) => api.removeFriend({ name }),
    onSuccess: (_data, name) => {
      invalidateFriends();
      showToast(`已删除好友 ${name}`, "info", () => addFriend.mutate(name));
    },
    onError: () => showToast("删除失败，再试一次", "error"),
  });

  const onAddSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const name = friendInput.trim();
    if (!name) {
      setFriendError("先填好友的游戏昵称");
      return;
    }
    if (name === savedNickname) {
      setFriendError("这是你自己，不用加");
      return;
    }
    if (manualNames.includes(name)) {
      setFriendError(`${name} 已经是你的好友了`);
      return;
    }
    setFriendError(null);
    addFriend.mutate(name);
    if (document.documentElement.dataset.inputModality !== "keyboard") {
      (event.currentTarget.querySelector("input") as HTMLInputElement | null)?.blur();
    }
  };

  return (
    <section aria-label="好友" className="mt-6">
      <div className="flex items-baseline gap-2">
        <h3 className="flex items-center gap-1.5 text-base font-black">
          <span style={{ color: "var(--accent)" }}>
            <Icon path={ICONS.users} className="h-5 w-5" />
          </span>
          好友
        </h3>
        {entries.length > 0 && (
          <p className="text-xs" style={{ color: "var(--dim)" }}>
            共 <span className="stat-num">{entries.length}</span> 人
            {onlineCount > 0 && (
              <>
                {" · "}
                <span className="font-bold" style={{ color: "var(--grass)" }}>
                  {onlineCount} 人在线
                </span>
              </>
            )}
          </p>
        )}
      </div>

      <form onSubmit={onAddSubmit} className="mt-2.5 flex items-stretch gap-2">
        <label className="relative min-w-0 flex-1">
          <span className="sr-only">好友昵称</span>
          <span
            className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2"
            style={{ color: "var(--dim)" }}
          >
            <Icon path={ICONS.plus} className="h-[18px] w-[18px]" />
          </span>
          <input
            name="name"
            required={false}
            value={friendInput}
            onChange={(event) => {
              setFriendInput(event.target.value);
              setFriendError(null);
            }}
            placeholder="加好友：填他的游戏昵称"
            aria-label="好友昵称"
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            className="h-full w-full rounded-full py-2 pl-10 pr-3.5 text-base outline-none"
            style={{
              background: "var(--surface)",
              border: `2px solid ${friendError ? "#ff6b6b" : "var(--border)"}`,
              color: "var(--text)",
            }}
          />
        </label>
        <button
          type="submit"
          disabled={addFriend.isPending}
          className="pressable shrink-0 rounded-full px-4 text-[15px] font-black disabled:opacity-50"
          style={{ background: "var(--accent)", color: "var(--on-accent)" }}
        >
          {addFriend.isPending ? "添加中" : "添加"}
        </button>
      </form>
      {friendError ? (
        <p className="mt-1.5 text-[13px] font-bold" style={{ color: "#ff6b6b" }} role="alert">
          {friendError}
        </p>
      ) : (
        <p className="mt-1.5 text-xs leading-snug" style={{ color: "var(--dim)" }}>
          {viewingOther
            ? `伙伴是和 ${ownerName} 一起通关的人（官方记录）；手动好友是你自己加的。`
            : "伙伴是官方记录的常一起通关的人，点「＋好友」也能加；手动加的会一直记住。"}
        </p>
      )}

      {friendsQuery.isPending || (entries.length > 0 && statusQuery.isPending) ? (
        <div className="mt-3 space-y-2" aria-label="正在查询好友状态" aria-busy="true">
          {[0, 1, 2].map((index) => (
            <div key={index} className="panel flex items-center gap-3 px-3 py-2.5">
              <div className="skeleton aspect-[3/2] w-[68px] shrink-0 rounded-xl" />
              <div className="min-w-0 flex-1">
                <div className="skeleton h-4 w-1/3 rounded-full" />
                <div className="skeleton mt-2 h-3.5 w-2/3 rounded-full" />
                <div className="skeleton mt-2 h-3 w-1/2 rounded-full" />
              </div>
            </div>
          ))}
        </div>
      ) : entries.length === 0 ? (
        <div className="panel scoreboard mt-3 overflow-hidden text-center">
          <div className="px-4 py-5">
            <p className="text-base font-black">还没有好友</p>
            <p className="mx-auto mt-1 max-w-xs text-sm leading-snug" style={{ color: "var(--dim)" }}>
              在上面填昵称手动添加；查到你的主页后，常一起通关的伙伴也会出现在这里，一键就能加。
            </p>
          </div>
          <div className="grass-strip" aria-hidden="true" />
        </div>
      ) : (
        <>
          {onlineError && (
            <p
              className="mt-3 rounded-xl px-3.5 py-2.5 text-sm font-bold"
              style={{
                background: "rgba(255, 159, 46, 0.16)",
                border: "2px solid var(--heat)",
                color: "var(--heat)",
              }}
              role="status"
            >
              好友在线状态这次没拉到，下面先按离线显示，刷新再看。
            </p>
          )}
          <ul className="mt-3 space-y-2">
            {sorted.map((entry) => (
              <FriendCard
                key={entry.name}
                entry={entry}
                status={statusByName.get(entry.name)}
                skinUrl={
                  statusByName.get(entry.name)
                    ? skinImages.get(statusByName.get(entry.name)?.skin.name ?? "")
                    : undefined
                }
                onlineUnknown={onlineError !== null}
                adding={addFriend.isPending && addFriend.variables === entry.name}
                removing={removeFriend.isPending && removeFriend.variables === entry.name}
                onView={() => onViewFriend(entry.name)}
                onAdd={() => addFriend.mutate(entry.name)}
                onRemove={() => removeFriend.mutate(entry.name)}
              />
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

const FriendCard = memo(function FriendCard({
  entry,
  status,
  skinUrl,
  onlineUnknown,
  adding,
  removing,
  onView,
  onAdd,
  onRemove,
}: {
  entry: FriendEntry;
  status: FriendStatus | undefined;
  skinUrl: string | null | undefined;
  onlineUnknown: boolean;
  adding: boolean;
  removing: boolean;
  onView: () => void;
  onAdd: () => void;
  onRemove: () => void;
}) {
  const online = status?.online ?? null;
  const skin = status?.skin ?? { name: "default", source: "normal" as const, origin: "default" as const };
  return (
    <li
      className="panel scoreboard flex items-center gap-2 px-3 py-2.5"
      style={{ borderColor: online ? "var(--grass-dark)" : undefined }}
    >
      <button
        type="button"
        onClick={onView}
        aria-label={`查看 ${entry.name} 的主页`}
        className="pressable-soft flex min-w-0 flex-1 items-center gap-3 rounded-xl text-left"
      >
        <span
          className="block w-[68px] shrink-0"
          style={
            online
              ? undefined
              : { filter: "grayscale(0.45)", opacity: 0.72 }
          }
        >
          <TeeSkin name={skin.name} url={skinUrl} bare />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-1.5">
            <span className="min-w-0 break-words text-[15px] font-black leading-tight [overflow-wrap:anywhere]">
              {entry.name}
            </span>
            {entry.manual && (
              <span
                className="shrink-0 rounded-full px-2 py-0.5 text-[11px] font-black leading-tight"
                style={{ background: "var(--accent)", color: "var(--on-accent)" }}
              >
                手动好友
              </span>
            )}
            {entry.finishes !== null && (
              <span
                className="stat-num shrink-0 rounded-full px-2 py-0.5 text-[11px] font-bold leading-tight"
                style={{ background: "var(--surface-2)", color: "var(--dim)" }}
              >
                伙伴 · 一起通关 {entry.finishes} 次
              </span>
            )}
          </span>
          <span className="mt-1 block break-words text-[13px] leading-snug">
            {!status ? (
              <span style={{ color: "var(--dim)" }}>正在查状态…</span>
            ) : online ? (
              <>
                <span
                  className="mr-1.5 inline-block h-2 w-2 rounded-full align-middle"
                  style={{ background: "var(--grass)" }}
                  aria-hidden="true"
                />
                <span className="font-bold" style={{ color: "var(--grass)" }}>
                  {online.isPlayer ? "在线" : "在线 · 旁观"}
                </span>
                <span style={{ color: "var(--dim)" }}>
                  {" · 地图 "}
                  <span className="font-bold" style={{ color: "var(--text)" }}>
                    {online.map || "—"}
                  </span>
                </span>
                <span
                  className="block break-words text-xs leading-snug"
                  style={{ color: "var(--dim)" }}
                  title={online.serverName}
                >
                  {online.serverName}
                </span>
              </>
            ) : onlineUnknown ? (
              <span style={{ color: "var(--dim)" }}>在线状态未知</span>
            ) : status.found ? (
              <span style={{ color: "var(--dim)" }}>
                离线
                {skin.origin === "lastSeen" ? " · 皮肤是上次在线时的" : ""}
              </span>
            ) : (
              <span className="font-bold" style={{ color: "var(--heat)" }}>
                未查到这个昵称，检查拼写和大小写
              </span>
            )}
          </span>
          {status && status.points !== null && (
            <span
              className="stat-num mt-0.5 block break-words text-xs leading-snug"
              style={{ color: "var(--dim)" }}
            >
              总分{" "}
              <span className="font-bold" style={{ color: "var(--text)" }}>
                {formatCount(status.points)}
              </span>
              {status.rank !== null && ` · 全球 #${formatCount(status.rank)}`}
            </span>
          )}
        </span>
      </button>
      {entry.manual ? (
        <button
          type="button"
          onClick={onRemove}
          disabled={removing}
          aria-label={`删除好友 ${entry.name}`}
          className="pressable flex shrink-0 items-center justify-center rounded-full disabled:opacity-50"
          style={{
            width: 44,
            height: 44,
            background: "var(--surface-2)",
            border: "2px solid var(--border)",
            color: "var(--dim)",
          }}
        >
          <Icon path={ICONS.close} className="h-4 w-4" />
        </button>
      ) : (
        <button
          type="button"
          onClick={onAdd}
          disabled={adding}
          aria-label={`把 ${entry.name} 加为好友`}
          className="pressable flex shrink-0 items-center gap-0.5 rounded-full px-3 text-[13px] font-black disabled:opacity-50"
          style={{ background: "var(--accent)", color: "var(--on-accent)" }}
        >
          <Icon path={ICONS.plus} className="h-3.5 w-3.5" />
          {adding ? "添加中" : "好友"}
        </button>
      )}
    </li>
  );
});

function SearchInput({
  value,
  onChange,
  placeholder,
  label,
  large = false,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  label: string;
  large?: boolean;
}) {
  return (
    <label className={`relative block ${large ? "" : "min-w-44 flex-1"}`}>
      <span className="sr-only">{label}</span>
      <span
        className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2"
        style={{ color: "var(--dim)" }}
      >
        <Icon path={ICONS.search} />
      </span>
      <input
        type="search"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        aria-label={label}
        className={`w-full rounded-full pl-11 text-base outline-none ${large ? "py-3" : "py-2.5"} ${
          value ? "pr-12" : "pr-3.5"
        }`}
        style={{
          background: "var(--surface)",
          border: "2px solid var(--border)",
          color: "var(--text)",
        }}
      />
      {value && (
        <button
          type="button"
          aria-label={`清除${label}`}
          onClick={() => onChange("")}
          className="pressable absolute right-0.5 top-1/2 flex h-[44px] w-[44px] min-h-[44px] min-w-[44px] shrink-0 -translate-y-1/2 items-center justify-center rounded-full"
          style={{ background: "var(--surface-2)", color: "var(--dim)" }}
        >
          <Icon path={ICONS.close} className="h-4 w-4" />
        </button>
      )}
    </label>
  );
}

function EmptyState({
  title,
  hint,
  icon = ICONS.search,
  children,
}: {
  title: string;
  hint: string;
  icon?: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="panel mt-3 p-6 text-center">
      <div
        className="mx-auto flex h-14 w-14 items-center justify-center rounded-full"
        style={{ background: "var(--surface-2)", color: "var(--dim)" }}
        aria-hidden="true"
      >
        <Icon path={icon} className="h-7 w-7" />
      </div>
      <p className="mt-3 text-lg font-black">{title}</p>
      <p className="mt-1 text-sm" style={{ color: "var(--dim)" }}>
        {hint}
      </p>
      {children && <div className="mt-4 flex flex-wrap justify-center gap-2">{children}</div>}
    </div>
  );
}

function SkeletonSection({ tab }: { tab: Tab }) {
  if (tab === "skins" || tab === "favorites") {
    return (
      <div className="mt-5" aria-label="正在加载" aria-busy="true">
        <div className="skeleton h-11 rounded-full" />
        <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
          {Array.from({ length: 6 }).map((_, index) => (
            <div key={index} className="panel p-2.5">
              <div className="skeleton aspect-[3/2] rounded-xl" />
              <div className="skeleton mt-2.5 h-4 w-2/3 rounded-full" />
              <div className="skeleton mt-2 h-9 rounded-full" />
            </div>
          ))}
        </div>
      </div>
    );
  }
  return (
    <div className="mt-5" aria-label="正在加载服务器" aria-busy="true">
      <div className="grid grid-cols-2 gap-2.5">
        <div className="skeleton h-20 rounded-2xl" />
        <div className="skeleton h-20 rounded-2xl" />
      </div>
      <div className="skeleton mt-3.5 h-11 rounded-full" />
      <div className="mt-3 space-y-2">
        {Array.from({ length: 6 }).map((_, index) => (
          <div key={index} className="panel flex items-center gap-3 px-3.5 py-3">
            <div className="skeleton h-6 w-7 rounded" />
            <div className="flex-1">
              <div className="skeleton h-4 w-3/4 rounded-full" />
              <div className="skeleton mt-2 h-3 w-1/2 rounded-full" />
              <div className="skeleton mt-2.5 h-2.5 rounded-full" />
            </div>
            <div className="skeleton h-8 w-10 rounded" />
          </div>
        ))}
      </div>
    </div>
  );
}

const ServerRow = memo(function ServerRow({
  server,
  rank,
  kindLabel,
  expanded,
  onToggleExpand,
  onMapFilter,
  query,
  copiedAddr,
  copiedMap,
  onCopy,
  isFav,
  onToggleFavorite,
}: {
  server: ServerEntry;
  rank?: number;
  kindLabel?: string;
  expanded: boolean;
  onToggleExpand: (key: string) => void;
  onMapFilter: (map: string) => void;
  query: string;
  copiedAddr: boolean;
  copiedMap: boolean;
  onCopy: (text: string, key: string, toastText: string) => void;
  isFav: boolean;
  onToggleFavorite: (server: ServerEntry) => void;
}) {
  const key = server.address || server.name;
  const ratio = server.maxPlayers > 0 ? Math.min(1, server.players / server.maxPlayers) : 0;
  const full = server.maxPlayers > 0 && server.players >= server.maxPlayers;
  const nearFull = !full && ratio >= 0.85;
  const barColor = full ? "#ff6b6b" : nearFull ? "var(--heat)" : "var(--grass)";

  return (
    <li
      className="panel pressable pressable-soft overflow-hidden"
      style={expanded ? { borderColor: "var(--accent)" } : undefined}
    >
      <div className="cursor-pointer px-3.5 py-3" onClick={() => onToggleExpand(key)}>
        <div className="flex items-start gap-3">
          {rank !== undefined && (
            <span
              className="num w-7 shrink-0 pt-0.5 text-center text-lg font-black"
              style={{ color: rank <= 3 && server.players > 0 ? "var(--accent)" : "var(--dim)" }}
              aria-hidden="true"
            >
              {rank}
            </span>
          )}
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={`${expanded ? "收起" : "展开"}服务器 ${server.name} 详情`}
            className="min-w-0 flex-1 rounded-lg text-left"
            onClick={(event) => {
              event.stopPropagation();
              onToggleExpand(key);
            }}
          >
            <span className="block break-words text-base font-black leading-snug" title={server.name}>
              <Highlight text={server.name} query={query} />
            </span>
          </button>
          <p className="shrink-0 text-right">
            <AnimatedNumber
              value={server.players}
              className="block text-2xl font-black leading-none"
              style={{ color: server.players > 0 ? "var(--grass)" : "var(--dim)" }}
            />
            <span className="num block text-xs" style={{ color: "var(--dim)" }}>
              / {server.maxPlayers || "—"} 人
            </span>
          </p>
        </div>
        <div className={`flex items-center gap-2 ${rank !== undefined ? "ml-10" : ""}`}>
          <p
            className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 text-sm"
            style={{ color: "var(--dim)" }}
          >
            {kindLabel && (
              <span
                className="rounded-full px-2 py-0.5 text-xs font-black"
                style={{ background: "var(--surface-2)", color: "var(--dim)" }}
              >
                {kindLabel}
              </span>
            )}
            <span className="inline-flex items-center gap-1">
              地图
              {server.map ? (
                <button
                  type="button"
                  aria-label={`只看地图 ${server.map} 的服务器`}
                  className="pressable inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md px-1.5 font-bold underline decoration-dotted underline-offset-4"
                  style={{ color: "var(--accent)", marginTop: "-12px", marginBottom: "-12px" }}
                  onClick={(event) => {
                    event.stopPropagation();
                    onMapFilter(server.map);
                  }}
                >
                  <Highlight text={server.map} query={query} />
                </button>
              ) : (
                <span className="font-bold" style={{ color: "var(--text)" }}>
                  —
                </span>
              )}
            </span>
            {server.gameType && (
              <span>
                <Highlight text={server.gameType} query={query} />
              </span>
            )}
            {server.passworded && (
              <span className="inline-flex items-center gap-0.5">
                <Icon path={ICONS.lock} className="h-3.5 w-3.5" />
                有密码
              </span>
            )}
            {full && (
              <span className="font-black" style={{ color: "#ff6b6b" }}>
                已满员
              </span>
            )}
            {nearFull && (
              <span className="font-black" style={{ color: "var(--heat)" }}>
                快满了
              </span>
            )}
          </p>
          <StarButton
            active={isFav}
            label={`${isFav ? "取消收藏" : "收藏"}服务器 ${server.name}`}
            onToggle={() => onToggleFavorite(server)}
          />
          <span
            aria-hidden="true"
            className="shrink-0 transition-transform duration-300"
            style={{
              color: "var(--dim)",
              transform: expanded ? "rotate(180deg)" : "rotate(0deg)",
            }}
          >
            <Icon path={ICONS.chevron} className="h-5 w-5" />
          </span>
        </div>
        <div
          className={`mt-1 h-2.5 overflow-hidden rounded-full ${rank !== undefined ? "ml-10" : ""}`}
          style={{ background: "var(--surface-2)" }}
          role="img"
          aria-label={`人数 ${server.players} / ${server.maxPlayers}`}
        >
          <div
            className="occupancy bar-anim h-full rounded-full"
            style={{ width: `${ratio * 100}%`, backgroundColor: barColor }}
          />
        </div>
      </div>

      <div className="accordion" data-open={expanded} aria-hidden={!expanded}>
        <div>
          <div
            className="mx-3.5 mb-3.5 rounded-xl p-3.5"
            style={{ background: "var(--surface-2)", border: "2px solid var(--border)" }}
          >
            <p className="break-words text-base font-black leading-snug">{server.name}</p>
            <dl className="mt-2.5 grid grid-cols-2 gap-x-3 gap-y-2 text-sm">
              <div>
                <dt style={{ color: "var(--dim)" }}>模式</dt>
                <dd className="font-bold">{server.gameType || "—"}</dd>
              </div>
              <div>
                <dt style={{ color: "var(--dim)" }}>人数</dt>
                <dd className="font-bold">
                  <AnimatedNumber value={server.players} /> / {server.maxPlayers || "—"} 人
                  {full ? "（满员）" : ""}
                </dd>
              </div>
              <div>
                <dt style={{ color: "var(--dim)" }}>地图（点名字筛同地图）</dt>
                <dd>
                  {server.map ? (
                    <button
                      type="button"
                      aria-label={`只看地图 ${server.map} 的服务器`}
                      className="pressable inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md px-1.5 font-black underline decoration-dotted underline-offset-4"
                      style={{ color: "var(--accent)", marginTop: "-12px", marginBottom: "-12px" }}
                      onClick={() => onMapFilter(server.map)}
                    >
                      {server.map}
                    </button>
                  ) : (
                    <span className="font-bold">—</span>
                  )}
                </dd>
              </div>
              <div>
                <dt style={{ color: "var(--dim)" }}>地址</dt>
                <dd className="num break-all font-bold">{server.address || "暂无地址"}</dd>
              </div>
            </dl>
            <div className="mt-3 grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={!server.address}
                aria-label={`复制服务器地址 ${server.address}`}
                onClick={() =>
                  onCopy(server.address, `addr:${key}`, `已复制地址 ${server.address}，去游戏里粘贴连接`)
                }
                className="pressable flex items-center justify-center gap-1.5 rounded-full py-2.5 text-sm font-black disabled:opacity-40"
                style={
                  copiedAddr
                    ? { background: "var(--grass)", color: "#0d2b05" }
                    : { background: "var(--accent)", color: "var(--on-accent)" }
                }
              >
                <Icon
                  path={copiedAddr ? ICONS.check : ICONS.copy}
                  className="h-4 w-4"
                />
                {copiedAddr ? "已复制" : "复制地址"}
              </button>
              <button
                type="button"
                disabled={!server.map}
                aria-label={`复制地图名 ${server.map}`}
                onClick={() =>
                  onCopy(server.map, `map:${key}`, `已复制地图名 ${server.map}`)
                }
                className="pressable flex items-center justify-center gap-1.5 rounded-full py-2.5 text-sm font-black disabled:opacity-40"
                style={
                  copiedMap
                    ? { background: "var(--grass)", color: "#0d2b05" }
                    : {
                        background: "var(--surface)",
                        border: "2px solid var(--border)",
                        color: "var(--text)",
                      }
                }
              >
                <Icon
                  path={copiedMap ? ICONS.check : ICONS.map}
                  className="h-4 w-4"
                />
                {copiedMap ? "已复制" : "复制地图名"}
              </button>
            </div>
            {server.passworded && (
              <p className="mt-2.5 flex items-center gap-1 text-xs" style={{ color: "var(--heat)" }}>
                <Icon path={ICONS.lock} className="h-3.5 w-3.5" />
                这台服有密码，连接时需要输入密码。
              </p>
            )}
          </div>
        </div>
      </div>
    </li>
  );
});

function CopyButton({
  name,
  copied,
  onCopy,
  compact = false,
  className = "",
}: {
  name: string;
  copied: boolean;
  onCopy: () => void;
  compact?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={onCopy}
      aria-label={`复制皮肤名 ${name}`}
      className={`pressable flex min-h-[44px] shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-full font-black ${
        compact ? "py-1.5 text-sm" : "py-2 text-base"
      } ${className}`}
      style={
        copied
          ? { background: "var(--grass)", color: "#0d2b05" }
          : {
              background: "var(--surface-2)",
              border: "2px solid var(--border)",
              color: "var(--text)",
            }
      }
    >
      <Icon path={copied ? ICONS.check : ICONS.copy} className={compact ? "h-4 w-4" : "h-5 w-5"} />
      {copied ? "已复制" : compact ? "复制" : "复制皮肤名"}
    </button>
  );
}

function SkinDetail({
  items,
  index,
  onIndexChange,
  onClose,
  copiedKey,
  onCopy,
  favSkinNames,
  onToggleFavorite,
  showToast,
}: {
  items: DetailItem[];
  index: number;
  onIndexChange: (index: number) => void;
  onClose: () => void;
  copiedKey: string | null;
  onCopy: (text: string, key: string, toastText: string) => void;
  favSkinNames: Set<string>;
  onToggleFavorite: (name: string, source: SkinSource) => void;
  showToast: (text: string, kind?: Toast["kind"]) => void;
}) {
  const item = items[index] ?? items[0];
  const [closing, setClosing] = useState(false);
  const [downloading, setDownloading] = useState(false);

  // 跟手滑动：三张轨道（上一个/当前/下一个），offset 以 px 计，0 为当前居中。
  // 拖动带阻尼跟手（与分页同一组常量）、相邻图露出；松手按速度+位移决定
  // 切换或弹回，弹簧只继承 60% 手指速度；
  // 动画中途抓住从当前 offset 接管。箭头/键盘走同一弹簧。
  const slideViewportRef = useRef<HTMLDivElement>(null);
  const slideTrackRef = useRef<HTMLDivElement>(null);
  const offsetRef = useRef(0);
  const slideAnim = useRef({ raf: 0, vel: 0, last: 0, pendingDelta: 0 });
  const slideDrag = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startOffset: number;
    width: number;
    decided: boolean;
    dragging: boolean;
    samples: { t: number; pos: number }[];
  } | null>(null);
  const indexRef = useRef(index);
  indexRef.current = index;

  const renderOffset = useCallback(
    (offset: number) => {
      offsetRef.current = offset;
      if (slideTrackRef.current) {
        slideTrackRef.current.style.transform =
          items.length > 1
            ? `translateX(calc(-100% + ${offset}px))`
            : `translateX(${offset}px)`;
      }
    },
    [items.length],
  );

  const applyDelta = useCallback(
    (delta: number) => {
      if (delta !== 0) {
        onIndexChange((indexRef.current + delta + items.length) % items.length);
      }
    },
    [items.length, onIndexChange],
  );

  const animateOffset = useCallback(
    (target: number, velocity: number, delta: number) => {
      const anim = slideAnim.current;
      if (anim.raf) cancelAnimationFrame(anim.raf);
      anim.pendingDelta = delta;
      anim.vel = clamp(velocity, -2600, 2600);
      if (prefersReducedMotion()) {
        anim.raf = 0;
        anim.pendingDelta = 0;
        renderOffset(0);
        applyDelta(delta);
        return;
      }
      anim.last = performance.now();
      if (slideTrackRef.current) slideTrackRef.current.style.willChange = "transform";
      const step = (now: number) => {
        const frameDt = clamp((now - anim.last) / 1000, 0, 1 / 30);
        anim.last = now;
        const subSteps = Math.max(1, Math.ceil(frameDt / (1 / 240)));
        const dt = frameDt / subSteps;
        let offset = offsetRef.current;
        for (let i = 0; i < subSteps; i++) {
          const accel =
            SKIN_SPRING_STIFFNESS * (target - offset) - SKIN_SPRING_DAMPING * anim.vel;
          anim.vel += accel * dt;
          offset += anim.vel * dt;
        }
        if (Math.abs(target - offset) < 0.6 && Math.abs(anim.vel) < 12) {
          anim.raf = 0;
          if (slideTrackRef.current) slideTrackRef.current.style.willChange = "";
          const settledDelta = anim.pendingDelta;
          anim.pendingDelta = 0;
          renderOffset(0);
          applyDelta(settledDelta);
          return;
        }
        renderOffset(offset);
        anim.raf = requestAnimationFrame(step);
      };
      anim.raf = requestAnimationFrame(step);
    },
    [applyDelta, renderOffset],
  );

  const go = useCallback(
    (delta: number) => {
      if (items.length <= 1) return;
      const width = slideViewportRef.current?.clientWidth || 320;
      // 动画未落定时再按：等价偏移换算落定上一次切换（offset += delta×宽），
      // 画面位置连续不跳变，再带着当前速度继续，不排队。
      const anim = slideAnim.current;
      let velocity = -delta * 540;
      if (anim.raf) {
        cancelAnimationFrame(anim.raf);
        anim.raf = 0;
        velocity = anim.vel - delta * 430;
        const pending = anim.pendingDelta;
        anim.pendingDelta = 0;
        if (pending !== 0) {
          renderOffset(offsetRef.current + pending * width);
          applyDelta(pending);
        }
      }
      animateOffset(-delta * width, velocity, delta);
    },
    [animateOffset, applyDelta, items.length, renderOffset],
  );

  const onSlidePointerDown = useCallback((event: React.PointerEvent) => {
    if (slideDrag.current) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    if ((event.target as HTMLElement).closest("button")) return;
    // 抓住运动中的图：停弹簧，从当前 offset 接管；未落定的切换用等价偏移
    // 换算落定（offset += delta×宽），抓住前后画面位置连续，不跳到居中。
    const anim = slideAnim.current;
    if (anim.raf) {
      cancelAnimationFrame(anim.raf);
      anim.raf = 0;
      const pending = anim.pendingDelta;
      anim.pendingDelta = 0;
      if (pending !== 0) {
        const width = slideViewportRef.current?.clientWidth || 320;
        renderOffset(offsetRef.current + pending * width);
        applyDelta(pending);
      }
    }
    slideDrag.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startOffset: offsetRef.current,
      width: slideViewportRef.current?.clientWidth || 320,
      decided: false,
      dragging: false,
      samples: [{ t: performance.now(), pos: offsetRef.current }],
    };
  }, [applyDelta, renderOffset]);

  const onSlidePointerMove = useCallback(
    (event: React.PointerEvent) => {
      const drag = slideDrag.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (!drag.decided) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 6) return;
        drag.decided = true;
        if (Math.abs(dx) <= Math.abs(dy) * 1.15) {
          slideDrag.current = null;
          return;
        }
        drag.dragging = true;
        slideViewportRef.current?.setPointerCapture(event.pointerId);
      }
      if (!drag.dragging) return;
      const width = drag.width;
      // 与分页同一位移阻尼：跟手但黏一点
      let offset = drag.startOffset + dx * SKIN_DRAG_FOLLOW;
      // 只有一张时橡皮筋；多张环绕切换无边界，相邻图直接露出
      if (items.length <= 1) offset = rubberBand(offset, 0, 0, width);
      else offset = clamp(offset, -width, width);
      drag.samples.push({ t: performance.now(), pos: offset });
      if (drag.samples.length > 24) drag.samples.shift();
      renderOffset(offset);
    },
    [items.length, renderOffset],
  );

  const onSlidePointerEnd = useCallback(
    (event: React.PointerEvent) => {
      const drag = slideDrag.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      slideDrag.current = null;
      if (!drag.dragging) return;
      const width = drag.width;
      const offset = offsetRef.current;
      // 速度采样以 px 为单位复用 sampleVelocity（其钳制按标签/秒，这里换算）
      const velocity = sampleVelocity(
        drag.samples.map((sample) => ({ t: sample.t, pos: sample.pos / width })),
        performance.now(),
      ) * width;
      let delta = 0;
      if (items.length > 1) {
        // 速度阈值略抬（450→500）：轻甩不误切，明确甩动才换图
        if (offset < -width * 0.22 || velocity < -500) delta = 1;
        else if (offset > width * 0.22 || velocity > 500) delta = -1;
      }
      // 与分页同一速度摩擦：只交接 60%，落位稳
      animateOffset(-delta * width, velocity * SKIN_RELEASE_VELOCITY_SCALE, delta);
    },
    [animateOffset, items.length],
  );

  useEffect(
    () => () => {
      if (slideAnim.current.raf) cancelAnimationFrame(slideAnim.current.raf);
    },
    [],
  );

  const close = useCallback(() => {
    setClosing(true);
    setTimeout(onClose, 180);
  }, [onClose]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
      if (event.key === "ArrowRight") go(1);
      if (event.key === "ArrowLeft") go(-1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close, go]);

  // 当前 + 前后各一张预加载，滑动切换不等待
  const neighbors = useMemo(() => {
    if (!item) return [];
    const picks = [index - 1, index, index + 1]
      .map((i) => items[(i + items.length) % items.length])
      .filter((pick): pick is DetailItem => Boolean(pick));
    return picks.map((pick) => ({ name: pick.name, source: pick.source }));
  }, [items, index, item]);
  const images = useSkinImages(neighbors, true);

  if (!item) return null;
  const url = images.get(item.name);
  const isFav = favSkinNames.has(item.name);

  const download = async () => {
    setDownloading(true);
    const candidates = url ? [url] : skinCandidates(item.name, item.source);
    if (window.DDNetNative) {
      const ok = candidates.some((candidate) =>
        window.DDNetNative!.downloadFile(candidate, `${item.name}.png`),
      );
      showToast(ok ? `正在下载皮肤图 ${item.name}.png` : "下载失败，网络或皮肤库暂时不可用", ok ? "success" : "error");
      setDownloading(false);
      return;
    }
    let lastError = false;
    for (const candidate of candidates) {
      try {
        const response = await fetch(candidate);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const blob = await response.blob();
        const objectUrl = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = objectUrl;
        anchor.download = `${item.name}.png`;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(objectUrl), 4000);
        showToast(`已下载皮肤图 ${item.name}.png`);
        setDownloading(false);
        return;
      } catch {
        lastError = true;
      }
    }
    if (lastError) showToast("下载失败，网络或皮肤库暂时不可用", "error");
    setDownloading(false);
  };

  return (
    <div
      className={`fixed inset-0 z-50 flex items-end justify-center p-4 pb-safe sm:items-center ${
        closing ? "fade-out" : "fade-in"
      }`}
      style={{ background: "rgba(4, 6, 20, 0.72)" }}
      onClick={close}
      role="presentation"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`皮肤 ${item.name} 详情，第 ${index + 1} 个，共 ${items.length} 个`}
        className={`panel w-full max-w-sm overflow-hidden ${closing ? "pop-out" : "pop-in"}`}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="p-4">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <p className="break-words text-xl font-black leading-tight [overflow-wrap:anywhere]" title={item.name}>
                {item.name}
              </p>
              {item.note && (
                <p className="mt-0.5 text-sm" style={{ color: "var(--dim)" }}>
                  {item.note} · {sourceLabel(item.source)}
                </p>
              )}
            </div>
            <StarButton
              active={isFav}
              label={`${isFav ? "取消收藏" : "收藏"}皮肤 ${item.name}`}
              onToggle={() => onToggleFavorite(item.name, item.source)}
            />
            <button
              type="button"
              onClick={close}
              aria-label="关闭皮肤详情"
              className="chip pressable flex h-[44px] w-[44px] min-h-[44px] min-w-[44px] shrink-0 items-center justify-center"
            >
              <Icon path={ICONS.close} />
            </button>
          </div>

          <div
            ref={slideViewportRef}
            className="relative mt-3 overflow-hidden rounded-xl"
            style={{ touchAction: "pan-y" }}
            onPointerDown={onSlidePointerDown}
            onPointerMove={onSlidePointerMove}
            onPointerUp={onSlidePointerEnd}
            onPointerCancel={onSlidePointerEnd}
          >
            <div
              ref={slideTrackRef}
              className="flex"
              style={{
                transform: items.length > 1 ? "translateX(-100%)" : "translateX(0px)",
              }}
            >
              {(items.length > 1
                ? [
                    items[(index - 1 + items.length) % items.length],
                    item,
                    items[(index + 1) % items.length],
                  ]
                : [item]
              ).map((slide, slideIndex) =>
                slide ? (
                  <div
                    key={`${slideIndex}-${slide.source}:${slide.name}`}
                    className="w-full shrink-0"
                    aria-hidden={slide !== item}
                  >
                    <TeeSkin name={slide.name} url={images.get(slide.name)} hero />
                  </div>
                ) : null,
              )}
            </div>
            {items.length > 1 && (
              <>
                <button
                  type="button"
                  aria-label="上一个皮肤"
                  onClick={() => go(-1)}
                  className="pressable absolute left-2 top-1/2 flex h-[44px] w-[44px] min-h-[44px] min-w-[44px] shrink-0 -translate-y-1/2 items-center justify-center rounded-full"
                  style={{
                    background: "rgba(11, 16, 38, 0.72)",
                    border: "2px solid var(--border)",
                    color: "var(--text)",
                  }}
                >
                  <Icon path={ICONS.chevronLeft} />
                </button>
                <button
                  type="button"
                  aria-label="下一个皮肤"
                  onClick={() => go(1)}
                  className="pressable absolute right-2 top-1/2 flex h-[44px] w-[44px] min-h-[44px] min-w-[44px] shrink-0 -translate-y-1/2 items-center justify-center rounded-full"
                  style={{
                    background: "rgba(11, 16, 38, 0.72)",
                    border: "2px solid var(--border)",
                    color: "var(--text)",
                  }}
                >
                  <Icon path={ICONS.chevronRight} />
                </button>
              </>
            )}
          </div>

          {items.length > 1 && (
            <p className="num mt-2.5 text-center text-sm font-bold" style={{ color: "var(--dim)" }}>
              {index + 1} / {items.length}
              <span className="ml-2 font-normal">左右滑或点箭头切换</span>
            </p>
          )}

          <div className="mt-3 grid grid-cols-2 gap-2.5">
            <CopyButton
              name={item.name}
              copied={copiedKey === `skin:${item.name}`}
              onCopy={() =>
                onCopy(item.name, `skin:${item.name}`, `已复制皮肤名 ${item.name}`)
              }
            />
            <button
              type="button"
              onClick={download}
              disabled={downloading}
              aria-label={`下载皮肤 ${item.name} 的图片`}
              className="pressable flex min-h-11 items-center justify-center gap-1.5 rounded-full py-2 text-base font-black disabled:opacity-50"
              style={{ background: "var(--accent)", color: "var(--on-accent)" }}
            >
              <span className={downloading ? "animate-bounce" : ""}>
                <Icon path={ICONS.download} />
              </span>
              {downloading ? "下载中" : "下载皮肤图"}
            </button>
          </div>
          <p className="mt-3 text-xs" style={{ color: "var(--dim)" }}>
            复制皮肤名后，在游戏的皮肤设置里粘贴即可使用同款。
          </p>
        </div>
        <div className="grass-strip" aria-hidden="true" />
      </div>
    </div>
  );
}
