import { GoogleGenerativeAI } from "@google/generative-ai";
import TelegramBot from "node-telegram-bot-api";
import express from "express";
import multer from "multer";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import dotenv from "dotenv";

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GEMINI_API_KEY   = process.env.GEMINI_API_KEY;
const TELEGRAM_TOKEN   = process.env.TELEGRAM_TOKEN;
const TELEGRAM_CHAT_ID = process.env.TELEGRAM_CHAT_ID;
const API_SECRET       = process.env.API_SECRET || "voicebot123";
const PORT             = process.env.PORT || 3000;

const genAI = new GoogleGenerativeAI(GEMINI_API_KEY);
const bot   = new TelegramBot(TELEGRAM_TOKEN, { polling: true });
const app   = express();
const upload = multer({ dest: "/tmp/uploads/" });

app.use(express.json());
let pendingMemos = {};

async function processAudio(filePath, mimeType) {
  const audioData   = fs.readFileSync(filePath);
  const base64Audio = audioData.toString("base64");
  const model  = genAI.getGenerativeModel({ model: "gemini-2.0-flash" });
  const result = await model.generateContent([
    { inlineData: { mimeType, data: base64Audio } },
    `다음 오디오를 한국어로 받아 적어주세요. 그런 다음 아래 형식으로 응답해주세요:\n\n[받아쓰기]\n(전체 내용을 그대로 받아쓰기)\n\n[요약]\n(핵심 내용 2~3줄로 요약)\n\n[주제어]\n(이 메모의 핵심 키워드 3개, 쉼표로 구분)`,
  ]);
  return result.response.text();
}

function parseGeminiResponse(text) {
  const lines = text.split("\n");
  let section = "";
  let transcription = [], summary = [], keywords = [];
  for (const line of lines) {
    if (line.startsWith("[받아쓰기]")) { section = "t"; continue; }
    if (line.startsWith("[요약]"))    { section = "s"; continue; }
    if (line.startsWith("[주제어]"))  { section = "k"; continue; }
    if (section === "t" && line.trim()) transcription.push(line);
    if (section === "s" && line.trim()) summary.push(line);
    if (section === "k" && line.trim()) keywords.push(line);
  }
  return { transcription: transcription.join("\n"), summary: summary.join("\n"), keywords: keywords.join(", ") };
}

async function sendToTelegram(parsed, filename) {
  const message = `🎙️ *새 보이스메모*\n📁 \`${filename}\`\n\n📝 *받아쓰기*\n${parsed.transcription || "(내용 없음)"}\n\n💡 *요약*\n${parsed.summary || "(요약 없음)"}\n\n🏷️ *주제어*: ${parsed.keywords || "-"}\n\n─────────────────\n어떤 메모장에 저장할까요?\n이 메시지에 *답장*으로 메모장 제목을 보내주세요 ✏️`;
  const sent = await bot.sendMessage(TELEGRAM_CHAT_ID, message, { parse_mode: "Markdown" });
  pendingMemos[sent.message_id] = { ...parsed, filename, timestamp: new Date().toISOString() };
  return sent.message_id;
}

app.post("/upload", upload.any(), async (req, res) => {
  const secret = req.headers["x-api-secret"] || req.body?.secret;
  if (secret !== API_SECRET) return res.status(401).json({ error: "Unauthorized" });
  
  const file = req.files?.[0] || req.file;
  if (!file) return res.status(400).json({ error: "No audio file", fields: req.body, files: req.files });
  
  const filePath = file.path;
  const filename = file.originalname || file.filename || "recording.m4a";
  const mimeType = file.mimetype || "audio/mp4";
  
  console.log(`[Server] 파일 수신: ${filename}, type: ${mimeType}`);
  
  try {
    await bot.sendMessage(TELEGRAM_CHAT_ID, `🎙️ 보이스메모 처리 중...\n📁 \`${filename}\``, { parse_mode: "Markdown" });
    const geminiText = await processAudio(filePath, mimeType);
    const parsed     = parseGeminiResponse(geminiText);
    const messageId  = await sendToTelegram(parsed, filename);
    fs.unlinkSync(filePath);
    res.json({ success: true, message_id: messageId });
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
  bot.sendMessage(TELEGRAM_CHAT_ID, "🟢 VoiceMemoBot 서버 재시작됨!").catch(() => {});
});
