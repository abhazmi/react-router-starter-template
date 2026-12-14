// Prepares a video for TikTok in the browser.
//
// Modes (applied to the source, or to its 1080p H.264 copy when "to1080" is on):
// - "hq":     header-only patch (see hdpatch.ts). Picture and sound unchanged.
// - "smooth": timescale patch for 60/120 fps clips; all frames kept, the clip
//             shows as `div` times longer (div = round(fps / 30)).
//
// Nothing is uploaded anywhere; all work happens on the device.

export type VideoInfo = {
  duration: number;
  width: number;
  height: number;
  fps: number;
  bitrate: number;
  codec: string | null;
  hdr: boolean;
  hasAudio: boolean;
  size: number;
};

export type Mode = "hq" | "smooth";

export type Eligibility = { ok: true } | { ok: false; reason: string };

const CODEC_NAMES: Record<string, string> = { avc: "H.264", hevc: "HEVC", vp9: "VP9", av1: "AV1" };
export const codecName = (c: string | null) => (c ? (CODEC_NAMES[c] ?? c) : "؟");

export async function readVideoInfo(file: File): Promise<VideoInfo> {
  const { Input, BlobSource, ALL_FORMATS } = await import("mediabunny");
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  try {
    const video = await input.getPrimaryVideoTrack();
    if (!video) throw new Error("NO_VIDEO_TRACK");
    const audio = await input.getPrimaryAudioTrack();
    const [duration, width, height, stats, hdr] = await Promise.all([
      input.computeDuration(),
      video.getDisplayWidth(),
      video.getDisplayHeight(),
      video.computePacketStats(120),
      video.hasHighDynamicRange().catch(() => false),
    ]);
    return {
      duration,
      width,
      height,
      fps: stats.averagePacketRate,
      bitrate: stats.averageBitrate,
      codec: video.codec,
      hdr,
      hasAudio: audio !== null,
      size: file.size,
    };
  } finally {
    input.dispose();
  }
}

/** Smooth mode is offered for 45+ fps clips. */
export const smoothDiv = (fps: number) => Math.max(2, Math.round(fps / 30));
export const canSmooth = (info: VideoInfo) => info.fps >= 45;

/** Whether the 1080p conversion is recommended (and turned on by default). */
export function needs1080(info: VideoInfo) {
  const short = Math.min(info.width, info.height);
  return short > 1088 || (info.bitrate > 20e6 && short >= 700);
}

export type Note = { type: "ok" | "warn" | "bad"; text: string };

/** What to tell the user about this source; `ok` false blocks the button. */
export function checkSource(info: VideoInfo, mode: Mode): { ok: boolean; notes: Note[] } {
  const notes: Note[] = [];
  if (info.codec !== "avc" && info.codec !== "hevc") {
    return { ok: false, notes: [{ type: "bad", text: `المقطع ${codecName(info.codec)}. صدّره H.264 بصيغة MP4 أو MOV.` }] };
  }
  if (!info.hasAudio && mode === "hq") {
    return { ok: false, notes: [{ type: "bad", text: "المقطع بدون صوت. صدّره من CapCut مع أي صوت ولو خفيف." }] };
  }
  if (info.fps < 45) notes.push({ type: "warn", text: `المقطع ${Math.round(info.fps)} فريم. صوّره أو صدّره 60 فريم لنتيجة أنعم.` });
  if (info.codec === "hevc") notes.push({ type: "warn", text: "الأفضل H.264: صدّره H.264 أو صوّر بإعداد «الأكثر توافقاً»." });
  if (info.bitrate > 0 && info.bitrate < 10e6) notes.push({ type: "warn", text: "البت ريت أقل من 10 Mb/s. صدّره بجودة أعلى لنتيجة أوضح." });
  if (!notes.length) notes.push({ type: "ok", text: "المقطع ممتاز ✓ جاهز للتجهيز." });
  return { ok: true, notes };
}

/** Whether this browser can make the re-encoded copy. */
export function canMakeLight() {
  return typeof window !== "undefined" && "VideoEncoder" in window && "VideoDecoder" in window;
}

/** Turns 59.94 / 29.97-style rates into their exact NTSC values, as the 7-u8 patch does. */
export function exactFps(fps: number) {
  for (const base of [24, 30, 48, 60, 90, 120, 144, 240]) {
    const ntsc = (base * 1000) / 1001;
    if (Math.abs(fps - ntsc) < 0.01) return ntsc;
    if (Math.abs(fps - base) < 0.01) return base;
  }
  return fps;
}

export type Result = {
  blob: Blob;
  width: number;
  height: number;
  fps: number;
  codec: string;
  /** How the video was made: original picture kept, or the 1080p re-encode. */
  video: "copy" | "light";
  duration?: number;
  frames?: number;
};

export type Job = { promise: Promise<Result>; cancel: () => void };

export type Phase = "loading" | "encoding";

export class PrepareError extends Error {
  constructor(
    public code:
      | "NOT_ELIGIBLE"
      | "NO_ENCODER"
      | "UNDECODABLE"
      | "NOT_SMALLER"
      | "INVALID"
      | "CANCELED",
    message?: string,
  ) {
    super(message ?? code);
  }
}

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

