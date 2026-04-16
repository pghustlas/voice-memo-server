import express from 'express';
import cors from 'cors';
import multer from 'multer';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import fs from 'fs/promises';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(express.json());

// Upload 디렉토리 설정
const uploadDir = join(__dirname, 'uploads');
await fs.mkdir(uploadDir, { recursive: true });

// Multer 설정 (메모리 저장)
const storage = multer.memoryStorage();
const upload = multer({ 
  storage,
  limits: { fileSize: 50 * 1024 * 1024 } // 50MB 제한
});

// Health check
app.get('/', (req, res) => {
  res.json({ 
    status: 'ok', 
    service: 'voice-memo-server',
    timestamp: new Date().toISOString()
  });
});

// 음성 메모 업로드
app.post('/upload', upload.single('audio'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    const filename = `memo_${Date.now()}_${req.file.originalname}`;
    const filepath = join(uploadDir, filename);
    
    await fs.writeFile(filepath, req.file.buffer);

    res.json({
      success: true,
      filename,
      size: req.file.size,
      mimetype: req.file.mimetype
    });
  } catch (error) {
    console.error('Upload error:', error);
    res.status(500).json({ error: 'Upload failed' });
  }
});

// 메모 목록
app.get('/memos', async (req, res) => {
  try {
    const files = await fs.readdir(uploadDir);
    const memos = await Promise.all(
      files.map(async (file) => {
        const stats = await fs.stat(join(uploadDir, file));
        return {
          filename: file,
          size: stats.size,
          created: stats.birthtime
        };
      })
    );
    res.json({ memos });
  } catch (error) {
    console.error('List error:', error);
    res.status(500).json({ error: 'Failed to list memos' });
  }
});

app.listen(PORT, () => {
  console.log(`🎙️  Voice memo server running on port ${PORT}`);
});
