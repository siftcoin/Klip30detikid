const express = require('express');
const cors = require('cors');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const run = promisify(execFile);

const app = express();
app.use(cors());
app.use(express.json({ limit: '2mb' }));

const OR = 'https://openrouter.ai/api/v1';
const jobs = new Map();
const upload = multer({ dest: '/tmp/uploads', limits: { fileSize: 600 * 1024 * 1024 } });

app.get('/', (req, res) => res.json({ ok: true, app: 'Klip30Detik server' }));

function ff(args) { return run('ffmpeg', ['-y', ...args], { maxBuffer: 1024 * 1024 * 32 }); }

async function probe(file) {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries',
    'format=duration:stream=codec_type,width,height', '-of', 'json', file]);
  const d = JSON.parse(stdout);
  const v = (d.streams || []).find(s => s.codec_type === 'video') || {};
  const a = (d.streams || []).find(s => s.codec_type === 'audio');
  return { duration: parseFloat(d.format.duration || 0), width: v.width || 0, height: v.height || 0, hasAudio: !!a };
}

function koreksi(teks) {
  return teks
    .replace(/\b(mobi|mobie|moby|movee|mobe)\b/gi, 'Mobee')
    .replace(/\bngijil\b/gi, 'nyicil');
}

async function transcribeChunk(key, mp3Path) {
  const data = fs.readFileSync(mp3Path).toString('base64');
  const r = await fetch(OR + '/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'openai/whisper-1', input_audio: { data, format: 'mp3' }, language: 'id' })
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error?.message || 'Transkrip gagal');
  return koreksi((j.text || '').trim());
}

async function askAI(key, model, content) {
  const r = await fetch(OR + '/chat/completions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, temperature: 0.2, messages: [{ role: 'user', content }] })
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error?.message || 'AI gagal');
  return JSON.parse(j.choices[0].message.content.replace(/```json|```/g, '').trim());
}

function assTime(s) {
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), sec = (s % 60).toFixed(2).padStart(5, '0');
  return `${h}:${String(m).padStart(2, '0')}:${sec}`;
}

