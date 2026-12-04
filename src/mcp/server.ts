import { TOOLS } from './tools.js';
import { enqueue } from '../jobs.js';
import { findByIdempotency, getJob } from '../supabase.js';
import { downloadToTmp } from '../media/download.js';
import { cleanup } from '../media/cleanup.js';
import { FORMAT_DIMS, TMP_DIR, config } from '../config.js';
import { log } from '../logger.js';
import {
  normalizeVideo, concatNormalized, mixAudio, trim,
  drawCaptions, normalizeVideoForPlatform,
} from '../media/ffmpeg.js';
import { normalizeImage, textOverlayImage } from '../media/image.js';
import { generateMusicLyria } from '../media/lyria.js';
import { supabase } from '../supabase.js';
import { renderEffects } from '../media/effects.js';
import { safeDownloadToTmp, type SafeDownloaded } from '../media/safeUrl.js';
import { rm } from 'node:fs/promises';
import { createRpcHandler } from './rpc.js';
import { resolveToolName, type CanonicalToolName } from './policy.js';

// ---- Handlerele efective (rulează în background prin jobs.enqueue) ----

import { probe } from '../media/ffmpeg.js';

async function hConcat(input: any) {
  const tmp: string[] = [];
  try {
    const w = input.output?.w ?? 1080;
    const h = input.output?.h ?? 1920;
    const fps = input.fps ?? 30;
    const downloaded: string[] = [];
    const probes: any[] = [];
    
    for (const url of input.clips) {
      const dl = await downloadToTmp(url);
      tmp.push(dl.path);
      downloaded.push(dl.path);
      probes.push(await probe(dl.path));
    }
    
    const transition = input.transition ?? 'none';
    const canCopy = transition === 'none' && probes.length > 1 && probes.every((p, i, arr) => {
      // Must match exactly the requested w, h, fps
      if (p.width !== w || p.height !== h || String(p.fps) !== String(fps)) return false;
      if (i === 0) return true;
      return p.videoCodec === arr[0].videoCodec &&
             p.audioCodec === arr[0].audioCodec &&
             p.width === arr[0].width &&
             p.height === arr[0].height &&
             p.fps === arr[0].fps &&
             p.pixFmt === arr[0].pixFmt;
    });

    let finalClips = downloaded;
    
    if (!canCopy) {
      finalClips = [];
      for (const path of downloaded) {
        const n = await normalizeVideo(path, w, h, fps);
        tmp.push(n);
        finalClips.push(n);
      }
    }
    
    const out = await concatNormalized(finalClips, transition, input.transition_duration_s ?? 0.3);
    return { localPath: out, contentType: 'video/mp4', meta: { clips: input.clips.length, w, h, fps, fastPath: canCopy } };
  } finally {
    await cleanup(tmp);
  }
}

async function hAddAudio(input: any) {
  const tmp: string[] = [];
  try {
    const v = await downloadToTmp(input.video_url); tmp.push(v.path);
    let music: string | null = null;
    if (input.music_url) { const m = await downloadToTmp(input.music_url); tmp.push(m.path); music = m.path; }
    
    const sfx: { path: string; at: number }[] = [];
    for (const s of input.sfx ?? []) {
      const d = await downloadToTmp(s.url); tmp.push(d.path);
      sfx.push({ path: d.path, at: s.at_seconds });
    }
    
    // Standard de brand: patul muzical înlocuiește sunetul clipului, nu se adună cu el.
    const muteOriginal = input.mute_original ?? true;

    const out = await mixAudio(v.path, music, sfx, {
      musicVolume: input.music_volume ?? 0.6,
      duck: Boolean(input.duck),
      muteOriginal,
    });
    return {
      localPath: out,
      contentType: 'video/mp4',
      meta: { music: Boolean(music), sfx: sfx.length, muteOriginal },
    };
  } finally { await cleanup(tmp); }
}

