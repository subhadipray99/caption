const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawn } = require("child_process");
const express = require("express");
const multer = require("multer");
const ffmpegPath = require("ffmpeg-static");
const { SarvamAIClient } = require("sarvamai");
const { buildCaptions } = require("./lib/captions");
const { buildAss } = require("./lib/ass");
const { getWordTimestamps, alignTranscriptWithAcoustics, buildCaptionsFromWords } = require("./lib/aligner");
const { convertHindiToHinglish } = require("./lib/hinglish");
const { convertBengaliToBengalish } = require("./lib/bengalish");
const { supabase } = require("./lib/supabase");
const {
  getUserBalance,
  addCredits,
  deductCredits,
  createRazorpayOrder,
  verifyRazorpayPayment,
} = require("./lib/billing");
const {
  isConfigured: r2Configured,
  getUploadPresignedUrl,
  getDownloadPresignedUrl,
  uploadFileToR2,
  downloadFileFromR2,
  deleteFromR2,
  deleteProjectFromR2,
} = require("./lib/r2");

try {
  if (fs.existsSync(".env")) {
    process.loadEnvFile();
  }
} catch (e) {
  // On Render/cloud environments, env variables are injected via process.env directly
}
if (!process.env.SARVAM_API_KEY) {
  console.error("SARVAM_API_KEY is not set in .env");
  process.exit(1);
}

const client = new SarvamAIClient({ apiSubscriptionKey: process.env.SARVAM_API_KEY });
const PROJECTS_DIR = path.join(__dirname, "projects");
fs.mkdirSync(PROJECTS_DIR, { recursive: true });

const app = express();
app.use((req, res, next) => {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
  res.header("Access-Control-Allow-Headers", "Content-Type,Authorization");
  if (req.method === "OPTIONS") return res.sendStatus(200);
  next();
});
app.use(express.json({ limit: "5mb" }));
app.get("/health", (req, res) => res.status(200).json({ status: "ok", uptime: process.uptime(), timestamp: Date.now() }));
app.get("/favicon.ico", (req, res) => res.status(204).end());
app.use(express.static(path.join(__dirname, "public"), { extensions: ["html"] }));

const authEnabled = () => Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);
const MEDIA_SECRET = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SARVAM_API_KEY || crypto.randomBytes(32).toString("hex");

function signMediaToken(projectId, ttlSec = 3600) {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const sig = crypto.createHmac("sha256", MEDIA_SECRET).update(`${projectId}:${exp}`).digest("hex");
  return `${exp}.${sig}`;
}

function verifyMediaToken(projectId, token) {
  if (!token || typeof token !== "string") return false;
  const parts = token.split(".");
  if (parts.length !== 2) return false;
  const [expStr, sig] = parts;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const expected = crypto.createHmac("sha256", MEDIA_SECRET).update(`${projectId}:${exp}`).digest("hex");
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const withMediaToken = (p) => (p ? { ...p, mediaToken: signMediaToken(p.id) } : p);

async function requireAuth(req, res, next) {
  if (!authEnabled()) return next();
  const user = await getAuthUser(req);
  if (!user) {
    return res.status(401).json({
      error: "Authentication required. Please sign in or create an account.",
      code: "AUTH_REQUIRED",
    });
  }
  req.user = user;
  next();
}

async function requireAuthOrMediaToken(req, res, next) {
  if (!authEnabled()) return next();
  if (req.params.id && verifyMediaToken(req.params.id, req.query.mt)) {
    return next();
  }
  return requireAuth(req, res, next);
}

// ---------- project helpers ----------
const projDir = (id) => path.join(PROJECTS_DIR, id);
const projFile = (id) => path.join(projDir(id), "project.json");
const validId = (id) => /^[a-f0-9]{16}$/.test(id) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
const activeExports = new Set();

function load(id) {
  return JSON.parse(fs.readFileSync(projFile(id), "utf8"));
}
function save(p, { syncRemote = true } = {}) {
  fs.writeFileSync(projFile(p.id), JSON.stringify(p, null, 2));
  // Async mirror to Supabase (skipped for high-frequency progress ticks)
  if (syncRemote) {
    syncToSupabase(p).catch((err) => console.warn("Supabase sync error:", err.message));
  }
}
function update(id, patch, opts) {
  const p = { ...load(id), ...patch };
  save(p, opts);
  return p;
}

async function syncToSupabase(p) {
  if (!process.env.SUPABASE_URL) return;
  const payload = {
    name: p.name,
    status: p.status,
    progress: p.progress || 0,
    language: p.language || null,
    target_lang: p.targetLang || "auto",
    error: p.error || null,
    captions: p.captions || [],
    style: p.style || null,
    video_url: p.videoUrl || null,
    video_storage_path: p.videoR2Key || null,
    export_file_url: p.exportUrl || null,
    exported_at: p.exportedAt ? new Date(p.exportedAt).toISOString() : null,
    updated_at: new Date().toISOString()
  };
  const { error } = await supabase.from("projects").upsert(
    { id: p.id, ...payload },
    { onConflict: "id" }
  );
  if (error) console.warn("Supabase upsert failed:", error.message);
}

// Ensure video file is downloaded locally onto disk before FFmpeg operations
async function ensureLocalVideo(p) {
  const dir = projDir(p.id);
  fs.mkdirSync(dir, { recursive: true });
  const filename = p.video || "source.mp4";
  const localPath = path.join(dir, filename);

  // 1. If file already exists and is non-empty, use it directly
  if (fs.existsSync(localPath)) {
    try {
      const st = fs.statSync(localPath);
      if (st.size > 0) return localPath;
    } catch {}
  }

  // 2. Fetch missing cloud storage keys from Supabase if needed
  if ((!p.videoR2Key || !p.videoUrl) && process.env.SUPABASE_URL) {
    try {
      const { data: sp } = await supabase.from("projects").select("*").eq("id", p.id).maybeSingle();
      if (sp) {
        if (!p.videoR2Key && sp.video_storage_path) p.videoR2Key = sp.video_storage_path;
        if (!p.videoUrl && sp.video_url) p.videoUrl = sp.video_url;
        if (sp.video_storage_path && !p.video) p.video = path.basename(sp.video_storage_path);
      }
    } catch (dbErr) {
      console.warn("Could not query Supabase for video storage path:", dbErr.message);
    }
  }

  // 3. Download from Cloudflare R2 if key is known
  if (p.videoR2Key && r2Configured) {
    try {
      console.log(`Downloading video from R2 (${p.videoR2Key}) to ${localPath}...`);
      await downloadFileFromR2(p.videoR2Key.trim(), localPath);
      if (fs.existsSync(localPath) && fs.statSync(localPath).size > 0) {
        return localPath;
      }
    } catch (r2Err) {
      console.warn(`Failed to download from R2 (${p.videoR2Key}):`, r2Err.message);
    }
  }

  // 4. Download from videoUrl if available
  if (p.videoUrl) {
    try {
      console.log(`Downloading video from videoUrl (${p.videoUrl}) to ${localPath}...`);
      const resp = await fetch(p.videoUrl, { signal: AbortSignal.timeout(120_000) });
      if (resp.ok) {
        const fileStream = fs.createWriteStream(localPath);
        const { pipeline } = require("stream/promises");
        const { Readable } = require("stream");
        await pipeline(Readable.fromWeb(resp.body), fileStream);
        if (fs.existsSync(localPath) && fs.statSync(localPath).size > 0) {
          return localPath;
        }
      }
    } catch (urlErr) {
      console.warn(`Failed to download from videoUrl (${p.videoUrl}):`, urlErr.message);
    }
  }

  // 5. Look for any existing video in the project directory
  try {
    const files = fs.readdirSync(dir);
    const anyVideo = files.find((f) => f.match(/\.(mp4|mov|webm|mkv|avi)$/i) && f !== "captioned.mp4");
    if (anyVideo) {
      const foundPath = path.join(dir, anyVideo);
      if (fs.statSync(foundPath).size > 0) {
        p.video = anyVideo;
        return foundPath;
      }
    }
  } catch {}

  throw new Error(`Video file ${filename} not found on server or cloud storage`);
}

function runFfmpeg(args, { cwd, duration, onProgress, timeoutMs = 600_000 } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, ["-hide_banner", "-y", ...args], { cwd });
    let tail = "";
    let timedOut = false;
    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          try { proc.kill("SIGKILL"); } catch {}
        }, timeoutMs)
      : null;

    proc.stderr.on("data", (d) => {
      const s = d.toString();
      tail = (tail + s).slice(-4000);
      const m = s.match(/time=(\d+):(\d+):(\d+\.\d+)/);
      if (m && duration && onProgress) {
        const t = +m[1] * 3600 + +m[2] * 60 + +m[3];
        onProgress(Math.min(99, Math.round((t / duration) * 100)));
      }
    });
    proc.on("error", (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    proc.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (timedOut) return reject(new Error("ffmpeg timed out while processing video."));
      return code === 0 ? resolve() : reject(new Error("ffmpeg failed:\n" + tail.split("\n").slice(-6).join("\n")));
    });
  });
}

