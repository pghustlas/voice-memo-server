import Groq from "groq-sdk";
import TelegramBot from "node-telegram-bot-api";
import express from "express";
import multer from "multer";
import fs from "fs";
import path from "path";
import os from "os";
import { fileURLToPath } from "url";
import dotenv from "dotenv";
import ffmpeg from "fluent-ffmpeg";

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
const MAX_DIRECT_BYTES = 24 * 1024 * 1024; // 24MB 이하면 분할 없이 직접 전송
const CHUNK_SECONDS = 300; // 5분 단위 분할

// ffmpeg로 시간 기준 청크 파일 생성, 경로 배열 반환
function splitAudioByTime(inputPath, outDir) {
  return new Promise((resolve, reject) => {
    const pattern = path.join(outDir, "chunk_%03d.m4a");
    ffmpeg(inputPath)
      .outputOptions([
        `-f segment`,
        `-segment_time ${CHUNK_SECONDS}`,
        `-reset_timestamps 1`,
        `-c copy`,
      ])
      .output(pattern)
      .on("end", () => {
        const files = fs.readdirSync(outDir)
          .filter((f) => f.startsWith("chunk_") && f.endsWith(".m4a"))
          .sort()
          .map((f) => path.join(outDir, f));
        resolve(files);
      })
      .on("error", reject)
      .run();
  });
}

async function transcribeFile(filePath, index = 0) {
  const buffer = fs.readFileSync(filePath);
  console.log(`[Whisper] 청크 ${index} — API 호출 직전 (${buffer.length} bytes)`);
  let result;
  try {
    const blob = new Blob([buffer], { type: "audio/mp4" });
    const file = new File([blob], "audio.m4a", { type: "audio/mp4" });
    result = await groq.audio.transcriptions.create({
      file,
      model: "whisper-large-v3",
      language: "ko",
      response_format: "text",
      prompt: WHISPER_PROMPT,
    });
  } catch (err) {
    console.error(`[Whisper] 청크 ${index} — API 에러:`, err);
    throw err;
  }
  console.log(`[Whisper] 청크 ${index} — 응답 원문:`, result);
  return result;
}

async function transcribeBuffer(buffer, mimeType, index = 0) {
  console.log(`[Whisper] 청크 ${index} — API 호출 직전 (${buffer.length} bytes, ${mimeType})`);
  let result;
  try {
    const blob = new Blob([buffer], { type: mimeType });
    const file = new File([blob], "audio.m4a", { type: mimeType });
    result = await groq.audio.transcriptions.create({
      file,
      model: "whisper-large-v3",
      language: "ko",
      response_format: "text",
      prompt: WHISPER_PROMPT,
    });
  } catch (err) {
    console.error(`[Whisper] 청크 ${index} — API 에러:`, err);
    throw err;
  }
  console.log(`[Whisper] 청크 ${index} — 응답 원문:`, result);
  return result;
}

// ===== 오디오 처리 =====
async function processAudio(filePath, filename) {
  console.log(`[processAudio] 시작 — 파일: ${filename}, 경로: ${filePath}`);

  let fileBuffer;
  try {
    fileBuffer = fs.readFileSync(filePath);
    console.log(`[processAudio] 파일 읽기 완료 — ${fileBuffer.length} bytes`);
  } catch (err) {
    console.error("[processAudio] 파일 읽기 에러:", err);
    throw err;
  }

  const mimeType = getMimeType(filename);
  console.log(`[processAudio] MIME 타입: ${mimeType}`);

  let transcription;
  try {
    if (fileBuffer.length > MAX_DIRECT_BYTES) {
      console.log(`[processAudio] 파일 크기 ${fileBuffer.length} bytes — ffmpeg 시간 기준 분할 처리`);
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "whisper-"));
      let chunkPaths;
      try {
        chunkPaths = await splitAudioByTime(filePath, tmpDir);
        console.log(`[processAudio] 총 ${chunkPaths.length}개 청크`);
        const parts = [];
        for (let i = 0; i < chunkPaths.length; i++) {
          parts.push(await transcribeFile(chunkPaths[i], i));
        }
        transcription = parts.join(" ");
      } finally {
        try { fs.rmSync(tmpDir, { recursive: true }); } catch {}
      }
    } else {
      transcription = await transcribeBuffer(fileBuffer, mimeType, 0);
    }
    console.log("[processAudio] 최종 transcription:", transcription);
  } catch (err) {
    console.error("[processAudio] Whisper 단계 에러:", err);
    throw err;
  }

  let analysis;
  try {
    console.log("[processAudio] LLaMA 분석 호출 직전");
    const chat = await groq.chat.completions.create({
      model: "llama-3.3-70b-versatile",
      messages: [
        {
          role: "user",
          content: `다음 텍스트를 분석해서 아래 형식으로 응답해주세요:\n\n[요약]\n(핵심 내용 2~3줄)\n\n[주제어]\n(핵심 키워드 3개, 쉼표로 구분)\n\n텍스트: ${transcription}`,
        },
      ],
    });
    analysis = chat.choices[0].message.content;
    console.log("[processAudio] LLaMA 응답:", analysis);
  } catch (err) {
    console.error("[processAudio] LLaMA 단계 에러:", err);
    throw err;
  }

  return { transcription, analysis };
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
