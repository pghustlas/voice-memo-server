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
const bot  = new TelegramBot(TELEGRAM_TOKEN, { polling: true });
const app  = express();
const upload = multer({ dest: "/tmp/uploads/" });

app.use(express.json());
let pendingMemos = {};

async function processAudio(filePath, filename) {
  const transcription = await groq.audio.transcriptions.create({
    file: fs.createReadStream(filePath),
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
  const message = `🎙️ *새 보이스메모*\n📁 \`${filename}\`\n\n📝 *받아쓰기*\n${transcription || "(내용 없음)"}\n\n💡 *요약*\n${parsed.summary || "(요약 없음)"}\n\n🏷️ *주제어*: ${parsed.keywords || "-"}\n\n─────────────────\n어떤 메모장에 저장할까요?\n이 메시지에 *답장*으로 메모장 제목을 보내주세요 ✏️`;
  const sent = await bot.sendMessage(TELEGRAM_CHAT_ID, message, { parse_mode: "Markdown" });
  pendingMemos[sent.message_id] = { transcription, ...parsed, filename, timestamp: new Date().toISOString() };
  return sent.message_id;
}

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

bot.on("message", async (msg) => {
  if (msg.chat.id.toString() !== TELEGRAM_CHAT_ID) return;
  const replyToId = msg.reply_to_message?.message_id;
  if (replyToId && pendingMemos[replyToId]) {
    const pending   = pendingMemos[replyToId];
    const noteTitle = msg.text.trim();
    const timestamp = new Date().toLocaleString("ko-KR", { timeZone: "Asia/Seoul" });
    const content = `📓 *${noteTitle}* 에 추가할 내용:\n\n---\n🎙️ ${timestamp}\n\n${pending.transcription}\n\n📌 요약: ${pending.summary}\n🏷️ 키워드: ${pending.keywords}\n---`;
    await bot.sendMessage(TELEGRAM_CHAT_ID, content, { parse_mode: "Markdown" });
    delete pendingMemos[replyToId];
  } else if (msg.text === "/status") {
    await bot.sendMessage(TELEGRAM_CHAT_ID, `🤖 VoiceMemoBot 실행 중\n⏳ 대기: ${Object.keys(pendingMemos).length}개`);
  }
});

app.listen(PORT, () => {
  console.log(`[Server] 포트 ${PORT}에서 실행 중`);
  bot.sendMessage(TELEGRAM_CHAT_ID, "🟢 VoiceMemoBot (Groq) 시작됨!").catch(() => {});
});