async function processJob(job, key, model, rules, brief) {
  const set = (status, progress) => { job.status = status; job.progress = progress; };
  try {
    const videos = job.files.filter(f => /\.(mp4|mov|mkv|webm|m4v)$/i.test(f.originalname) || (f.mimetype || '').startsWith('video/'));
    if (!videos.length) throw new Error('Tidak ada file video di materi');

    const chunks = [];
    for (let vi = 0; vi < videos.length; vi++) {
      const info = await probe(videos[vi].path);
      videos[vi].info = info;
      if (!info.hasAudio) continue;
      for (let t = 0; t < info.duration; t += 15) {
        set(`Transkrip video ${vi + 1}/${videos.length} di detik ${Math.round(t)}`, 10 + Math.round(35 * vi / videos.length));
        const mp3 = path.join(job.dir, `a_${vi}_${t}.mp3`);
        await ff(['-ss', String(t), '-t', '15', '-i', videos[vi].path, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '32k', mp3]);
        const text = await transcribeChunk(key, mp3);
        fs.unlinkSync(mp3);
        if (text) chunks.push({ file: vi, start: t, end: Math.min(t + 15, info.duration), text });
      }
    }
    if (!chunks.length) throw new Error('Tidak ada suara yang bisa ditranskrip dari materi');

    // Ambil gambar dari video biar AI bisa lihat, bukan cuma dengar
    set('Mengambil gambar dari video materi', 48);
    const totalDurasi = videos.reduce((a, v) => a + (v.info?.duration || 0), 0);
    const jeda = Math.max(15, Math.ceil(totalDurasi / 80 / 5) * 5);
    const frames = [];
    for (let vi = 0; vi < videos.length; vi++) {
      const dur = videos[vi].info?.duration || 0;
      for (let t = jeda / 2; t < dur; t += jeda) {
        const jpg = path.join(job.dir, `f_${vi}_${Math.round(t)}.jpg`);
        try {
          await ff(['-ss', String(t), '-i', videos[vi].path, '-frames:v', '1',
            '-vf', 'scale=320:-2', '-q:v', '6', jpg]);
          frames.push({ file: vi, time: Math.round(t),
            url: 'data:image/jpeg;base64,' + fs.readFileSync(jpg).toString('base64') });
          fs.unlinkSync(jpg);
        } catch (e) {}
      }
    }

    set('AI melihat video dan memilih potongan sesuai brief', 55);
    const minD = rules.minDuration || 15, maxD = rules.maxDuration || 120;
    const target = Math.max(minD, maxD - 5);
    const content = [{ type: 'text', text:
      `Kamu editor clipper video. Brief: ${brief}\nAturan: ${JSON.stringify(rules)}\n` +
      `Transkrip materi per potongan (file = nomor video, start/end = detik):\n` +
      chunks.map(c => `[file ${c.file} ${c.start}-${c.end}] ${c.text}`).join('\n') +
      `\nSetelah ini ada gambar-gambar dari video materinya, tiap gambar dilabeli nomor file dan detiknya. ` +
      `LIHAT gambarnya: wajah, ekspresi, logo, tulisan di layar, produk, adegan. ` +
      `Pilih potongan berdasarkan GAMBAR dan SUARA sekaligus. ` +
      `Kalau brief mewajibkan hal visual tertentu, cari di gambar dan masukkan detik itu. ` +
      `Kalau brief melarang hal visual tertentu, hindari detik yang gambarnya menunjukkan itu. ` +
      `Hindari potongan yang gambarnya buram, gelap, atau tidak ada subjek jelas. ` +
      `Pilih potongan berurutan yang membentuk satu klip utuh SEPANJANG MUNGKIN sesuai brief, ` +
      `target sekitar ${target} detik, wajib di antara ${minD}-${maxD} detik dan JANGAN melebihi ${maxD} detik. ` +
      `Jangan bikin klip pendek, manfaatkan durasi maksimal yang diizinkan brief, ` +
      `gabungkan beberapa potongan dari beberapa file kalau perlu supaya mencapai target. ` +
      `Hook kuat di awal, gambar pembuka harus menarik, sesuai semua aturan brief, hindari kata terlarang. ` +
      `WAJIB: potongan terakhir harus berakhir di akhir kalimat yang selesai, jangan menggantung di tengah kalimat. ` +
      `Nama aplikasi ditulis Mobee. ` +
      `Tentukan useSubtitle: true HANYA kalau brief secara eksplisit menyuruh ada subtitle, teks, tulisan, atau text overlay DI DALAM video. ` +
      `Caption untuk posting, hashtag, dan CTA di caption BUKAN perintah text di video, itu useSubtitle false. ` +
      `Kalau brief tidak menyebut text di video sama sekali, useSubtitle false. ` +
      `Balas HANYA JSON: {"segments":[{"file":0,"start":0,"end":60},{"file":1,"start":0,"end":55}],"useSubtitle":false,"visual":"jelaskan singkat apa yang terlihat di potongan pilihanmu dan kenapa sesuai brief","hook":"teks hook pendek","caption":"caption siap posting termasuk hashtag wajib"}` }];
    for (const f of frames) {
      content.push({ type: 'text', text: `Gambar file ${f.file} detik ${f.time}:` });
      content.push({ type: 'image_url', image_url: { url: f.url } });
    }
    const plan = await askAI(key, model, content);

    const segs = (plan.segments || []).filter(s => videos[s.file] && s.end > s.start);
    if (!segs.length) throw new Error('AI tidak menemukan potongan yang cocok');
    const total = segs.reduce((a, s) => a + (s.end - s.start), 0);
    if (total < minD || total > maxD) throw new Error(`Durasi pilihan AI ${Math.round(total)} detik, di luar aturan ${minD}-${maxD}`);

    const pakaiText = plan.useSubtitle === true;
    const lines = [];
    if (pakaiText) {
      let offset = 0;
      for (const s of segs) {
        for (const c of chunks.filter(c => c.file === s.file && c.end > s.start && c.start < s.end)) {
          const a = offset + Math.max(0, c.start - s.start);
          const b = offset + Math.min(s.end, c.end) - s.start;
          const kata = c.text.split(/\s+/).filter(Boolean);
          const grup = [];
          for (let i = 0; i < kata.length; i += 4) grup.push(kata.slice(i, i + 4).join(' '));
          grup.forEach((g, gi) => {
            const ga = a + (b - a) * gi / grup.length;
            const gb = a + (b - a) * (gi + 1) / grup.length;
            lines.push(`Dialogue: 0,${assTime(ga)},${assTime(gb)},Default,,0,0,0,,${g}`);
          });
        }
        offset += s.end - s.start;
      }
    }
    const ass = path.join(job.dir, 'sub.ass');
    if (pakaiText) {
      fs.writeFileSync(ass,
        `[Script Info]\nScriptType: v4.00+\nPlayResX: 720\nPlayResY: 1280\n\n` +
        `[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, Alignment, MarginV, Outline, Shadow\n` +
        `Style: Default,DejaVu Sans,30,&H00FFFFFF,&H00000000,&H64000000,-1,2,90,2,1\n\n` +
        `[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n` +
        lines.join('\n'));
    }

    set('Memotong dan merender video', 70);
    const inputs = [], filters = [];
    segs.forEach((s, i) => {
      inputs.push('-ss', String(s.start), '-to', String(s.end), '-i', videos[s.file].path);
      filters.push(`[${i}:v]scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,fps=30,setsar=1[v${i}]`);
      if (videos[s.file].info.hasAudio) filters.push(`[${i}:a]aresample=48000,pan=stereo|c0=c0|c1=c0[a${i}]`);
      else filters.push(`anullsrc=channel_layout=stereo:sample_rate=48000,atrim=0:${s.end - s.start}[a${i}]`);
    });
    filters.push(`${segs.map((_, i) => `[v${i}][a${i}]`).join('')}concat=n=${segs.length}:v=1:a=1[vout][aout]`);
    if (pakaiText && lines.length) filters.push(`[vout]ass=${ass}[vfinal]`);
    else filters.push(`[vout]null[vfinal]`);

    job.output = path.join(job.dir, 'hasil.mp4');
    await ff([...inputs, '-filter_complex', filters.join(';'),
      '-map', '[vfinal]', '-map', '[aout]',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
      '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', job.output]);

    job.caption = koreksi(plan.caption || '');
    job.hook = plan.hook || '';
    job.duration = Math.round(total);
    job.checks = [
      `Durasi ${job.duration} detik, aturan ${minD}-${maxD}: ${job.duration >= minD && job.duration <= maxD ? 'lolos' : 'gagal'}`,
      `Format 720x1280 (9:16): lolos`,
      pakaiText ? `Text di video: ada, sesuai perintah brief` : `Text di video: tidak ada, brief tidak menyuruh`,
      `AI melihat ${frames.length} gambar dari materi`,
      plan.visual ? `Yang AI lihat: ${plan.visual}` : ''
    ].filter(Boolean);
    set('Selesai', 100);
    job.done = true;
  } catch (e) {
    job.error = e.message;
    set('Error: ' + e.message, job.progress || 0);
  }
}