async function hNormalize(input: any) {
  const tmp: string[] = [];
  try {
    const dims = FORMAT_DIMS[input.target_format];
    if (!dims) throw new Error(`target_format necunoscut: ${input.target_format}`);
    
    const dl = await downloadToTmp(input.media_url); tmp.push(dl.path);
    
    if (dl.kind === 'image') {
      // IMAGINE: sharp, NU ffmpeg.
      const out = await normalizeImage(dl.path, dims.w, dims.h);
      return { localPath: out, contentType: 'image/jpeg', meta: { branch: 'image', ...dims } };
    }
    
    // VIDEO: ffmpeg, NU sharp.
    const { path, passthrough } = await normalizeVideoForPlatform(dl.path, dims.w, dims.h);
    return { localPath: path, contentType: 'video/mp4', meta: { branch: 'video', passthrough, ...dims } };
  } finally { await cleanup(tmp); }
}

async function hTrim(input: any) {
  const tmp: string[] = [];
  try {
    const dl = await downloadToTmp(input.video_url); tmp.push(dl.path);
    const out = await trim(dl.path, input.start_s, input.end_s);
    return { localPath: out, contentType: 'video/mp4', meta: { start: input.start_s, end: input.end_s } };
  } finally { await cleanup(tmp); }
}

async function hCaptions(input: any) {
  const tmp: string[] = [];
  try {
    const dl = await downloadToTmp(input.video_url); tmp.push(dl.path);
    const caps = input.captions.map((c: any) => ({ text: c.text, start: c.start_s, end: c.end_s, style: c.style }));
    const out = await drawCaptions(dl.path, caps);
    return { localPath: out, contentType: 'video/mp4', meta: { captions: caps.length } };
  } finally { await cleanup(tmp); }
}

async function hOverlay(input: any) {
  const tmp: string[] = [];
  try {
    const dl = await downloadToTmp(input.image_url); tmp.push(dl.path);
    if (dl.kind !== 'image') throw new Error('add_text_overlay_image acceptă doar imagini');
    
    const out = await textOverlayImage(dl.path, input.texts);
    return { localPath: out, contentType: 'image/jpeg', meta: { texts: input.texts.length } };
  } finally { await cleanup(tmp); }
}

// apply_video_effects: segmente pe timpul sursei, slow motion și alb-negru selectiv.
// Sursa rămâne neatinsă; ieșirea e un fișier nou, fără sunet, aceeași rezoluție.
// Descărcarea e sigură (adrese publice fixate pe conexiune, redirecturi revalidate).
// Directorul de descărcare e șters în finally; ieșirea renderizată e păstrată doar la succes.
async function hApplyEffects(input: any) {
  let dl: SafeDownloaded | undefined;
  try {
    dl = await safeDownloadToTmp(input.video_url, {
      maxBytes: config.MAX_DOWNLOAD_BYTES,
      timeoutMs: config.JOB_TIMEOUT_MS,
      tmpDir: TMP_DIR,
    });
    if (dl.kind !== 'video') throw new Error('apply_video_effects acceptă doar video');

    const src = await probe(dl.path);
    const r = await renderEffects({
      inputPath: dl.path,
      outRoot: TMP_DIR,
      src: { width: src.width, height: src.height, duration: src.duration },
      segments: input.segments,
      probe,
      ffmpegBin: '/usr/bin/ffmpeg',
    });
    return {
      localPath: r.path,
      contentType: 'video/mp4',
      meta: { segments: r.segments, width: r.width, height: r.height, hasAudio: false },
    };
  } finally {
    if (dl) await rm(dl.dir, { recursive: true, force: true });
  }
}