// Waveform: 100 peaks per second (0-100), from the extracted speech audio.
function computePeaks(dir) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath, ["-hide_banner", "-i", "audio.mp3", "-f", "s16le", "-ac", "1", "-ar", "8000", "-"], { cwd: dir });
    const peaks = [];
    let max = 0, n = 0, leftover = null;
    proc.stdout.on("data", (buf) => {
      if (leftover) { buf = Buffer.concat([leftover, buf]); leftover = null; }
      const usable = buf.length - (buf.length % 2);
      if (usable < buf.length) leftover = buf.subarray(usable);
      for (let i = 0; i < usable; i += 2) {
        const v = Math.abs(buf.readInt16LE(i));
        if (v > max) max = v;
        if (++n === 80) { peaks.push(max); max = 0; n = 0; }
      }
    });
    proc.stderr.resume();
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code !== 0) return reject(new Error("peak extraction failed"));
      const sorted = peaks.slice().sort((a, b) => a - b);
      const top = Math.max(1, sorted[Math.floor(sorted.length * 0.99)] || 1);
      const norm = peaks.map((v) => Math.min(100, Math.round((v / top) * 100)));
      fs.writeFileSync(path.join(dir, "peaks.json"), JSON.stringify({ rate: 100, peaks: norm }));
      resolve();
    });
  });
}

// ---------- upload ----------
const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      req.projectId = crypto.randomUUID();
      fs.mkdirSync(projDir(req.projectId), { recursive: true });
      cb(null, projDir(req.projectId));
    },
    filename: (req, file, cb) => cb(null, "source" + (path.extname(file.originalname) || ".mp4").toLowerCase()),
  }),
  fileFilter: (req, file, cb) => cb(null, file.mimetype.startsWith("video/") || file.mimetype.startsWith("audio/")),
});

// Pre-signed direct upload URL generator (Client -> Cloudflare R2 directly)
app.post("/api/uploads/presign", requireAuth, async (req, res) => {
  try {
    const { filename, contentType } = req.body || {};
    const ext = (path.extname(filename || "") || ".mp4").toLowerCase();
    const projectId = crypto.randomUUID();
    const key = `uploads/${projectId}/source${ext}`;
    
    if (r2Configured) {
      const uploadUrl = await getUploadPresignedUrl(key, contentType || "video/mp4", 3600);
      const publicBase = process.env.R2_PUBLIC_DEV_URL ? process.env.R2_PUBLIC_DEV_URL.replace(/\/$/, "") : null;
      const publicUrl = publicBase ? `${publicBase}/${key}` : null;
      return res.json({
        projectId,
        key,
        uploadUrl,
        publicUrl,
        r2: true,
      });
    }

    // Fallback if R2 credentials are not set
    res.json({ projectId, r2: false });
  } catch (err) {
    console.error("Presign error:", err);
    res.status(500).json({ error: "Failed to generate upload URL: " + err.message });
  }
});

// Create project from direct R2 upload
app.post("/api/projects/from-r2", requireAuth, async (req, res) => {
  try {
    const { id, name, key, publicUrl } = req.body;
    if (!id || !key) return res.status(400).json({ error: "id and key required" });
    
    const dir = projDir(id);
    fs.mkdirSync(dir, { recursive: true });
    const ext = (path.extname(key) || ".mp4").toLowerCase();
    const filename = `source${ext}`;
    const localDest = path.join(dir, filename);

    // Stream download from R2 to local worker cache so ffmpeg & Sarvam can process it
    if (r2Configured) {
      await downloadFileFromR2(key, localDest);
    }

    const p = {
      id,
      name: name || "video" + ext,
      video: filename,
      videoR2Key: key,
      videoUrl: publicUrl || null,
      createdAt: Date.now(),
      status: "uploaded",
      progress: 0,
      error: null,
      language: null,
      captions: [],
      style: null,
      exportFile: null,
    };
    save(p);
    res.json(withMediaToken(p));
  } catch (err) {
    console.error("Failed to create project from R2:", err);
    res.status(500).json({ error: "Failed to finalize R2 upload: " + err.message });
  }
});

