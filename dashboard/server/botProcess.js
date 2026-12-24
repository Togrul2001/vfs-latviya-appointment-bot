import { exec, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { readApplicants } from "./applicants.js";
import { getVisaCategory } from "./botSettings.js";
import { getAccountPassword } from "./excel.js";
import { sendTelegramMessage } from "./telegram.js";

const MAX_LOG_LINES = 300;
const SLOT_FOUND_PATTERN = /YER TAPDI/;
// bot6.py-in update_applicant_status() funksiyasının çap etdiyi sətir: yalnız həqiqi
// uğur ("Yer götürüldü") tuturuq, "Görüşü var" (əvvəldən görüşü olan) bura düşmür.
const SEAT_SECURED_PATTERN = /\[QRUP (.+?) - Pasport (.+?)\] Excel statusu 'Yer götürüldü' oldu!/;
// "🎉 🔥 [email] MÜVƏFFƏQİYYƏT!" sətri hər qrupun "Yer götürüldü" sətirlərindən HƏMİŞƏ
// əvvəl çap olunur (bot6.py:743) — hansı hesabla girildiyini buradan yadda saxlayırıq.
const SUCCESS_ACCOUNT_PATTERN = /\[(.+?)\] MÜVƏFFƏQİYYƏT!/;

let currentBaseDir = null;
let lastSuccessEmail = null;
// Windows-da adətən "python", Linux/Ubuntu-da isə yalnız "python3" PATH-də olur.
// PYTHON_BIN env dəyişəni ilə də override edilə bilər (bot6.py-a toxunmadan).
const PYTHON_BIN = process.env.PYTHON_BIN || (process.platform === "win32" ? "python" : "python3");

let child = null;
let startedAt = null;
let logBuffer = [];
let subscribers = new Set();

// Server hansı ölkədə/timezone-da deploy olunursa olunsun (VPS xarici server olacaq),
// vaxtlar həmişə Bakı (Asia/Baku) saatı ilə göstərilir — server-in öz lokal saatına etibar edilmir.
function formatBakuTime(date) {
  return new Intl.DateTimeFormat("az-AZ", {
    timeZone: "Asia/Baku",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(date);
}

function formatDuration(ms) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  const s = totalSeconds % 60;
  const parts = [];
  if (h) parts.push(`${h} saat`);
  if (h || m) parts.push(`${m} dəq`);
  parts.push(`${s} san`);
  return parts.join(" ");
}

function safeBroadcast(line) {
  // Bir subscriber-in (WebSocket) xətası nə bota, nə də digər subscriber-lərə təsir etməməlidir
  for (const send of subscribers) {
    try {
      send(line);
    } catch (err) {
      console.error("⚠️ Log subscriber xətası (nəzərə alınmadı):", err.message);
    }
  }
}

function pushLog(line) {
  try {
    logBuffer.push(line);
    if (logBuffer.length > MAX_LOG_LINES) logBuffer.shift();
    safeBroadcast(line);
    if (SLOT_FOUND_PATTERN.test(line)) {
      sendTelegramMessage(`🟢 Yer tapıldı!\n\n${line}`);
    }
    const successMatch = line.match(SUCCESS_ACCOUNT_PATTERN);
    if (successMatch) {
      lastSuccessEmail = successMatch[1].trim();
    }
    // "Yer götürüldü" Telegram bildirişi bot6.py-ın özündən gedir — dashboard-dan
    // təkrar göndərilməsin deyə buradakı notifySeatSecured çağırışı söndürüldü.
  } catch (err) {
    console.error("⚠️ Log emalında xəta (nəzərə alınmadı):", err.message);
  }
}

async function notifySeatSecured(qrupId, passportNo) {
  try {
    if (!currentBaseDir) return;
    const { applicants } = await readApplicants(currentBaseDir);
    const applicant = applicants.find(
      (a) => a.pasportNomresi.toUpperCase() === passportNo.toUpperCase()
    );
    const name = applicant ? `${applicant.ad} ${applicant.soyad}`.trim() : "";

    const lines = ["🎉 Yer götürüldü!", ""];
    if (lastSuccessEmail) {
      const password = await getAccountPassword(currentBaseDir, lastSuccessEmail);
      lines.push(`Email: ${lastSuccessEmail}`, `Şifrə: ${password || "—"}`, "");
    }
    lines.push(`Qrup: ${qrupId}`);
    if (name) lines.push(name);
    lines.push(`Pasport: ${passportNo}`);

    await sendTelegramMessage(lines.join("\n"));
  } catch (err) {
    console.error("⚠️ Yer götürüldü bildirişi göndərilə bilmədi (nəzərə alınmadı):", err.message);
  }
}

function attachOutput(stream) {
  let leftover = "";
  stream.on("data", (chunk) => {
    lastOutputAt = Date.now();
    try {
      leftover += chunk.toString("utf8");
      const parts = leftover.split(/\r?\n/);
      leftover = parts.pop();
      for (const line of parts) {
        if (line.trim()) pushLog(line);
      }
    } catch (err) {
      console.error("⚠️ Stdout emalında xəta (nəzərə alınmadı):", err.message);
    }
  });
  stream.on("error", (err) => {
    console.error("⚠️ Stream xətası (nəzərə alınmadı):", err.message);
  });
}

// ---------------------------------------------------------------- NƏZARƏTÇİ
// Bot özü çöksə, donsa və ya dashboard/server yenidən başlasa — avtomatik yenidən başladılır.
// Yalnız istifadəçi "Dayandır" basanda və ya bot işini normal bitirəndə (kod 0) dayanmış qalır.
const STATE_FILENAME = "bot_run_state.json"; // { running, pid } — dashboard yenidən başlayanda oxunur
const CRASH_LOG_FILENAME = "bot_crash.log"; // hər dayanmanın səbəbi + son log sətirləri
const CRASH_LOG_MAX_BYTES = 1024 * 1024;
const RESTART_BASE_MS = Number(process.env.BOT_RESTART_BASE_MS) || 15_000;
const RESTART_MAX_MS = 15 * 60_000;
const STABLE_RUN_MS = 10 * 60_000; // bu qədər işləyibsə, ardıcıl çökmə sayğacı sıfırlanır
// Bot bu müddətdə heç bir log yazmasa donmuş sayılır (botların ən uzun normal fasiləsi 10 dəqiqədir).
const SILENCE_MS = (Number(process.env.BOT_SILENCE_MINUTES) || 30) * 60_000;
const NOTIFY_INTERVAL_MS = 60 * 60_000; // çökmə bildirişi saatda ən çox 1 dəfə

let restartTimer = null;
let crashCount = 0;
let lastOutputAt = 0;
let lastNotifyAt = 0;
let hungPid = null;
let shuttingDown = false;

function writeState(state) {
  try {
    if (currentBaseDir) fs.writeFileSync(path.join(currentBaseDir, STATE_FILENAME), JSON.stringify(state));
  } catch (err) {
    console.error("⚠️ Bot vəziyyəti yazıla bilmədi:", err.message);
  }
}

function writeCrashLog(reason) {
  try {
    const file = path.join(currentBaseDir, CRASH_LOG_FILENAME);
    if (fs.existsSync(file) && fs.statSync(file).size > CRASH_LOG_MAX_BYTES) fs.renameSync(file, `${file}.old`);
    const tail = logBuffer.slice(-60).join("\n");
    fs.appendFileSync(file, `\n===== ${formatBakuTime(new Date())} | ${reason} =====\n${tail}\n`);
  } catch (err) {
    console.error("⚠️ Çökmə logu yazıla bilmədi:", err.message);
  }
}

// Botu açdığı bütün Chrome-larla birlikdə (proses qrupu) dayandırır.
function killTree(pid, signal) {
  if (process.platform === "win32") {
    exec(`taskkill /PID ${pid} /T /F`);
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // qrup artıq yoxdur
  }
}

function scheduleRestart(reason) {
  crashCount += 1;
  const delay = Math.min(RESTART_BASE_MS * 2 ** (crashCount - 1), RESTART_MAX_MS);
  const seconds = Math.round(delay / 1000);
  pushLog(`♻️ ${reason}. ${seconds} saniyə sonra avtomatik yenidən başladılır (ardıcıl cəhd ${crashCount})...`);
  if (Date.now() - lastNotifyAt > NOTIFY_INTERVAL_MS) {
    lastNotifyAt = Date.now();
    sendTelegramMessage(`♻️ ${reason}. Bot avtomatik yenidən başladılır.`);
  }
  restartTimer = setTimeout(() => {
    restartTimer = null;
    launch();
  }, delay);
}

// Donma yoxlaması: proses açıqdır, amma uzun müddət heç nə yazmır.
setInterval(() => {
  if (!child || hungPid === child.pid || Date.now() - lastOutputAt < SILENCE_MS) return;
  hungPid = child.pid;
  const pid = child.pid;
  pushLog("🧊 Bot uzun müddət cavab vermir (donub), məcburi bağlanır...");
  killTree(pid, "SIGTERM");
  setTimeout(() => {
    if (child?.pid === pid) killTree(pid, "SIGKILL");
  }, 10_000).unref();
}, Math.min(60_000, SILENCE_MS / 2)).unref();

// Dashboard qəfil ölübsə, köhnə bot arxada qala bilər — ikinci bot açılmasın deyə bağlanır.
// PID başqa proqrama keçmiş ola bilər, ona görə həqiqətən bu qovluğun bot6.py-ı olduğu yoxlanır.
function killOrphan(baseDir, pid) {
  if (!Number.isInteger(pid) || pid < 2) return;
  try {
    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
    if (cmd.includes("bot6.py") && fs.readlinkSync(`/proc/${pid}/cwd`) === fs.realpathSync(baseDir)) {
      killTree(pid, "SIGKILL");
    }
  } catch {
    // proses yoxdur
  }
}

// Dashboard başlayanda çağırılır: bot əvvəl işləyirdisə, davam etdirir.
// Yalnız serverdə (Linux) — lokal kompüterdə dashboard açanda bot özü başlamasın.
export function resumeBot(baseDir) {
  if (process.platform !== "linux") return;
  let state;
  try {
    state = JSON.parse(fs.readFileSync(path.join(baseDir, STATE_FILENAME), "utf8"));
  } catch {
    return;
  }
  if (!state?.running || child || restartTimer) return;
  currentBaseDir = baseDir;
  killOrphan(baseDir, state.pid);
  pushLog("♻️ Dashboard yenidən başladı — bot avtomatik davam etdirilir...");
  restartTimer = setTimeout(() => {
    restartTimer = null;
    launch();
  }, 3000);
}

// pm2 restart / deploy: bot yarımçıq arxada qalmasın, vəziyyət "running" qalır ki, resumeBot davam etdirsin.
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearTimeout(restartTimer);
    const pid = child?.pid;
    if (!pid) process.exit(0);
    killTree(pid, "SIGTERM");
    setTimeout(() => {
      killTree(pid, "SIGKILL");
      process.exit(0);
    }, 1000);
  });
}

