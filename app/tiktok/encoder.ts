// Prepares a video for TikTok in the browser. Two outputs:
//
// - "max": the original picture and sound are kept byte for byte; only the
//   container header is rewritten (bitrate declarations, a tiny audio tail,
//   moov first). See hdpatch.ts. Takes a second or two.
// - "light": for 4K or very heavy files: re-encoded to H.264 at most 1080p
//   (10 Mb/s at 50-60 fps, 8 Mb/s otherwise), then the same header patch.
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

export type Mode = "max" | "light";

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

/** Whether the max-quality (header-only) output can be made from this source. */
export function maxEligibility(info: VideoInfo): Eligibility {
  if (info.codec !== "avc" && info.codec !== "hevc") {
    return { ok: false, reason: `المقطع ${codecName(info.codec)}، والجودة القصوى تحتاج H.264 أو HEVC (MP4/MOV).` };
  }
  if (!info.hasAudio) return { ok: false, reason: "المقطع بدون صوت، والجودة القصوى تحتاج مسار صوت. أضف صوت أو استخدم «نسخة أخف»." };
  return { ok: true };
}

/** Advice shown next to an eligible source (not blocking). */
export function maxAdvice(info: VideoInfo): string[] {
  const out: string[] = [];
  const short = Math.min(info.width, info.height);
  if (short > 1088) out.push("الدقة أعلى من 1080p: تيك توك ممكن يقطّعه. فعّل «نسخة أخف» تحوّله لـ1080p.");
  else if (info.bitrate > 20e6 && short >= 700) out.push("البت ريت عالي جدًا (فوق 20 Mb/s): ممكن يقطّع في تيك توك. فعّل «نسخة أخف».");
  if (info.codec === "hevc") out.push("الأفضل H.264: في الآيفون الإعدادات ← الكاميرا ← التنسيقات ← «الأكثر توافقًا».");
  if (info.bitrate > 0 && info.bitrate < 10e6) out.push("البت ريت أقل من 10 Mb/s: الأفضل تصوّر أو تصدّر بجودة أعلى.");
  if (info.fps < 50) out.push("المقطع أقل من 60 فريم: صوّر بـ60 فريم لنتيجة أنعم.");
  return out;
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
  /** How the video was made: copied HEVC (max), or the lighter WebCodecs re-encode. */
  video: "copy" | "light";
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
  opts: { mute: boolean },
  onProgress: (p: number) => void,
  onPhase: (p: Phase) => void = () => {},
): Job {
  if (mode === "max") return prepareMax(file, info, onProgress, onPhase);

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
    if (!opts.mute && info.hasAudio && !(await mb.canEncodeAudio("aac"))) {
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
        audio: opts.mute ? { discard: true } : { codec: "aac" },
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
    if (buffer.byteLength >= file.size) throw new PrepareError("NOT_SMALLER");
    let blob = new Blob([buffer], { type: "video/mp4" });
    if (!opts.mute && info.hasAudio) {
      const { hdPatch } = await import("./hdpatch");
      blob = (await hdPatch(blob)).blob;
    }
    onProgress(1);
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

function prepareMax(
  file: File,
  info: VideoInfo,
  onProgress: (p: number) => void,
  onPhase: (p: Phase) => void,
): Job {
  let canceled = false;
  const promise = (async (): Promise<Result> => {
    const e = maxEligibility(info);
    if (!e.ok) throw new PrepareError("NOT_ELIGIBLE", e.reason);
    const { hdPatch, isHdPatched } = await import("./hdpatch");
    if (await isHdPatched(file)) {
      throw new PrepareError("NOT_ELIGIBLE", "هذا المقطع متعدّل من قبل. اختر الملف الأصلي.");
    }
    if (canceled) throw new PrepareError("CANCELED");
    onPhase("encoding");
    onProgress(0.3);
    const { blob } = await hdPatch(file);
    if (canceled) throw new PrepareError("CANCELED");

    // Verify: same frames, same duration, still decodable.
    onProgress(0.7);
    const after = await readVideoInfo(new File([blob], "out.mp4", { type: "video/mp4" }));
    if (Math.abs(after.duration - info.duration) > 0.1 || Math.abs(after.fps - info.fps) > 0.5 || !after.hasAudio) {
      throw new PrepareError("INVALID", `verify: ${after.duration}/${info.duration} ${after.fps}/${info.fps}`);
    }
    onProgress(1);
    return {
      blob,
      width: info.width,
      height: info.height,
      fps: exactFps(info.fps),
      codec: `${codecName(info.codec)} (الأصل بدون إعادة ترميز)`,
      video: "copy",
    };
  })();
  return {
    promise,
    cancel: () => {
      canceled = true;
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