app.post("/api/projects", requireAuth, upload.single("video"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Please drop a video file." });
  const p = {
    id: req.projectId,
    name: req.file.originalname,
    video: req.file.filename,
    videoR2Key: null,
    videoUrl: null,
    createdAt: Date.now(),
    status: "uploaded",
    progress: 0,
    error: null,
    language: null,
    captions: [],
    style: null,
    exportFile: null,
  };

  // Asynchronously upload local copy to R2 in background
  if (r2Configured) {
    const key = `uploads/${p.id}/${p.video}`;
    const localFile = path.join(projDir(p.id), p.video);
    uploadFileToR2(localFile, key, req.file.mimetype)
      .then(() => {
        p.videoR2Key = key;
        if (process.env.R2_PUBLIC_DEV_URL) {
          p.videoUrl = `${process.env.R2_PUBLIC_DEV_URL.replace(/\/$/, "")}/${key}`;
        }
        save(p);
      })
      .catch((e) => console.warn("Background R2 upload failed:", e.message));
  }

  save(p);
  res.json(withMediaToken(p));
});

app.get("/api/projects", requireAuth, async (req, res) => {
  try {
    const list = fs
      .readdirSync(PROJECTS_DIR)
      .filter((id) => validId(id) && fs.existsSync(projFile(id)))
      .map((id) => {
        const { captions, ...meta } = load(id);
        return { ...meta, captionCount: (captions || []).length };
      });

    // Merge with Supabase projects if available
    if (process.env.SUPABASE_URL) {
      const { data: supaProjects } = await supabase.from("projects").select("*").order("created_at", { ascending: false });
      if (supaProjects && supaProjects.length > 0) {
        for (const sp of supaProjects) {
          if (!list.some(p => p.id === sp.id)) {
            list.push({
              id: sp.id,
              name: sp.name,
              video: path.basename(sp.video_storage_path || "source.mp4"),
              videoR2Key: sp.video_storage_path,
              videoUrl: sp.video_url,
              createdAt: new Date(sp.created_at).getTime(),
              status: sp.status,
              progress: sp.progress || 0,
              language: sp.language,
              targetLang: sp.target_lang,
              error: sp.error,
              captionCount: (sp.captions || []).length,
              exportFile: sp.export_file_url ? "captioned.mp4" : null,
              exportUrl: sp.export_file_url,
              exportedAt: sp.exported_at ? new Date(sp.exported_at).getTime() : null,
            });
          }
        }
      }
    }

    list.sort((a, b) => b.createdAt - a.createdAt);
    res.json(list.map(withMediaToken));
  } catch (err) {
    console.warn("GET /api/projects error:", err.message);
    res.json([]);
  }
});

app.param("id", (req, res, next, id) => {
  if (!validId(id)) return res.status(404).json({ error: "Invalid ID" });
  next();
});

app.get("/api/projects/:id", requireAuth, async (req, res) => {
  const id = req.params.id;
  let p = null;
  if (fs.existsSync(projFile(id))) {
    p = load(id);
  } else if (process.env.SUPABASE_URL) {
    // Fallback: Restore project metadata from Supabase
    const { data: sp } = await supabase.from("projects").select("*").eq("id", id).maybeSingle();
    if (sp) {
      p = {
        id: sp.id,
        name: sp.name,
        video: path.basename(sp.video_storage_path || "source.mp4"),
        videoR2Key: sp.video_storage_path,
        videoUrl: sp.video_url,
        createdAt: new Date(sp.created_at).getTime(),
        status: sp.status,
        progress: sp.progress || 0,
        language: sp.language,
        targetLang: sp.target_lang,
        error: sp.error,
        captions: sp.captions || [],
        style: sp.style,
        exportFile: sp.export_file_url ? "captioned.mp4" : null,
        exportUrl: sp.export_file_url,
        exportedAt: sp.exported_at ? new Date(sp.exported_at).getTime() : null,
      };
      fs.mkdirSync(projDir(id), { recursive: true });
      fs.writeFileSync(projFile(id), JSON.stringify(p, null, 2));
    }
  }

  if (!p) return res.status(404).json({ error: "Not found" });

  // Auto-heal stranded export state (e.g. server restarted while exporting)
  if (p.status === "exporting" && !activeExports.has(p.id)) {
    console.log(`Auto-healing stranded export state for project ${p.id}`);
    p = update(p.id, {
      status: "ready",
      error: p.error || "Previous export was interrupted by server restart. Please export again."
    });
  }

  return res.json(withMediaToken(p));
});

app.post("/api/projects/:id/reset-status", requireAuth, (req, res) => {
  const id = req.params.id;
  activeExports.delete(id);
  const p = update(id, { status: "ready", progress: 0, error: null });
  res.json(withMediaToken(p));
});

const pendingThumbs = new Map();

async function generateThumbnail(id) {
  if (pendingThumbs.has(id)) return pendingThumbs.get(id);
  const job = (async () => {
    const dir = projDir(id);
    const thumbPath = path.join(dir, "thumb.jpg");
    if (fs.existsSync(thumbPath) && fs.statSync(thumbPath).size > 0) return thumbPath;

    fs.mkdirSync(dir, { recursive: true });
    let p = fs.existsSync(projFile(id)) ? load(id) : null;
    if (!p && process.env.SUPABASE_URL) {
      const { data: sp } = await supabase
        .from("projects")
        .select("id, video_url, video_storage_path")
        .eq("id", id)
        .maybeSingle();
      if (sp) {
        p = {
          id: sp.id,
          video: path.basename(sp.video_storage_path || "source.mp4"),
          videoR2Key: sp.video_storage_path,
          videoUrl: sp.video_url,
        };
      }
    }
    if (!p) throw new Error("Project not found");

    let inputArg = null;
    const localCandidate = p.video ? path.join(dir, p.video) : null;
    if (localCandidate && fs.existsSync(localCandidate) && fs.statSync(localCandidate).size > 0) {
      inputArg = localCandidate;
    } else if (p.videoUrl) {
      inputArg = p.videoUrl;
    } else {
      inputArg = await ensureLocalVideo(p);
    }

    const extractFrame = async (seekSec) => {
      await runFfmpeg(
        ["-ss", String(seekSec), "-i", inputArg, "-frames:v", "1", "-vf", "scale=240:-2", "-q:v", "4", "thumb.jpg"],
        { cwd: dir, timeoutMs: 25_000 }
      );
      return fs.existsSync(thumbPath) && fs.statSync(thumbPath).size > 0;
    };

    let ok = await extractFrame(0.5).catch(() => false);
    if (!ok) {
      // Fallback for ultra-short clips (<0.5s) or if remote URL seek failed -> ensure local & grab frame 0
      if (inputArg === p.videoUrl && !localCandidate) {
        try { inputArg = await ensureLocalVideo(p); } catch {}
      }
      ok = await extractFrame(0).catch(() => false);
    }
    if (!ok) throw new Error("Thumbnail extraction produced no frame");
    return thumbPath;
  })().finally(() => pendingThumbs.delete(id));

  pendingThumbs.set(id, job);
  return job;
}