function newJob(files) {
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  const dir = path.join('/tmp/jobs', id);
  fs.mkdirSync(dir, { recursive: true });
  const job = { id, dir, files: files || [], status: 'Upload', progress: 0, done: false };
  jobs.set(id, job);
  return job;
}

app.post('/jobs/init', (req, res) => res.json({ id: newJob().id }));

app.post('/jobs/:id/chunk', express.raw({ type: '*/*', limit: '8mb' }), (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job tidak ditemukan' });
  const i = parseInt(req.query.file || '0', 10);
  const dest = path.join(job.dir, 'file_' + i);
  if (req.query.first === '1' && fs.existsSync(dest)) fs.unlinkSync(dest);
  fs.appendFileSync(dest, req.body);
  res.json({ ok: true, size: fs.statSync(dest).size });
});

app.post('/jobs/:id/start', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job tidak ditemukan' });
  const key = req.headers['x-openrouter-key'];
  if (!key) return res.status(400).json({ error: 'API key kosong' });
  job.files = (req.body.files || []).map((f, i) => ({
    path: path.join(job.dir, 'file_' + i), originalname: f.name, mimetype: f.type
  }));
  job.status = 'Mulai';
  processJob(job, key, req.body.model, req.body.rules || {}, req.body.brief || '');
  res.json({ ok: true });
});

app.post('/jobs', upload.array('files', 30), (req, res) => {
  const key = req.headers['x-openrouter-key'];
  if (!key) return res.status(400).json({ error: 'API key kosong' });
  if (!req.files?.length) return res.status(400).json({ error: 'Materi kosong' });
  const job = newJob(req.files);
  let rules = {};
  try { rules = JSON.parse(req.body.rules || '{}'); } catch (e) {}
  processJob(job, key, req.body.model, rules, req.body.brief || '');
  res.json({ id: job.id });
});

app.get('/jobs/:id', (req, res) => {
  const j = jobs.get(req.params.id);
  if (!j) return res.status(404).json({ error: 'Job tidak ditemukan' });
  res.json({ status: j.status, progress: j.progress, done: j.done, error: j.error,
    caption: j.caption, hook: j.hook, duration: j.duration, checks: j.checks });
});

app.get('/jobs/:id/video', (req, res) => {
  const j = jobs.get(req.params.id);
  if (!j?.output || !fs.existsSync(j.output)) return res.status(404).json({ error: 'Video belum ada' });
  res.download(j.output, 'klip30detik.mp4');
});

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => console.log('Server jalan di port', PORT));
