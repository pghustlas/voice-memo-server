import Groq from "groq-sdk";
import TelegramBot from "node-telegram-bot-api";
import express from "express";
import multer from "multer";
import fs from "fs";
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
const bot  = new TelegramBot(TELEGRAM_TOKEN, { polling: false });
const app  = express();
const upload = multer({ dest: "/tmp/uploads/" });

app.use(express.json());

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

const WHISPER_PROMPT = "한국어 대화 전체를 빠짐없이 받아쓰기 해주세요.";
const MAX_CHUNK_BYTES = 24 * 1024 * 1024; // 24MB (Groq 25MB 제한 이하)

async function transcribeBuffer(buffer, mimeType) {
  const blob = new Blob([buffer], { type: mimeType });
  const file = new File([blob], "audio.m4a", { type: mimeType });
  const result = await groq.audio.transcriptions.create({
    file,
    model: "whisper-large-v3",
    language: "ko",
    response_format: "text",
    prompt: WHISPER_PROMPT,
  });
  return result;
}

// ===== 오디오 처리 =====
async function processAudio(filePath, filename) {
  const fileBuffer = fs.readFileSync(filePath);
  const mimeType = getMimeType(filename);

  let transcription;
  if (fileBuffer.length > MAX_CHUNK_BYTES) {
    console.log(`[Transcription] 파일 크기 ${fileBuffer.length} bytes — 청크 분할 처리`);
    const chunks = [];
    for (let offset = 0; offset < fileBuffer.length; offset += MAX_CHUNK_BYTES) {
      chunks.push(fileBuffer.slice(offset, offset + MAX_CHUNK_BYTES));
    }
    const parts = await Promise.all(chunks.map((chunk) => transcribeBuffer(chunk, mimeType)));
    transcription = parts.join(" ");
  } else {
    transcription = await transcribeBuffer(fileBuffer, mimeType);
  }

  const chat = await groq.chat.completions.create({
    model: "llama-3.3-70b-versatile",
    messages: [
      {
        role: "user",
        content: `다음 텍스트를 분석해서 아래 형식으로 응답해주세요:\n\n[요약]\n(핵심 내용 2~3줄)\n\n[주제어]\n(핵심 키워드 3개, 쉼표로 구분)\n\n텍스트: ${transcription}`,
      },
    ],
  });

  console.log("[Transcription]", transcription);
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
    `🏷️ *주제어*: ${parsed.keywords || "-"}`;
  await bot.sendMessage(TELEGRAM_CHAT_ID, message, { parse_mode: "Markdown" });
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

app.get("/", (req, res) => res.json({ status: "ok" }));

app.listen(PORT, () => {
  console.log(`[Server] 포트 ${PORT}에서 실행 중`);
  bot.sendMessage(TELEGRAM_CHAT_ID, "🟢 VoiceMemoBot (Groq) 시작됨!").catch(() => {});
});