app.get("/api/projects/:id/thumbnail", requireAuthOrMediaToken, async (req, res) => {
  try {
    const thumbPath = await generateThumbnail(req.params.id);
    res.setHeader("Cache-Control", "private, max-age=86400");
    return res.sendFile(thumbPath);
  } catch {
    return res.status(404).end();
  }
});

app.get("/api/projects/:id/video", requireAuthOrMediaToken, async (req, res) => {
  const p = fs.existsSync(projFile(req.params.id)) ? load(req.params.id) : null;
  if (p && p.videoUrl) return res.redirect(p.videoUrl);
  try {
    if (p) {
      const localVid = await ensureLocalVideo(p);
      return res.sendFile(localVid);
    }
  } catch {}
  res.status(404).json({ error: "Video not found" });
});

app.get("/api/projects/:id/peaks", requireAuth, (req, res) => {
  const f = path.join(projDir(req.params.id), "peaks.json");
  if (fs.existsSync(f)) {
    return res.sendFile(f);
  }
  // If not yet generated, return clean empty structure instead of 404 error
  res.json({ rate: 100, peaks: [] });
});

app.put("/api/projects/:id", requireAuth, (req, res) => {
  const current = load(req.params.id);
  const transcribing = ["uploaded", "extracting", "transcribing"].includes(current.status);
  const patch = {};
  if (Array.isArray(req.body.captions) && !transcribing) patch.captions = req.body.captions;
  if (req.body.style) patch.style = req.body.style;
  if (req.body.crop) patch.crop = req.body.crop;
  res.json(update(req.params.id, patch));
});

app.delete("/api/projects/:id", requireAuth, async (req, res) => {
  try {
    const id = req.params.id;
    let videoR2Key = null;
    let exportR2Key = null;
    try {
      if (fs.existsSync(projFile(id))) {
        const meta = load(id);
        videoR2Key = meta.videoR2Key || null;
        exportR2Key = meta.exportR2Key || null;
      }
    } catch {}

    try { fs.rmSync(projDir(id), { recursive: true, force: true }); } catch {}

    if (r2Configured) {
      await Promise.allSettled([
        deleteProjectFromR2(id),
        videoR2Key ? deleteFromR2(videoR2Key) : Promise.resolve(),
        exportR2Key ? deleteFromR2(exportR2Key) : Promise.resolve(),
      ]);
    }

    if (process.env.SUPABASE_URL) {
      await supabase.from("projects").delete().eq("id", id);
    }
    res.json({ ok: true });
  } catch (err) {
    console.error("Delete error:", err);
    res.status(500).json({ error: "Failed to delete: " + (err.message || String(err)) });
  }
});

// ---------- Auth helper ----------
async function getAuthUser(req) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
  const token = authHeader.split(" ")[1];
  if (!token) return null;
  try {
    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (!error && user) return user;
  } catch (e) {}
  return null;
}

// ---------- billing & minute recharge (Razorpay) ----------
app.get("/api/billing/config", (req, res) => {
  res.json({
    keyId: process.env.RAZORPAY_KEY_ID || "",
    configured: Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET),
    inrRate: "₹10 = 5 Minutes",
    minInr: 10,
    minUsd: 1,
  });
});

app.get("/api/billing/balance", async (req, res) => {
  try {
    const user = await getAuthUser(req);
    if (!user) {
      return res.json({ balanceMinutes: 0, balanceSeconds: 0, loggedIn: false });
    }
    const bal = await getUserBalance(user.id);
    res.json({ ...bal, loggedIn: true, email: user.email });
  } catch (err) {
    console.error("GET /api/billing/balance error:", err);
    res.status(500).json({ error: "Failed to fetch balance: " + err.message });
  }
});

app.post("/api/billing/create-order", async (req, res) => {
  try {
    const user = await getAuthUser(req);
    if (!user) {
      return res.status(401).json({ error: "Please sign in to purchase minutes." });
    }
    const { currency, amount } = req.body;
    if (!amount || isNaN(amount)) {
      return res.status(400).json({ error: "Valid amount is required." });
    }

    const orderData = await createRazorpayOrder({
      userId: user.id,
      userEmail: user.email,
      currency,
      amount: Number(amount),
    });

    res.json(orderData);
  } catch (err) {
    console.error("POST /api/billing/create-order error:", err);
    res.status(400).json({ error: err.message || "Failed to create payment order." });
  }
});

app.post("/api/billing/verify-payment", async (req, res) => {
  try {
    const user = await getAuthUser(req);
    if (!user) {
      return res.status(401).json({ error: "Please sign in to verify payment." });
    }
    const { orderId, paymentId, signature } = req.body;
    if (!orderId || !paymentId || !signature) {
      return res.status(400).json({ error: "Missing required payment parameters." });
    }

    const result = await verifyRazorpayPayment({
      userId: user.id,
      orderId,
      paymentId,
      signature,
    });

    res.json(result);
  } catch (err) {
    console.error("POST /api/billing/verify-payment error:", err);
    res.status(400).json({ error: err.message || "Payment verification failed." });
  }
});

