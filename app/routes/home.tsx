import { useEffect, useRef, useState } from "react";
import type { Route } from "./+types/home";
import "./home.css";
import {
  PrepareError,
  canMakeLight,
  canSmooth,
  checkSource,
  codecName,
  formatBytes,
  formatDuration,
  needs1080,
  prepareForTikTok,
  readVideoInfo,
  smoothDiv,
  type Job,
  type Mode,
  type Result,
  type VideoInfo,
} from "../tiktok/encoder";

const UPLOAD_URL = "https://www.tiktok.com/tiktokstudio/upload?from=webapp";

export function meta({}: Route.MetaArgs) {
  return [
    { title: "تيك توك HD · ارفع مقطعك على تيك توك بأعلى جودة" },
    {
      name: "description",
      content: "ارفع مقطعك على تيك توك بأعلى جودة — بدون ضغط، ومجاناً. كل شي من جوالك.",
    },
    { name: "theme-color", content: "#010204" },
  ];
}

type Stage =
  | { kind: "empty" }
  | { kind: "reading" }
  | { kind: "ready"; info: VideoInfo }
  | { kind: "working"; info: VideoInfo; progress: number }
  | { kind: "done"; info: VideoInfo; result: Result; url: string }
  | { kind: "error"; message: string; info?: VideoInfo };

type OS = "ios" | "android" | "other";