async function enqueueMusic(name: string, input: any, key: string | null): Promise<any> {
  // Același contract ca jobs.enqueue: un retry cu aceeași cheie întoarce jobul
  // existent, nu o eroare de unicitate din Postgres.
  if (key) {
    const existing = await findByIdempotency(key);
    if (existing) return { job_id: existing.id, status: existing.status, output_url: existing.output_url };
  }

  const { data, error } = await supabase.from('video_jobs').insert({
    tool: name, input, idempotency_key: key
  }).select('id').single();
  if (error || !data) throw new Error(`DB init job fail: ${error?.message}`);
  const jobId = data.id;

  // Run in background
  (async () => {
    try {
      await supabase.from('video_jobs').update({ status: 'processing' }).eq('id', jobId);
      const { prompt, duration_s = 30, brand, mood, has_build } = input;
      log.info(`generate_music => prompt: ${prompt}`);
      const url = await generateMusicLyria(prompt, duration_s, brand, mood, has_build);
      await supabase.from('video_jobs').update({ status: 'completed', output_url: url }).eq('id', jobId);
    } catch (e: any) {
      log.error('Job error', e.message);
      await supabase.from('video_jobs').update({ status: 'failed', error: e.message }).eq('id', jobId);
    }
  })();
  // Aceeași formă ca restul tool-urilor asincrone. Înainte întorcea { content: [...] },
  // pe care dispecerul îl împacheta a doua oară (JSON în JSON).
  return { job_id: jobId, status: 'pending', output_url: null };
}

async function hListAudioLibrary(args: any): Promise<any> {
  const { brand, mood } = args;
  let q = supabase.from('audio_library').select('*').order('created_at', { ascending: false });
  if (brand) q = q.eq('brand', brand);
  if (mood) q = q.eq('mood', mood);
  
  const { data, error } = await q;
  if (error) throw new Error(`DB Error: ${error.message}`);
  
  // Lista simplă: dispecerul o serializează o singură dată.
  return data ?? [];
}

type ToolRunner = (args: any, key: string | null) => Promise<unknown>;

// Câte un handler pentru fiecare nume canonic din TOOL_POLICY (mcp/policy.ts).
// Tipul Record obligă compilatorul să refuze un tool cu politică dar fără handler
// și un handler fără politică, iar test/policy.test.ts cere ca tools.ts și
// politica să aibă aceleași nume. Toate întorc job_id, mai puțin get_job_status
// și list_audio_library, care răspund pe loc.
const RUNNERS: Record<CanonicalToolName, ToolRunner> = {
  concat_clips: (args, key) => enqueue('concat_clips', args, key, hConcat),
  add_audio: (args, key) => enqueue('add_audio', args, key, hAddAudio),
  add_captions: (args, key) => enqueue('add_captions', args, key, hCaptions),
  trim_clip: (args, key) => enqueue('trim_clip', args, key, hTrim),
  normalize_for_platform: (args, key) => enqueue('normalize_for_platform', args, key, hNormalize),
  add_text_overlay_image: (args, key) => enqueue('add_text_overlay_image', args, key, hOverlay),
  apply_video_effects: (args, key) => enqueue('apply_video_effects', args, key, hApplyEffects),
  generate_music: (args, key) => enqueueMusic('generate_music', args, key),
  list_audio_library: (args) => hListAudioLibrary(args),
  get_job_status: async (args) => {
    const job = await getJob(args.job_id);
    if (!job) throw new Error(`job inexistent: ${args.job_id}`);
    return { job_id: job.id, status: job.status, output_url: job.output_url, error: job.error, meta: job.meta };
  },
};

// Acceptă numele din tools/list și cele două nume vechi (trim_video,
// normalize_platform), care rămân aliasuri. Jobul se salvează cu numele canonic.
export async function runTool(name: string, args: any): Promise<unknown> {
  const canonical = resolveToolName(name);
  if (!canonical) throw new Error(`tool necunoscut: ${name}`);
  const input = args ?? {};
  return RUNNERS[canonical](input, input.idempotency_key ?? null);
}

// ---- JSON-RPC dispatcher ----
// Protocolul, permisiunile și verificarea argumentelor sunt în mcp/rpc.ts, fără
// dependențe, ca să fie testate fără Supabase și fără ffmpeg.
export const handleRpc = createRpcHandler({ tools: TOOLS, runTool, log });