// ---------- transcription (Sarvam Batch STT, saaras:v4) ----------
app.post("/api/projects/:id/transcribe", async (req, res) => {
  const p = load(req.params.id);
  const targetLang = req.body?.language || "auto";
  if (["extracting", "transcribing", "converting_hinglish", "converting_bengalish"].includes(p.status)) return res.json(p);

  // Check user minutes/seconds balance
  const user = await getAuthUser(req);
  if (!user && (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY)) {
    return res.status(401).json({
      error: "Please sign in or create an account to transcribe (first-time registered users get 1 min free).",
      code: "AUTH_REQUIRED",
    });
  }

  const durationSec = Math.max(1, Math.round(Number(req.body?.duration) || 60));
  if (user) {
    const { balanceSeconds } = await getUserBalance(user.id);
    if (balanceSeconds < durationSec) {
      return res.status(402).json({
        error: `Insufficient balance to transcribe this video (${durationSec}s required, ${balanceSeconds}s available).`,
        code: "INSUFFICIENT_MINUTES",
        requiredSeconds: durationSec,
        requiredMinutes: Math.ceil(durationSec / 60),
        currentMinutes: Math.round((balanceSeconds / 60) * 10) / 10,
        currentSeconds: balanceSeconds,
      });
    }
  }

  res.json(update(p.id, { status: "extracting", targetLang, progress: 0, error: null }));
  transcribe(p.id, targetLang, user?.id, durationSec).catch((err) => {
    console.error("Transcription failed:", err.message);
    update(p.id, { status: "error", error: err.message });
  });
});

async function transcribe(id, targetLang = "auto", userId = null, durationSec = null) {
  const dir = projDir(id);
  const p = load(id);
  const audio = path.join(dir, "audio.mp3");

  // Ensure local video exists on disk (handles ephemeral Render restart)
  const localVideoPath = await ensureLocalVideo(p);
  p.video = path.basename(localVideoPath);

  // 16 kHz mono speech audio is all the model needs and keeps uploads small.
  await runFfmpeg(["-i", p.video, "-vn", "-ac", "1", "-ar", "16000", "-b:a", "64k", "audio.mp3"], { cwd: dir });
  await computePeaks(dir).catch((e) => console.warn("Waveform failed:", e.message));
  update(id, { status: "transcribing" });

  // Compute exact audio duration of the audio request sent to Sarvam API
  let audioDurationSec = Math.max(1, Math.round(Number(durationSec) || 60));
  try {
    const pkFile = path.join(dir, "peaks.json");
    if (fs.existsSync(pkFile)) {
      const pData = JSON.parse(fs.readFileSync(pkFile, "utf8"));
      if (pData?.peaks?.length && pData.rate) {
        audioDurationSec = Math.max(1, Math.round(pData.peaks.length / pData.rate));
      }
    }
  } catch {}

  // ================= SECURITY LAYER =================
  // Strict check of actual physical audio duration against user balance BEFORE creating Sarvam job
  if (userId) {
    const { balanceSeconds } = await getUserBalance(userId);
    if (balanceSeconds < audioDurationSec) {
      console.warn(`[Security Gate] Blocked Sarvam STT: user ${userId} has ${balanceSeconds}s balance, but audio requires ${audioDurationSec}s.`);
      throw new Error(`Insufficient balance: This video requires ${audioDurationSec}s (${Math.ceil(audioDurationSec / 60)} min), but your balance is ${balanceSeconds}s (${Math.round((balanceSeconds / 60) * 10) / 10} min). Please top up your balance.`);
    }
  } else if (process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error("Authentication required: Please sign in or create an account to transcribe.");
  }
  // ===================================================

  // For Hinglish or Bengalish, transcribe in native script first
  let sarvamLangCode = "unknown";
  if (targetLang === "hinglish" || targetLang === "hi-IN") {
    sarvamLangCode = "hi-IN";
  } else if (targetLang === "bengalish" || targetLang === "bn-IN") {
    sarvamLangCode = "bn-IN";
  } else if (targetLang && targetLang !== "auto") {
    sarvamLangCode = targetLang;
  }

  const job = await client.speechToTextJob.createJob({
    model: "saaras:v4",
    mode: "transcribe",
    languageCode: sarvamLangCode,
    withTimestamps: true,
  });
  await job.uploadFiles([audio], 600);
  await job.start();
  await job.waitUntilComplete(3, 7200);

  const results = await job.getFileResults();
  if (!results.successful.length) {
    throw new Error(results.failed[0]?.error_message || "Sarvam could not transcribe this file.");
  }

  // Deduct balance on the basis of request sent to Sarvam API only (exact audio duration in seconds)
  if (userId) {
    try {
      console.log(`Deducting ${audioDurationSec}s from user ${userId} for Sarvam transcription of project ${id}`);
      await deductCredits(userId, audioDurationSec);
    } catch (deductErr) {
      console.warn("Failed to deduct user credits:", deductErr.message);
    }
  }

  const outDir = path.join(dir, "stt");
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir);
  await job.downloadOutputs(outDir);
  const jsonFile = fs.readdirSync(outDir).find((f) => f.endsWith(".json"));
  if (!jsonFile) throw new Error("No transcript returned.");
  const result = JSON.parse(fs.readFileSync(path.join(outDir, jsonFile), "utf8"));

  const ts = result.timestamps;
  const rawTexts = ts?.words || ts?.chunks;
  
  // Read waveform peaks for acoustic voice boundary alignment
  let peaksData = null;
  try {
    const pkFile = path.join(dir, "peaks.json");
    if (fs.existsSync(pkFile)) {
      peaksData = JSON.parse(fs.readFileSync(pkFile, "utf8"));
    }
  } catch {}

  let finalCaptions = null;
  if (!ts || !rawTexts?.length) {
    if (result.transcript && result.transcript.trim()) {
      const dur = peaksData?.peaks?.length ? +(peaksData.peaks.length / peaksData.rate).toFixed(2) : 15;
      const chunks = [{ text: result.transcript, start: 0, end: dur }];
      finalCaptions = buildCaptions(chunks, peaksData);
    } else {
      throw new Error("No speech detected.");
    }
  } else {
    const chunks = rawTexts.map((text, i) => ({
      text,
      start: ts.start_time_seconds[i] != null ? ts.start_time_seconds[i] : 0,
      end: ts.end_time_seconds[i] != null ? ts.end_time_seconds[i] : 0,
    }));
    finalCaptions = buildCaptions(chunks, peaksData);
  }

  // If user requested Hinglish, convert Devanagari Hindi to natural Romanised Hinglish script
  let hinglishFailed = false;
  if (targetLang === "hinglish") {
    update(id, { status: "converting_hinglish" });
    const openrouterKey = process.env.OPENROUTER_API_KEY;
    if (!openrouterKey) {
      console.warn("OPENROUTER_API_KEY is missing from environment! Hinglish conversion cannot run without it.");
      hinglishFailed = true;
    } else {
      try {
        console.log(`Starting Hinglish transliteration for project ${id} with OpenRouter...`);
        finalCaptions = await convertHindiToHinglish(finalCaptions, openrouterKey);
        if (finalCaptions.success === false) {
          hinglishFailed = true;
          console.warn(`Hinglish transliteration incomplete for project ${id}`);
        } else {
          console.log(`Hinglish transliteration successful for project ${id}`);
        }
      } catch (hinglishErr) {
        console.error("Hinglish conversion error:", hinglishErr.message);
        hinglishFailed = true;
      }
    }
  }

  // If user requested Bengalish, convert Bengali script to natural Romanised Bengalish (Banglish) script
  let bengalishFailed = false;
  if (targetLang === "bengalish") {
    update(id, { status: "converting_bengalish" });
    const openrouterKey = process.env.OPENROUTER_API_KEY;
    if (!openrouterKey) {
      console.warn("OPENROUTER_API_KEY is missing from environment! Bengalish conversion cannot run without it.");
      bengalishFailed = true;
    } else {
      try {
        console.log(`Starting Bengalish transliteration for project ${id} with OpenRouter...`);
        finalCaptions = await convertBengaliToBengalish(finalCaptions, openrouterKey);
        if (finalCaptions.success === false) {
          bengalishFailed = true;
          console.warn(`Bengalish transliteration incomplete for project ${id}`);
        } else {
          console.log(`Bengalish transliteration successful for project ${id}`);
        }
      } catch (bengalishErr) {
        console.error("Bengalish conversion error:", bengalishErr.message);
        bengalishFailed = true;
      }
    }
  }



  let finalLanguage = result.language_code || null;
  if (targetLang === "hinglish") {
    finalLanguage = (!hinglishFailed) ? "Hinglish (Romanised)" : "Hindi (hi-IN)";
  } else if (targetLang === "bengalish") {
    finalLanguage = (!bengalishFailed) ? "Bengalish (Romanised)" : "Bengali (bn-IN)";
  }

  update(id, {
    status: "ready",
    progress: 100,
    language: finalLanguage,
    captions: finalCaptions,
    targetLang,
    hinglishFailed,
    bengalishFailed,
  });

  // Clean up temporary transcription files immediately
  try { fs.rmSync(audio, { force: true }); } catch {}
  try { fs.rmSync(outDir, { recursive: true, force: true }); } catch {}
}