export default function Home() {
  const [file, setFile] = useState<File | null>(null);
  const [stage, setStage] = useState<Stage>({ kind: "empty" });
  const [mode, setMode] = useState<Mode>("hq");
  const [to1080, setTo1080] = useState(false);
  const [os, setOs] = useState<OS>("other");
  const [toast, setToast] = useState("");
  const jobRef = useRef<Job | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => {
    const ua = navigator.userAgent;
    const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
    setOs(ios ? "ios" : /Android/i.test(ua) ? "android" : "other");
  }, []);

  // Keep the screen on while working: phones pause the page when the screen locks.
  useEffect(() => {
    if (stage.kind !== "working") return;
    let lock: { release: () => Promise<void> } | null = null;
    const nav = navigator as Navigator & { wakeLock?: { request: (t: "screen") => Promise<typeof lock> } };
    nav.wakeLock?.request("screen").then((l) => (lock = l)).catch(() => {});
    return () => void lock?.release().catch(() => {});
  }, [stage.kind]);

  useEffect(() => {
    if (stage.kind !== "done") return;
    return () => URL.revokeObjectURL(stage.url);
  }, [stage]);

  function say(t: string) {
    setToast(t);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(""), 2600);
  }

  async function pickFile(f: File | undefined) {
    if (!f) return;
    jobRef.current?.cancel();
    setFile(f);
    setMode("hq");
    setStage({ kind: "reading" });
    try {
      const info = await readVideoInfo(f);
      setTo1080(needs1080(info) && canMakeLight());
      setStage({ kind: "ready", info });
    } catch (e) {
      console.error(e);
      setStage({ kind: "error", message: "ما قدرنا نقرأ هذا الملف. اختر مقطع MP4 أو MOV أصلي." });
    }
  }

  function reset() {
    jobRef.current?.cancel();
    setFile(null);
    setStage({ kind: "empty" });
  }

  const info = "info" in stage ? stage.info : undefined;
  const check = info ? checkSource(info, mode) : null;
  const busy = stage.kind === "reading" || stage.kind === "working";
  const smoothOk = !!info && canSmooth(info);
  const div = info ? smoothDiv(info.fps) : 2;

  async function start() {
    if (!file || !info) return;
    setStage({ kind: "working", info, progress: 0 });
    const job = prepareForTikTok(file, info, mode, { to1080 }, (progress) =>
      setStage((s) => (s.kind === "working" ? { ...s, progress } : s)),
    );
    jobRef.current = job;
    try {
      const result = await job.promise;
      setStage({ kind: "done", info, result, url: URL.createObjectURL(result.blob) });
    } catch (e) {
      console.error(e);
      const code = e instanceof PrepareError ? e.code : null;
      if (code === "CANCELED") return setStage({ kind: "ready", info });
      const message =
        code === "NOT_ELIGIBLE"
          ? (e as Error).message
          : code === "NO_ENCODER" || code === "UNDECODABLE"
            ? "جهازك ما قدر يحوّل هذا المقطع لـ1080 — صدّره من CapCut بدقة 1080p و60 فريم وجرّب، أو شيل علامة التحويل."
            : "تعذّر تجهيز المقطع. جرّب مرة ثانية بالملف الأصلي.";
      setStage({ kind: "error", message, info });
    } finally {
      jobRef.current = null;
    }
  }

  const base = file ? file.name.replace(/\.[^.]+$/, "") : "video";
  const outputName = `${base}_HD${mode === "smooth" ? div * 30 : ""}.mp4`;

  // Direct download: Safari (iOS 13+) and Chrome save it to Files/Downloads.
  function save() {
    if (stage.kind !== "done") return;
    const a = document.createElement("a");
    a.href = stage.url;
    a.download = outputName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    say(os === "ios" ? "اضغط «تنزيل» ✓" : "انحفظ ✓");
  }

  // Fallback for in-app browsers where downloads don't work.
  async function share() {
    if (stage.kind !== "done") return;
    const f = new File([stage.result.blob], outputName, { type: "video/mp4" });
    try {
      await navigator.share({ files: [f] });
    } catch (e) {
      if ((e as Error).name !== "AbortError") say("المشاركة ما اشتغلت — استخدم زر الحفظ");
    }
  }

  const canShare =
    typeof navigator !== "undefined" &&
    typeof navigator.canShare === "function" &&
    navigator.canShare({ files: [new File([], "x.mp4", { type: "video/mp4" })] });

  async function copyUrl() {
    try {
      await navigator.clipboard.writeText(UPLOAD_URL);
      say("انسخ الرابط ✓");
    } catch {
      say(UPLOAD_URL);
    }
  }

  const goText =
    stage.kind === "reading"
      ? "جاري الفحص…"
      : stage.kind === "working"
        ? `جاري التجهيز… ${Math.round(stage.progress * 100)}%`
        : check && !check.ok
          ? "ما يصلح"
          : "جهّز الفيديو";

  return (
    <div className="hd" dir="rtl">
      <div className="bg" aria-hidden="true">
        <div className="sweep" />
      </div>

      <main className="wrap">
        <header className="head">
          <div className="reveal" style={{ "--i": 0 } as React.CSSProperties}>
            <div className="lockup">
              <div className="logo" aria-hidden="true">
                HD
              </div>
              <h1 className="name">
                <span className="name-ar">تيك توك HD</span>
                <span className="name-en">TikTok HD</span>
              </h1>
            </div>
          </div>
          <h2 className="hero reveal" style={{ "--i": 1 } as React.CSSProperties}>
            ارفع مقطعك على تيك توك
            <br />
            <span>بأعلى جودة</span>
          </h2>
          <div className="perks reveal" style={{ "--i": 2 } as React.CSSProperties}>
            <span className="free">
              مجاناً <bdi dir="ltr">100%</bdi>
            </span>
            <span>حتى 4K</span>
            <span>60 و120 فريم</span>
            <span>بدون ضغط</span>
          </div>
          <p className="tagline reveal" style={{ "--i": 3 } as React.CSSProperties}>
            تيك توك يعرض ملفك الأصلي بدون ضغط — من جوالك وبثواني.
          </p>
        </header>

        {/* Tool */}
        <section className="card arc reveal" style={{ "--i": 4 } as React.CSSProperties}>
          {!file ? (
            <>
              <label className="drop">
                <input
                  type="file"
                  accept="video/mp4,video/quicktime,video/*"
                  onChange={(e) => {
                    void pickFile(e.target.files?.[0]);
                    e.target.value = "";
                  }}
                />
                <div className="badge">
                  <UploadIcon />
                </div>
                <b>اختر الفيديو من جوالك</b>
                <span>MP4 أو MOV · 60 أو 120 فريم ثابت</span>
              </label>
              <div className="plat">
                <InfoIcon />
                <span>
                  {os === "ios" ? (
                    <>
                      <b>آيفون:</b> اختر الفيديو من <b>تصفح ← الملفات</b> مو من مكتبة الصور — المكتبة تحوّله
                      لـ30 فريم قبل ما يوصل.
                    </>
                  ) : os === "android" ? (
                    <>
                      <b>أندرويد:</b> اختر الفيديو من المعرض أو الملفات مباشرة.
                    </>
                  ) : (
                    <>
                      افتح الصفحة من <b>جوالك</b> — كل الخطوات مصممة للجوال. على الآيفون اختر الفيديو من
                      «الملفات».
                    </>
                  )}
                </span>
              </div>
            </>
          ) : stage.kind !== "done" ? (
            <>
              <div className="file">
                <div className="badge" style={{ width: 40, height: 40 }}>
                  <FilmIcon />
                </div>
                <div className="nm">
                  <b>{file.name}</b>
                  <span>{formatBytes(file.size)}</span>
                </div>
                <button className="x" type="button" aria-label="إزالة الفيديو" onClick={reset} disabled={busy}>
                  ×
                </button>
              </div>

              {info && (
                <div className="stats">
                  <Stat hl label="الفريمات" value={`${Math.round(info.fps)} fps`} />
                  <Stat label="الدقة" value={`${info.width}×${info.height}`} />
                  <Stat label="الكوديك" value={codecName(info.codec)} />
                  <Stat label="المدة" value={formatDuration(info.duration)} />
                  <Stat label="البت ريت" value={`${(info.bitrate / 1e6).toFixed(1)} Mb/s`} />
                  <Stat label="عدد الفريمات" value={String(Math.round(info.duration * info.fps))} />
                </div>
              )}

              {stage.kind === "error" ? (
                <div className="note bad">{stage.message}</div>
              ) : (
                check?.notes.map((n) => (
                  <div key={n.text} className={`note ${n.type}`}>
                    {n.text}
                  </div>
                ))
              )}

              {info && (needs1080(info) || to1080) && (
                <label className={`opt ${to1080 ? "on" : ""}`}>
                  <input
                    type="checkbox"
                    checked={to1080}
                    disabled={busy || !canMakeLight()}
                    onChange={(e) => setTo1080(e.target.checked)}
                  />
                  <span className="sw" aria-hidden="true" />
                  <span className="tx">
                    <b>تحويل إلى 1080p</b>
                    <small>
                      {canMakeLight()
                        ? "ينصح فيه للفيديو 4K أو الثقيل — يمنع التقطيع في تيك توك ويبقى بجودة عالية"
                        : "المتصفح هذا ما يدعم التحويل — صدّره 1080p من CapCut"}
                    </small>
                  </span>
                </label>
              )}

              {smoothOk && (
                <div className="modes">
                  <button
                    type="button"
                    className={`mode ${mode === "hq" ? "on" : ""}`}
                    disabled={busy}
                    onClick={() => setMode("hq")}
                  >
                    <b>جودة عالية</b>
                    <span>الأفضل · المدة طبيعية · بدون ضغط</span>
                  </button>
                  <button
                    type="button"
                    className={`mode ${mode === "smooth" ? "on" : ""}`}
                    disabled={busy}
                    onClick={() => setMode("smooth")}
                  >
                    <b>نعومة {Math.round(info!.fps / 10) * 10}</b>
                    <span>كل الفريمات · المدة تحت تطلع ×{div}</span>
                  </button>
                </div>
              )}

              {stage.kind === "working" ? (
                <button className="btn ghost" type="button" onClick={() => jobRef.current?.cancel()}>
                  إلغاء
                </button>
              ) : null}
              <button
                className="btn pri"
                type="button"
                disabled={!info || busy || !check?.ok}
                onClick={() => void start()}
              >
                <SparkIcon />
                <span>{goText}</span>
              </button>
              {stage.kind === "working" && (
                <div className="bar">
                  <i style={{ width: `${Math.round(stage.progress * 100)}%` }} />
                </div>
              )}
            </>
          ) : (
            <>
              <video src={stage.url} controls playsInline muted />
              <div className="cmp">
                <div className="col">
                  <h4>قبل</h4>
                  <Row label="المدة" value={formatDuration(stage.info.duration)} />
                  <Row label="الفريمات" value={`${Math.round(stage.info.fps)} fps`} />
                </div>
                <ArrowIcon />
                <div className="col after">
                  <h4>بعد</h4>
                  <Row label="المدة" value={formatDuration(stage.result.duration ?? stage.info.duration)} />
                  <Row
                    label={stage.result.video === "light" ? "الدقة" : "الفريمات"}
                    value={
                      stage.result.video === "light"
                        ? `${stage.result.width}×${stage.result.height}`
                        : `${Math.round(stage.info.fps)} fps`
                    }
                  />
                </div>
              </div>
              <div className="note ok">
                جاهز ✓{" "}
                {mode === "smooth"
                  ? `كل الفريمات موجودة — المدة تحت تطلع ×${div}.`
                  : "نفس الصورة والصوت بالضبط، بدون أي ضغط."}
              </div>
              <button className="btn pri" type="button" onClick={save}>
                <SaveIcon />
                <span>1 · احفظ الفيديو</span>
              </button>
              <p className="hint">
                {os === "ios"
                  ? "اضغط «تنزيل»، وتلقاه في تطبيق الملفات ← التنزيلات."
                  : "ينحفظ في التنزيلات."}
                {canShare && (
                  <>
                    {" "}
                    ما انحفظ؟{" "}
                    <button className="lnk" type="button" onClick={() => void share()}>
                      احفظه عن طريق المشاركة
                    </button>
                  </>
                )}
              </p>
              <a className="btn tt" href={UPLOAD_URL} target="_blank" rel="noopener noreferrer">
                <TikTokIcon />2 · ارفعه على تيك توك
              </a>
              <p className="hint">
                يفتح صفحة الرفع في موقع تيك توك مباشرة. خلّ الخصوصية <b>«الجميع»</b>، ولا تضيف صوت أو تقص من تيك
                توك. إذا فتح التطبيق بدلها:{" "}
                <button className="lnk" type="button" onClick={() => void copyUrl()}>
                  انسخ الرابط
                </button>{" "}
                والصقه في المتصفح.
              </p>
              <button className="btn ghost" type="button" onClick={reset}>
                تجهيز فيديو ثاني
              </button>
            </>
          )}
        </section>

        {/* Steps */}
        <section className="card reveal" style={{ "--i": 5 } as React.CSSProperties}>
          <div className="card-h">
            <div className="badge">
              <ListIcon />
            </div>
            <div>
              <h2>الطريقة من جوالك</h2>
              <p>5 خطوات وخلصت</p>
            </div>
          </div>
          <ol className="steps">
            <Step n={1} title="صدّر 60 فريم وفيه صوت">
              من الكاميرا أو CapCut، بصيغة <b>H.264</b>.
            </Step>
            <Step n={2} title="اختر الفيديو هنا">
              {os === "ios" ? (
                <>
                  من <b>تصفح ← الملفات</b>. احفظه هناك أول: الصور ← مشاركة ← حفظ في الملفات.
                </>
              ) : os === "android" ? (
                "من المعرض أو الملفات."
              ) : (
                "من جوالك (الآيفون: من «الملفات»)."
              )}
            </Step>
            <Step n={3} title="جهّزه" auto>
              ضغطة وحدة وخلال ثواني.
            </Step>
            <Step n={4} title="احفظه">
              {os === "ios" ? (
                <>
                  اضغط <b>تنزيل</b>، وينحفظ في <b>الملفات ← التنزيلات</b>.
                </>
              ) : (
                <>
                  ينحفظ في <b>التنزيلات</b>.
                </>
              )}
            </Step>
            <Step n={5} title="ارفعه على تيك توك">
              زر «ارفعه على تيك توك» يفتح صفحة الرفع. اختر الملف، خلّ الخصوصية <b>«الجميع»</b>، وانشره زي ما هو —
              لا تضيف صوت ولا تقص من تيك توك، أي تعديل هناك يرجّع الضغط.
            </Step>
          </ol>
        </section>

        {/* FAQ */}
        <section className="card reveal" style={{ "--i": 6 } as React.CSSProperties}>
          <details>
            <summary>صورته 60 والأداة تقول 30!</summary>
            <p>
              على الآيفون لا تختاره من مكتبة الصور مباشرة — المكتبة تحوّله لـ30. من تطبيق الصور: مشاركة ←{" "}
              <b>حفظ في الملفات</b>، واختره هنا من «تصفح». وبعد التجهيز ارفعه من موقع تيك توك اللي يوديك له زر
              «ارفعه على تيك توك».
            </p>
          </details>
          <details>
            <summary>ليش لازم يكون فيه صوت؟</summary>
            <p>
              التعديل يكون على نهاية الصوت، وهو اللي يخلي تيك توك يعرض ملفك الأصلي. بدون صوت ما يشتغل — صدّره من
              CapCut مع أي صوت ولو خفيف.
            </p>
          </details>
          <details>
            <summary>هل المقطع ينرفع لسيرفر؟</summary>
            <p>لا. التجهيز كله يصير داخل جوالك، والمقطع ما ينرفع لأي سيرفر — يروح من جوالك لتيك توك مباشرة.</p>
          </details>
          <details>
            <summary>هل الخدمة مجانية؟</summary>
            <p>إي، مجانية — بدون اشتراك وبدون تسجيل.</p>
          </details>
          <details>
            <summary>وش الفرق بين الوضعين؟</summary>
            <p>
              <b>جودة عالية</b>: الأفضل — تيك توك يعرض ملفك الأصلي بدون ضغط. الموصى به. <b>نعومة</b>: يظهر لمقاطع
              60 فريم وأكثر، يحفظ كل الفريمات على الجوال، بس المدة تحت تطلع أطول ويطلع بطيء على الكمبيوتر.
            </p>
          </details>
        </section>

        <footer className="foot reveal" style={{ "--i": 7 } as React.CSSProperties}>
          <p>تيك توك HD · {new Date().getFullYear()}</p>
        </footer>
      </main>
      <div className={`toast ${toast ? "show" : ""}`} role="status">
        {toast}
      </div>
    </div>
  );
}

