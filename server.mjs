import Groq from "groq-sdk";
import TelegramBot from "node-telegram-bot-api";
import express from "express";
import multer from "multer";
import fs from "fs";
import https from "https";
import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GROQ_API_KEY     = process.env.GROQ_API_KEY;
const TELEGRAM_TOKEN   = process.env.TELEGRAM_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const API_SECRET       = process.env.API_SECRET || "voicebot123";
const PORT             = process.env.PORT || 3000;

const groq = new Groq({ apiKey: GROQ_API_KEY });
const bot  = new TelegramBot(TELEGRAM_TOKEN, { polling: true });
const app  = express();
const upload = multer({ dest: "/tmp/uploads/" });

app.use(express.json());
let pendingMemos = {};

// ===== 확장자 → MIME 타입 =====
const MIME_MAP = {
  ".mp3":  "audio/mpeg",
  ".mp4":  "audio/mp4",
  ".m4a":  "audio/mp4",
  ".ogg":  "audio/ogg",
  ".oga":  "audio/ogg",
  ".wav":  "audio/wav",
  ".webm": "audio/webm",
  ".flac": "audio/flac",
};

function getMimeType(filename) {
  const ext = path.extname(filename).toLowerCase();
  return MIME_MAP[ext] || "audio/mpeg";
}

// ===== 오디오 처리 =====
async function processAudio(filePath, filename) {
  const mimeType = getMimeType(filename);
  const buffer = fs.readFileSync(filePath);
  const blob = new Blob([buffer], { type: mimeType });
  const file = new File([blob], filename, { type: mimeType });
  const transcription = await groq.audio.transcriptions.create({
    file,
    model: "whisper-large-v3",
    language: "ko",
    response_format: "text",
  });

  const chat = await groq.chat.completions.create({
    model: "llama-3.3-70b-versatile",
    messages: [
      {
        role: "user",
        content: `다음 텍스트를 분석해서 아래 형식으로 응답해주세요:\n\n[요약]\n(핵심 내용 2~3줄)\n\n[주제어]\n(핵심 키워드 3개, 쉼표로 구분)\n\n텍스트: ${transcription}`,
      },
    ],
  });

  return { transcription, analysis: chat.choices[0].message.content };
}

function parseAnalysis(text) {
  const lines = text.split("\n");
  let section = "";
  let summary = [], keywords = [];
  for (const line of lines) {
    if (line.startsWith("[요약]"))   { section = "s"; continue; }
    if (line.startsWith("[주제어]")) { section = "k"; continue; }
    if (section === "s" && line.trim()) summary.push(line);
    if (section === "k" && line.trim()) keywords.push(line);
  }
  return { summary: summary.join("\n"), keywords: keywords.join(", ") };
}

async function sendToTelegram(transcription, parsed, filename) {
  const message =
    `🎙️ *새 보이스메모*\n📁 \`${filename}\`\n\n` +
    `📝 *받아쓰기*\n${transcription || "(내용 없음)"}\n\n` +
    `💡 *요약*\n${parsed.summary || "(요약 없음)"}\n\n` +
    `🏷️ *주제어*: ${parsed.keywords || "-"}\n\n` +
    `─────────────────\n어떤 메모장에 저장할까요?\n이 메시지에 *답장*으로 메모장 제목을 보내주세요 ✏️`;
  const sent = await bot.sendMessage(TELEGRAM_CHAT_ID, message, { parse_mode: "Markdown" });
  pendingMemos[sent.message_id] = {
    transcription, ...parsed, filename,
    timestamp: new Date().toISOString(),
  };
  return sent.message_id;
}

// ===== 텔레그램 파일 다운로드 =====
function downloadFile(url, destPath) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(destPath);
    https.get(url, (res) => {
      res.pipe(file);
      file.on("finish", () => file.close(resolve));
    }).on("error", (err) => {
      fs.unlink(destPath, () => {});
      reject(err);
    });
  });
}