// ---------- retry Hinglish transliteration without re-running Sarvam ----------
app.post("/api/projects/:id/retry-hinglish", requireAuth, async (req, res) => {
  const p = load(req.params.id);
  if (!p) return res.status(404).json({ error: "Project not found" });
  if (!p.captions || !p.captions.length) {
    return res.status(400).json({ error: "No captions found to convert." });
  }

  const openrouterKey = process.env.OPENROUTER_API_KEY;
  if (!openrouterKey) {
    return res.status(500).json({ error: "OPENROUTER_API_KEY is not configured on server." });
  }

  update(p.id, { status: "converting_hinglish", hinglishFailed: false });

  try {
    console.log(`Retrying Hinglish transliteration for project ${p.id}...`);
    const convertedCaptions = await convertHindiToHinglish(p.captions, openrouterKey);
    const failed = convertedCaptions.success === false;

    const updated = update(p.id, {
      status: "ready",
      captions: convertedCaptions,
      language: failed ? "Hindi (hi-IN)" : "Hinglish (Romanised)",
      targetLang: "hinglish",
      hinglishFailed: failed,
    });

    if (failed) {
      return res.status(502).json({
        error: "Hinglish could not be generated, give it another try? [free]",
        project: updated,
      });
    }

    return res.json(updated);
  } catch (err) {
    console.error("Hinglish retry failed:", err.message);
    const updated = update(p.id, {
      status: "ready",
      hinglishFailed: true,
      targetLang: "hinglish",
    });
    return res.status(500).json({ error: err.message, project: updated });
  }
});

// ---------- retry Bengalish transliteration without re-running Sarvam ----------
app.post("/api/projects/:id/retry-bengalish", requireAuth, async (req, res) => {
  const p = load(req.params.id);
  if (!p) return res.status(404).json({ error: "Project not found" });
  if (!p.captions || !p.captions.length) {
    return res.status(400).json({ error: "No captions found to convert." });
  }

  const openrouterKey = process.env.OPENROUTER_API_KEY;
  if (!openrouterKey) {
    return res.status(500).json({ error: "OPENROUTER_API_KEY is not configured on server." });
  }

  update(p.id, { status: "converting_bengalish", bengalishFailed: false });

  try {
    console.log(`Retrying Bengalish transliteration for project ${p.id}...`);
    const convertedCaptions = await convertBengaliToBengalish(p.captions, openrouterKey);
    const failed = convertedCaptions.success === false;

    const updated = update(p.id, {
      status: "ready",
      captions: convertedCaptions,
      language: failed ? "Bengali (bn-IN)" : "Bengalish (Romanised)",
      targetLang: "bengalish",
      bengalishFailed: failed,
    });

    if (failed) {
      return res.status(502).json({
        error: "Bengalish could not be generated, give it another try? [free]",
        project: updated,
      });
    }

    return res.json(updated);
  } catch (err) {
    console.error("Bengalish retry failed:", err.message);
    const updated = update(p.id, {
      status: "ready",
      bengalishFailed: true,
      targetLang: "bengalish",
    });
    return res.status(500).json({ error: err.message, project: updated });
  }
});