export function prepareForTikTok(
  file: File,
  info: VideoInfo,
  mode: Mode,
  opts: { to1080: boolean },
  onProgress: (p: number) => void,
  onPhase: (p: Phase) => void = () => {},
): Job {
  let canceled = false;
  let inner: Job | null = null;
  const promise = (async (): Promise<Result> => {
    const check = checkSource(info, mode);
    if (!check.ok) throw new PrepareError("NOT_ELIGIBLE", check.notes[0].text);
    const { hdPatch, isHdPatched, timescalePatch } = await import("./hdpatch");
    if (await isHdPatched(file)) throw new PrepareError("NOT_ELIGIBLE", "هذا المقطع متجهّز من قبل. اختر الملف الأصلي.");

    let src: Blob = file;
    let width = info.width;
    let height = info.height;
    let codec = codecName(info.codec);
    let video: Result["video"] = "copy";
    if (opts.to1080) {
      inner = convert1080(file, info, (p) => onProgress(p * 0.95), onPhase);
      const r = await inner.promise;
      src = r.blob;
      ({ width, height, codec } = r);
      video = "light";
    }
    if (canceled) throw new PrepareError("CANCELED");
    onPhase("encoding");

    let blob: Blob;
    let duration = info.duration;
    if (mode === "smooth") {
      const div = smoothDiv(info.fps);
      blob = await timescalePatch(src, div);
      duration = info.duration * div;
    } else {
      blob = (await hdPatch(src)).blob;
    }

    // Verify the result still reads, with every frame and the expected duration.
    const after = await readVideoInfo(new File([blob], "out.mp4", { type: "video/mp4" }));
    if (Math.abs(after.duration - duration) > Math.max(0.2, duration * 0.01)) {
      throw new PrepareError("INVALID", `verify: ${after.duration}/${duration}`);
    }
    onProgress(1);
    return { blob, width, height, fps: exactFps(info.fps), codec, video, duration: after.duration, frames: Math.round(after.duration * after.fps) };
  })();
  return {
    promise,
    cancel: () => {
      canceled = true;
      inner?.cancel();
    },
  };
}

/** H.264 at most 1080p (short side), 10 Mb/s at 50+ fps or 8 Mb/s, audio kept. */
function convert1080(
  file: File,
  info: VideoInfo,
  onProgress: (p: number) => void,
  onPhase: (p: Phase) => void,
): Job {
  let cancelRequested = false;
  let conversion: { cancel: () => Promise<void> } | null = null;

  const promise = (async (): Promise<Result> => {
    const mb = await import("mediabunny");
    if (!canMakeLight()) throw new PrepareError("NO_ENCODER");

    // The light copy: H.264 at most 1080p (short side) and 60 fps.
    const scale = Math.min(1, 1080 / Math.min(info.width, info.height));
    const width = even(info.width * scale);
    const height = even(info.height * scale);
    const fps = Math.min(60, Math.round(info.fps) || 30);
    const quality = new mb.Quality(fps >= 50 ? 10_000_000 : 8_000_000);
    const ok = async (c: "avc" | "hevc") => mb.canEncodeVideo(c, { width, height, quality, frameRate: fps });
    let codec: "avc" | "hevc";
    if (await ok("avc")) codec = "avc";
    else if (await ok("hevc")) codec = "hevc";
    else throw new PrepareError("NO_ENCODER");
    if (info.hasAudio && !(await mb.canEncodeAudio("aac"))) {
      const { registerAacEncoder } = await import("@mediabunny/aac-encoder");
      registerAacEncoder();
    }
    if (cancelRequested) throw new PrepareError("CANCELED");
    onPhase("encoding");

    const input = new mb.Input({ source: new mb.BlobSource(file), formats: mb.ALL_FORMATS });
    const target = new mb.BufferTarget();
    const output = new mb.Output({ format: new mb.Mp4OutputFormat({ fastStart: "in-memory" }), target });
    try {
      const conv = await mb.Conversion.init({
        input,
        output,
        tracks: "primary",
        video: {
          width,
          height,
          fit: "contain",
          frameRate: fps,
          codec,
          keyFrameInterval: 2,
          quality,
          forceTranscode: true,
          allowTransformationMetadata: false,
        },
        // AAC (what phones record) is copied; anything else becomes AAC.
        audio: { codec: "aac" },
        tags: {},
        showWarnings: false,
      });
      conversion = conv;
      if (!conv.isValid) {
        const reasons = conv.discardedTracks.map((t) => t.reason);
        throw new PrepareError(
          reasons.some((r) => r.startsWith("undecodable")) ? "UNDECODABLE" : "INVALID",
          reasons.join(", "),
        );
      }
      if (cancelRequested) {
        await conv.cancel();
        throw new PrepareError("CANCELED");
      }
      conv.onProgress = (p) => onProgress(p);
      await conv.execute();
    } catch (e) {
      if (e instanceof mb.ConversionCanceledError || cancelRequested) throw new PrepareError("CANCELED");
      throw e;
    } finally {
      input.dispose();
    }

    const buffer = target.buffer;
    if (!buffer) throw new PrepareError("INVALID", "empty output");
    const blob = new Blob([buffer], { type: "video/mp4" });
    return {
      blob,
      width,
      height,
      fps,
      codec: CODEC_NAMES[codec],
      video: "light",
    };
  })();

  return {
    promise,
    cancel: () => {
      cancelRequested = true;
      void conversion?.cancel();
    },
  };
}


export function formatBytes(bytes: number) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function formatDuration(seconds: number) {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