async function handleTelegramAudio(msg, fileId, filename) {
  const chatId = msg.chat.id.toString();
  const ext = path.extname(filename) || ".ogg";
  const tmpPath = `/tmp/uploads/tg_${fileId}${ext}`;
  try {
    await bot.sendMessage(chatId, `🎙️ 보이스메모 처리 중...\n📁 \`${filename}\``, { parse_mode: "Markdown" });
    const fileLink = await bot.getFileLink(fileId);
    await downloadFile(fileLink, tmpPath);
    const { transcription, analysis } = await processAudio(tmpPath, filename);
    const parsed = parseAnalysis(analysis);
    await sendToTelegram(transcription, parsed, filename);
  } catch (err) {
    console.error("[Bot] Audio error:", err);
    await bot.sendMessage(chatId, `❌ 처리 실패: ${err.message}`).catch(() => {});
  } finally {
    try { fs.unlinkSync(tmpPath); } catch {}
  }
}

// ===== HTTP 업로드 엔드포인트 (외부 업로드용) =====
app.post("/upload", upload.any(), async (req, res) => {
  const secret = req.headers["x-api-secret"] || req.body?.secret;
  if (secret !== API_SECRET) return res.status(401).json({ error: "Unauthorized" });
  const file = req.files?.[0] || req.file;
  if (!file) return res.status(400).json({ error: "No audio file" });
  const filePath = file.path;
  const filename = file.originalname || file.filename || "recording.m4a";
  console.log(`[Server] 파일 수신: ${filename}`);
  try {
    await bot.sendMessage(TELEGRAM_CHAT_ID, `🎙️ 보이스메모 처리 중...\n📁 \`${filename}\``, { parse_mode: "Markdown" });
    const { transcription, analysis } = await processAudio(filePath, filename);
    const parsed = parseAnalysis(analysis);
    await sendToTelegram(transcription, parsed, filename);
    fs.unlinkSync(filePath);
    res.json({ success: true });
  } catch (err) {
    console.error("[Server] Error:", err);
    await bot.sendMessage(TELEGRAM_CHAT_ID, `❌ 처리 실패: ${err.message}`).catch(() => {});
    res.status(500).json({ error: err.message });
    try { fs.unlinkSync(filePath); } catch {}
  }
});

app.get("/", (req, res) => res.json({ status: "ok", pending: Object.keys(pendingMemos).length }));

// ===== 텔레그램 메시지 핸들러 =====
bot.on("message", async (msg) => {
  if (msg.chat.id.toString() !== TELEGRAM_CHAT_ID) return;

  // 음성/오디오/문서 파일 수신
  if (msg.voice) {
    const ext = msg.voice.mime_type?.split("/")[1] || "ogg";
    await handleTelegramAudio(msg, msg.voice.file_id, `voice_${msg.message_id}.${ext}`);
    return;
  }
  if (msg.audio) {
    const filename = msg.audio.file_name || `audio_${msg.message_id}.mp3`;
    await handleTelegramAudio(msg, msg.audio.file_id, filename);
    return;
  }
  if (msg.document) {
    const mime = msg.document.mime_type || "";
    if (!mime.startsWith("audio/")) return; // 오디오 파일만 처리
    const filename = msg.document.file_name || `doc_${msg.message_id}`;
    await handleTelegramAudio(msg, msg.document.file_id, filename);
    return;
  }

  // 답장으로 메모장 제목 수신
  const replyToId = msg.reply_to_message?.message_id;
  if (replyToId && pendingMemos[replyToId] && msg.text) {
    const pending   = pendingMemos[replyToId];
    const noteTitle = msg.text.trim();
    const timestamp = new Date().toLocaleString("ko-KR", { timeZone: "Asia/Seoul" });
    const content =
      `📓 *${noteTitle}* 에 추가할 내용:\n\n---\n` +
      `🎙️ ${timestamp}\n\n${pending.transcription}\n\n` +
      `📌 요약: ${pending.summary}\n🏷️ 키워드: ${pending.keywords}\n---`;
    await bot.sendMessage(TELEGRAM_CHAT_ID, content, { parse_mode: "Markdown" });
    delete pendingMemos[replyToId];
    return;
  }

  // 상태 확인
  if (msg.text === "/status") {
    await bot.sendMessage(TELEGRAM_CHAT_ID, `🤖 VoiceMemoBot 실행 중\n⏳ 대기: ${Object.keys(pendingMemos).length}개`);
  }
});

app.listen(PORT, () => {
  console.log(`[Server] 포트 ${PORT}에서 실행 중`);
  bot.sendMessage(TELEGRAM_CHAT_ID, "🟢 VoiceMemoBot (Groq) 시작됨!").catch(() => {});
});