// ---------- export (burn captions into video) ----------
app.post("/api/projects/:id/export", requireAuth, (req, res) => {
  const p = load(req.params.id);
  const { width, height, duration, style, crop } = req.body;
  if (!width || !height) return res.status(400).json({ error: "Missing video dimensions." });

  // Prevent duplicate concurrent FFmpeg jobs on the same project
  if (activeExports.has(p.id)) return res.json(withMediaToken(p));

  activeExports.add(p.id);
  res.json(withMediaToken(update(p.id, {
    status: "exporting",
    progress: 0,
    error: null,
    style: style || p.style,
    crop: crop || p.crop
  })));

  (async () => {
    const dir = projDir(p.id);
    const assFile = path.join(dir, "captions.ass");
    const out = "captioned.mp4";
    try {
      const fresh = load(p.id);

      // Ensure video file is downloaded locally before running FFmpeg (handles ephemeral Render restarts)
      const localVideoFile = await ensureLocalVideo(fresh);
      fresh.video = path.basename(localVideoFile);

      let cropFilter = null;
      let assWidth = width;
      let assHeight = height;

      const cropData = crop || fresh.crop;
      if (cropData && cropData.width && cropData.height) {
        let cropW = Math.floor(cropData.width / 2) * 2;
        let cropH = Math.floor(cropData.height / 2) * 2;
        let cropX = Math.max(0, Math.min(width - cropW, Math.floor((cropData.x || 0) / 2) * 2));
        let cropY = Math.max(0, Math.min(height - cropH, Math.floor((cropData.y || 0) / 2) * 2));

        if (cropW > 0 && cropH > 0 && cropW <= width && cropH <= height && (cropW < width || cropH < height || cropX > 0 || cropY > 0)) {
          cropFilter = `crop=${cropW}:${cropH}:${cropX}:${cropY}`;
          assWidth = cropW;
          assHeight = cropH;
        }
      }

      fs.writeFileSync(assFile, buildAss(fresh.captions, fresh.style, assWidth, assHeight));

      const fontsDir = path.resolve(__dirname, "fonts");
      const fontconfigDir = path.resolve(__dirname, "fontconfig");
      const fontconfigFile = path.join(fontconfigDir, "fonts.conf");

      // Configure Fontconfig with absolute fonts path for Linux / Render
      try {
        fs.mkdirSync(fontconfigDir, { recursive: true });
        const absFontsPath = fontsDir.replace(/\\/g, "/");
        fs.writeFileSync(
          fontconfigFile,
          `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <dir>${absFontsPath}</dir>
  <dir prefix="cwd">fonts</dir>
  <dir>/opt/render/project/src/fonts</dir>
  <dir>/usr/share/fonts</dir>
  <dir>/usr/local/share/fonts</dir>
  <cachedir>/tmp/fontconfig-cache</cachedir>

  <match target="pattern">
    <test qual="any" name="family"><string>sans-serif</string></test>
    <edit name="family" mode="prepend" binding="strong">
      <string>Montserrat</string>
    </edit>
  </match>

  <alias>
    <family>Nirmala UI</family>
    <prefer>
      <family>Noto Sans Devanagari</family>
      <family>Noto Sans Bengali</family>
      <family>Noto Sans Tamil</family>
      <family>Noto Sans Telugu</family>
      <family>Noto Sans Gujarati</family>
      <family>Noto Sans Kannada</family>
      <family>Noto Sans Malayalam</family>
      <family>Noto Sans Gurmukhi</family>
    </prefer>
  </alias>

  <config></config>
</fontconfig>
`
        );
      } catch (fcErr) {
        console.warn("Could not write dynamic fonts.conf:", fcErr.message);
      }

      process.env.FONTCONFIG_PATH = fontconfigDir;
      process.env.FONTCONFIG_FILE = fontconfigFile;

      // Relative path to fonts directory from projects/<id> directory
      const relFontsDir = path.relative(dir, fontsDir).replace(/\\/g, "/");

      const vfFilters = [];
      if (cropFilter) {
        vfFilters.push(cropFilter);
      }
      vfFilters.push(`ass=filename=captions.ass:fontsdir=${relFontsDir}`);

      let lastPct = -1;
      let lastTick = 0;
      const exportStartMs = Date.now();
      const timeoutMs = Math.max(240_000, Math.round((Number(duration) || 60) * 15_000));

      await runFfmpeg(
        ["-i", fresh.video, "-vf", vfFilters.join(","), "-c:v", "libx264", "-preset", "superfast", "-crf", "20",
         "-threads", "2", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", out],
        {
          cwd: dir,
          duration,
          timeoutMs,
          onProgress: (progress) => {
            const now = Date.now();
            if (progress >= lastPct + 5 || now - lastTick >= 1500) {
              lastPct = progress;
              lastTick = now;
              update(p.id, { progress }, { syncRemote: false });
            }
          }
        }
      );
      console.log(`Export FFmpeg finished for ${p.id} in ${((Date.now() - exportStartMs) / 1000).toFixed(1)}s`);

      let exportUrl = null;
      let exportR2Key = null;
      if (r2Configured) {
        exportR2Key = `exports/${p.id}/captioned.mp4`;
        try {
          await uploadFileToR2(path.join(dir, out), exportR2Key, "video/mp4");
          if (process.env.R2_PUBLIC_DEV_URL) {
            exportUrl = `${process.env.R2_PUBLIC_DEV_URL.replace(/\/$/, "")}/${exportR2Key}`;
          }
        } catch (r2Err) {
          console.warn("Failed to upload export to R2:", r2Err.message);
        }
      }

      update(p.id, {
        status: "ready",
        progress: 100,
        exportFile: out,
        exportR2Key,
        exportUrl,
        exportedAt: Date.now()
      });

      // Remove duplicate local export file once safely stored in R2
      if (exportUrl) {
        try { fs.rmSync(path.join(dir, out), { force: true }); } catch {}
      }
    } catch (err) {
      console.error("Export failed:", err.message);
      update(p.id, { status: "ready", error: "Export failed: " + err.message });
    } finally {
      try { fs.rmSync(assFile, { force: true }); } catch {}
      activeExports.delete(p.id);
    }
  })();
});

app.get("/api/projects/:id/download", requireAuthOrMediaToken, async (req, res) => {
  const p = fs.existsSync(projFile(req.params.id)) ? load(req.params.id) : null;
  const base = p && p.name ? path.parse(p.name).name : "video";
  const localFile = p && p.exportFile ? path.join(projDir(p.id), p.exportFile) : null;

  if (localFile && fs.existsSync(localFile)) {
    return res.download(localFile, `${base}_captioned.mp4`);
  }

  if (p && p.exportUrl) {
    return res.redirect(p.exportUrl);
  }

  if (p && p.exportR2Key && r2Configured) {
    try {
      const signed = await getDownloadPresignedUrl(p.exportR2Key, 3600);
      return res.redirect(signed);
    } catch {}
  }

  // Fallback to Supabase if local metadata or disk file was cleared on ephemeral container restart
  if (process.env.SUPABASE_URL) {
    try {
      const { data: sp } = await supabase
        .from("projects")
        .select("name, export_url, export_storage_path")
        .eq("id", req.params.id)
        .maybeSingle();

      if (sp && sp.export_url) {
        return res.redirect(sp.export_url);
      }
    } catch (dbErr) {
      console.warn("Could not query Supabase for export_url:", dbErr.message);
    }
  }

  res.status(404).json({ error: "Exported video not found. Please re-export." });
});

// Reset any jobs interrupted by a server restart (both Supabase & local disk)
async function resetInterruptedJobs() {
  if (process.env.SUPABASE_URL) {
    try {
      const { data: stuck } = await supabase
        .from("projects")
        .select("id, status")
        .in("status", ["extracting", "transcribing", "converting_hinglish", "converting_bengalish", "exporting"]);
      if (stuck && stuck.length > 0) {
        console.log(`Resetting ${stuck.length} interrupted job(s) from Supabase...`);
        for (const item of stuck) {
          await supabase.from("projects").update({
            status: item.status === "exporting" ? "ready" : "error",
            error: "Job interrupted by server restart. Please retry.",
            updated_at: new Date().toISOString()
          }).eq("id", item.id);
        }
      }
    } catch (err) {
      console.warn("Error resetting interrupted Supabase jobs:", err.message);
    }
  }

  for (const id of fs.readdirSync(PROJECTS_DIR)) {
    if (!validId(id) || !fs.existsSync(projFile(id))) continue;
    const p = load(id);
    if (["extracting", "transcribing"].includes(p.status)) update(id, { status: "error", error: "Interrupted. Please retry." });
    if (p.status === "exporting") update(id, { status: "ready", error: "Export interrupted. Please retry." });
  }
}
resetInterruptedJobs().catch((err) => console.warn("Reset jobs error:", err.message));

// ---------- Automatic Storage Cleanup Sweeper ----------
const ABANDONED_TTL_MS = Math.max(1, Number(process.env.ABANDONED_TTL_HOURS) || 24) * 3600 * 1000;
const PROJECT_TTL_MS = Math.max(1, Number(process.env.PROJECT_TTL_DAYS) || 7) * 24 * 3600 * 1000;
const LOCAL_CACHE_MS = Math.max(1, Number(process.env.LOCAL_CACHE_HOURS) || 4) * 3600 * 1000;

async function cleanupOldStorage() {
  const now = Date.now();
  let purgedProjects = 0;
  let prunedLocalFiles = 0;

  try {
    // 1. Clean expired projects in Supabase + R2 + local disk
    if (process.env.SUPABASE_URL) {
      const { data: rows, error } = await supabase
        .from("projects")
        .select("id, status, updated_at, created_at, video_storage_path, export_file_url");
      if (!error && rows) {
        for (const row of rows) {
          if (activeExports.has(row.id)) continue;
          const lastTouch = new Date(row.updated_at || row.created_at).getTime();
          if (!Number.isFinite(lastTouch)) continue;
          const age = now - lastTouch;
          const isAbandoned = row.status === "uploaded" || row.status === "error";
          if ((isAbandoned && age > ABANDONED_TTL_MS) || age > PROJECT_TTL_MS) {
            try { fs.rmSync(projDir(row.id), { recursive: true, force: true }); } catch {}
            if (r2Configured) {
              await Promise.allSettled([
                deleteProjectFromR2(row.id),
                row.video_storage_path ? deleteFromR2(row.video_storage_path) : Promise.resolve(),
              ]);
            }
            await supabase.from("projects").delete().eq("id", row.id);
            purgedProjects++;
          }
        }
      }
    }

    // 2. Clean stale local disk files and orphan directories
    for (const id of fs.readdirSync(PROJECTS_DIR)) {
      if (!validId(id) || activeExports.has(id)) continue;
      const dir = projDir(id);
      const pFile = projFile(id);
      if (!fs.existsSync(pFile)) {
        try {
          if (now - fs.statSync(dir).mtimeMs > ABANDONED_TTL_MS) {
            fs.rmSync(dir, { recursive: true, force: true });
            purgedProjects++;
          }
        } catch {}
        continue;
      }

      let meta = null;
      try { meta = load(id); } catch { continue; }
      const lastTouch = Math.max(meta.exportedAt || 0, meta.createdAt || 0, fs.statSync(pFile).mtimeMs);
      const age = now - lastTouch;
      const isAbandoned = meta.status === "uploaded" || meta.status === "error";

      if ((isAbandoned && age > ABANDONED_TTL_MS) || age > PROJECT_TTL_MS) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
        if (r2Configured) {
          await Promise.allSettled([
            deleteProjectFromR2(id),
            meta.videoR2Key ? deleteFromR2(meta.videoR2Key) : Promise.resolve(),
            meta.exportR2Key ? deleteFromR2(meta.exportR2Key) : Promise.resolve(),
          ]);
        }
        purgedProjects++;
        continue;
      }

      // Trim heavy cached local media & temp files after LOCAL_CACHE_MS if backed by R2
      for (const fname of fs.readdirSync(dir)) {
        const fpath = path.join(dir, fname);
        if (fname === "audio.mp3" || fname === "captions.ass" || fname === "stt") {
          if (!["extracting", "transcribing", "exporting"].includes(meta.status)) {
            try { fs.rmSync(fpath, { recursive: true, force: true }); prunedLocalFiles++; } catch {}
          }
        } else if (r2Configured && meta.videoR2Key && /\.(mp4|mov|webm|mkv|avi)$/i.test(fname)) {
          try {
            if (now - fs.statSync(fpath).mtimeMs > LOCAL_CACHE_MS) {
              fs.rmSync(fpath, { force: true });
              prunedLocalFiles++;
            }
          } catch {}
        }
      }
    }

    if (purgedProjects > 0 || prunedLocalFiles > 0) {
      console.log(`[Storage Cleanup] Purged ${purgedProjects} expired project(s), pruned ${prunedLocalFiles} cached/temp file(s).`);
    }
  } catch (err) {
    console.warn("[Storage Cleanup] Error:", err.message);
  }
}

setTimeout(() => cleanupOldStorage(), 15_000).unref();
setInterval(() => cleanupOldStorage(), 6 * 3600 * 1000).unref();

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Caption Studio running at http://localhost:${PORT}`));