export function getStatus() {
  return {
    // Yenidən başlama gözlənilirsə də "işləyir" sayılır ki, "Dayandır" düyməsi görünsün
    running: child !== null || restartTimer !== null,
    restarting: restartTimer !== null,
    pid: child?.pid ?? null,
    startedAt,
  };
}

export function getLogHistory() {
  return logBuffer;
}

export function subscribeLogs(callback) {
  subscribers.add(callback);
  return () => subscribers.delete(callback);
}

export function startBot(baseDir) {
  if (child || restartTimer) throw new Error("Bot artıq işləyir");
  currentBaseDir = baseDir;
  crashCount = 0;
  logBuffer = [];
  launch();
  return getStatus();
}

function launch() {
  const baseDir = currentBaseDir;
  lastSuccessEmail = null;

  // PYTHONIOENCODING: stdout piped olanda Python Azərbaycan/emoji simvollarını yazarkən
  // encoding xətası ilə çökməsin deyə. PYTHONUNBUFFERED: stdout pipe-a bağlananda Python
  // çıxışı partiya-partiya buferləməsin, hər print() dərhal göndərilsin (bot6.py-a toxunmadan).
  // detached: Linux-da öz proses qrupunun lideri olsun ki, Stop-da bütün alt-proseslər
  // (Playwright-in açdığı Chromium) də öldürülə bilsin; həm də bot dashboard-dan asılı
  // olmadan yaşasın (dashboard çöksə/yenidən başlasa belə bot dayanmır).
  const proc = spawn(PYTHON_BIN, ["bot6.py"], {
    cwd: baseDir,
    stdio: ["ignore", "pipe", "pipe"],
    // DISPLAY: bu serverdə İtaliya botu :99-u istifadə etdiyi üçün Chrome pəncərələri
    // qarışmasın deyə Çexiya botu ayrıca :102 virtual ekranında açılır (windowSwitcher.js
    // ilə uyğun) — burada sərt yazılıb ki, prosesi hansı mühitdən başlatsan da doğru olsun.
    env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUNBUFFERED: "1", DISPLAY: ":102" },
    detached: process.platform !== "win32",
  });
  const startDate = new Date();
  child = proc;
  startedAt = startDate.toISOString();
  lastOutputAt = Date.now();
  writeState({ running: true, pid: proc.pid });

  attachOutput(proc.stdout);
  attachOutput(proc.stderr);
  pushLog(`🚀 Bot başladıldı: ${formatBakuTime(startDate)}`);
  getVisaCategory(baseDir)
    .then((category) => pushLog(`🎯 Viza Kateqoriyası: ${category}`))
    .catch((err) => console.error("⚠️ Viza kateqoriyası oxuna bilmədi (nəzərə alınmadı):", err.message));

  // "close" — "exit"-dən fərqli olaraq son log sətirləri də oxunandan sonra gəlir. Amma arxada qalan
  // Chrome çıxışı açıq saxlaya bilər, ona görə "exit"-də qrup bağlanır, sonra "close" gözlənilir.
  proc.on("exit", () => {
    if (process.platform !== "win32") killTree(proc.pid, "SIGKILL");
  });
  let ended = false;
  const onEnd = (code, signal, spawnError) => {
    // Köhnə prosesin gecikmiş hadisəsi yeni başladılmış bota təsir etməsin
    if (ended || child !== proc) return;
    ended = true;
    const duration = Date.now() - startDate.getTime();
    child = null;
    startedAt = null;
    if (shuttingDown) return;

    pushLog(`🏁 Bot prosesi bitdi: ${formatBakuTime(new Date())} | Müddət: ${formatDuration(duration)}`);
    if (code === 0 && hungPid !== proc.pid) {
      writeState({ running: false }); // iş normal bitdi — yenidən başlatmağa ehtiyac yoxdur
      return;
    }
    const detail = spawnError ? spawnError.message : signal ? `siqnal ${signal}` : `kod ${code}`;
    const reason = hungPid === proc.pid ? "Bot donmuşdu" : `Bot gözlənilmədən dayandı (${detail})`;
    writeCrashLog(reason);
    if (duration >= STABLE_RUN_MS) crashCount = 0;
    scheduleRestart(reason);
  };
  proc.on("close", (code, signal) => onEnd(code, signal));
  proc.on("error", (err) => {
    console.error("❌ Bot prosesi xətası:", err.message);
    if (proc.pid === undefined) onEnd(null, null, err);
  });
}

export function stopBot() {
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
    writeState({ running: false });
    pushLog(`🛑 Avtomatik yenidən başlatma ləğv edildi: ${formatBakuTime(new Date())}`);
    return getStatus();
  }
  if (!child) throw new Error("Bot işləmir");
  const pid = child.pid;
  const duration = startedAt ? Date.now() - new Date(startedAt).getTime() : 0;

  killTree(pid, "SIGTERM");
  setTimeout(() => {
    if (process.platform !== "win32") killTree(pid, "SIGKILL"); // SIGTERM-ə məhəl qoymayan Chrome qalmasın
  }, 5000).unref();
  writeState({ running: false });

  child = null;
  startedAt = null;
  pushLog(`🛑 Bot dayandırıldı: ${formatBakuTime(new Date())} | Müddət: ${formatDuration(duration)}`);
  return getStatus();
}