function Stat({ label, value, hl }: { label: string; value: string; hl?: boolean }) {
  return (
    <div className={`st ${hl ? "hl" : ""}`}>
      <span>{label}</span>
      <b>{value}</b>
    </div>
  );
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="r">
      <span>{label}</span>
      <b>{value}</b>
    </div>
  );
}

function Step({ n, title, auto, children }: { n: number; title: string; auto?: boolean; children: React.ReactNode }) {
  return (
    <li className={`step ${auto ? "auto" : ""}`} style={{ "--i": n - 1 } as React.CSSProperties}>
      <span className="badge">{n}</span>
      <div>
        <h3>
          {title}
          {auto && <span className="who">تلقائي</span>}
        </h3>
        <p>{children}</p>
      </div>
    </li>
  );
}

const svg = {
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.8,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
};
const UploadIcon = () => (
  <svg {...svg}>
    <path d="M12 16V4M7 9l5-5 5 5M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3" />
  </svg>
);
const InfoIcon = () => (
  <svg {...svg}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 8v5M12 16h.01" />
  </svg>
);
const FilmIcon = () => (
  <svg {...svg}>
    <rect x="3" y="5" width="18" height="14" rx="2" />
    <path d="M10 9l5 3-5 3z" />
  </svg>
);
const SparkIcon = () => (
  <svg {...svg}>
    <path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5L18 18M6 18l2.5-2.5M15.5 8.5L18 6" />
  </svg>
);
const SaveIcon = () => (
  <svg {...svg}>
    <path d="M12 4v12M7 11l5 5 5-5M4 20h16" />
  </svg>
);
const ArrowIcon = () => (
  <svg {...svg}>
    <path d="M19 12H5M11 6l-6 6 6 6" />
  </svg>
);
const ListIcon = () => (
  <svg {...svg}>
    <path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01" />
  </svg>
);
const TikTokIcon = () => (
  <svg viewBox="0 0 24 24" fill="currentColor">
    <path d="M16.6 5.8A4.3 4.3 0 0 1 15.5 3h-3.1v12.4a2.6 2.6 0 1 1-1.8-2.5V9.7a5.7 5.7 0 1 0 4.9 5.7V9a7.4 7.4 0 0 0 4.3 1.4V7.3a4.3 4.3 0 0 1-3.2-1.5z" />
  </svg>
);
