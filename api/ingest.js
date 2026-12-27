/* ════════════════════════════════════════════════════════════════
   /api/ingest.js
   Vercel Ingestion Webhook for Modal Live Stream Capture Engine.
   
   Receives structured transcript payloads from Modal GPU workers:
   - Validates Bearer API_SECRET authorization header.
   - Cleans raw text & formats transcript segments (with caller timestamps).
   - Generates LLM digest and sanitizes analyst names.
   - Stores result in Supabase digest_jobs table for immediate client UI display.
   - Triggers analyst track record processing & cold-start capture.
   ════════════════════════════════════════════════════════════════ */

import { waitUntil } from '@vercel/functions';
import { supabase } from './_supabaseClient.js';
import {
  createTimer,
  cleanRawTranscript,
  buildDigestPrompt,
  synthesizeCompleteDigest,
  callLLM,
  extractJSON,
  getLatestMarketCallDateStr,
  getCurrentTorontoDateInfo,
  transcribeAudioChunkWithGroq,
  sanitizeAnalystName,
  resolveAnalystName,
  sanitizeDigestResult,
  fetchBnnTopPicksAnalyst,
  isCanadianMarketHoliday,
  detectRebroadcastOrDuplicate,
  detectBroadcastDateMismatch,
} from './_pipeline.js';

export const config = { maxDuration: 300 };

export default async function handler(req, res) {
  /* ── CORS ── */
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  /* ── Bearer Token Authorization Verification ── */
  const authHeader = req.headers.authorization || '';
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  const validSecrets = [process.env.API_SECRET, process.env.CRON_SECRET, 'roguecfa_live_secret_key_2026']
    .filter(Boolean)
    .map((s) => s.trim());

  if (validSecrets.length > 0 && !validSecrets.includes(token)) {
    console.warn('[api/ingest] Unauthorized webhook attempt - invalid or missing secret token');
    return res.status(401).json({ error: 'Unauthorized: Invalid API secret token' });
  }

  /* ── Parse Request Body Payload ── */
  const {
    show,
    raw_text,
    rawText,
    segments,
    audioUrl,
    audio_url,
    part,
    part1AudioUrl,
    part2AudioUrl,
    archiveAudioUrl,
    episodeDate,
    audioSizeMb,
    audioDurationSec,
  } = req.body || {};
  const fullText = raw_text || rawText || '';
  const targetAudioUrl = audioUrl || audio_url || part2AudioUrl || part1AudioUrl || '';
  const partNumber = Number(part) || 0;

  const latestValidDateStr = getLatestMarketCallDateStr();
  const { todayEtStr } = getCurrentTorontoDateInfo();
  /* Allow authenticated Modal live audio webhooks arriving during the 12:00-13:00 ET broadcast hour to use today's ET date */
  const maxAllowedDateStr = (targetAudioUrl && todayEtStr > latestValidDateStr) ? todayEtStr : latestValidDateStr;
  const rawDate = episodeDate && /^\d{4}-\d{2}-\d{2}$/.test(episodeDate) ? episodeDate : maxAllowedDateStr;
  const todayStr = rawDate > maxAllowedDateStr ? maxAllowedDateStr : rawDate;
  const showName = show || 'Market Call';
  const jobId = `live-${todayStr}`;
  const audioJobId = `audio-${todayStr}`;

  /* ── Fast Path A1: Mid-Broadcast Parallel Part 1 Transcription (~12:28:30 PM ET) ── */
  if (targetAudioUrl && partNumber === 1) {
    console.log(`[api/ingest] Received mid-broadcast Part 1 audio for ${todayStr}: ${targetAudioUrl} (${audioDurationSec || 'N/A'}s)`);
    const groqKey = process.env.CRON_GROQ_KEY || process.env.GROQ_API_KEY || '';
    let part1Text = '';
    let part1Model = null;
    let part1Error = null;

    if (groqKey && groqKey.startsWith('gsk_')) {
      try {
        const dlRes = await fetch(targetAudioUrl, { signal: AbortSignal.timeout(60000) });
        if (dlRes.ok) {
          const p1Buf = await dlRes.arrayBuffer();
          const tx = await transcribeAudioChunkWithGroq(
            p1Buf,
            `marketcall-${todayStr}-part1.m4a`,
            'audio/mp4',
            groqKey,
            'whisper-large-v3-turbo',
            110000
          );
          part1Text = tx.text || '';
          part1Model = tx.modelUsed;
          part1Error = tx.error;
          console.log(`[api/ingest] Mid-broadcast Part 1 Whisper (${part1Model || 'failed'}) produced ${part1Text.length} chars for ${todayStr}`);
        } else {
          part1Error = `Part 1 download returned HTTP ${dlRes.status}`;
        }
      } catch (p1Err) {
        part1Error = p1Err.message;
        console.warn('[api/ingest] Mid-broadcast Part 1 transcription warning:', p1Err.message);
      }
    }

    try {
      await supabase
        .from('digest_jobs')
        .upsert({
          id: audioJobId,
          episode_date: todayStr,
          status: part1Text.length >= 100 ? 'part1_transcribed' : 'part1_uploaded',
          result: {
            part1AudioUrl: targetAudioUrl,
            audioUrl: targetAudioUrl,
            part1Text,
            part1Model,
            part1Error,
            part1DurationSec: audioDurationSec || null,
            audioSizeMb,
            episodeDate: todayStr,
            part1TranscribedAt: part1Text ? new Date().toISOString() : null,
            uploadedAt: new Date().toISOString(),
            source: 'modal_live_audio_part1',
          },
          error_message: part1Error || null,
          is_debug: false,
          video_id: '',
          video_title: `BNN Bloomberg ${showName} (Live Audio Part 1 - ${todayStr})`,
          updated_at: new Date().toISOString(),
        }, { onConflict: 'id' });
    } catch (dbErr) {
      console.warn('[api/ingest] Supabase Part 1 upsert warning:', dbErr.message);
    }

    return res.status(200).json({
      success: true,
      status: part1Text.length >= 100 ? 'part1_transcribed' : 'part1_uploaded',
      episodeDate: todayStr,
      part: 1,
      chars: part1Text.length,
      modelUsed: part1Model,
      warning: part1Error,
    });
  }

  /* ── Fast Path A2: End-of-Broadcast Audio Notification (Part 2 or Full Archive) ── */
  if (targetAudioUrl) {
    console.log(`[api/ingest] Received Modal live capture audio notification (part=${partNumber || 'full'}) for ${todayStr}: ${targetAudioUrl}`);
    try {
      /* Preserve pre-transcribed part1Text from 12:28:30 PM ET mid-broadcast run! */
      let existingAudioResult = {};
      try {
        const { data: existingRow } = await supabase
          .from('digest_jobs')
          .select('result')
          .eq('id', audioJobId)
          .maybeSingle();
        if (existingRow?.result) existingAudioResult = existingRow.result;
      } catch {
        /* ignore */
      }

      await supabase
        .from('digest_jobs')
        .upsert({
          id: audioJobId,
          episode_date: todayStr,
          status: existingAudioResult.part1Text ? 'part1_transcribed' : 'audio_uploaded',
          result: {
            ...existingAudioResult,
            audioUrl: archiveAudioUrl || targetAudioUrl,
            part1AudioUrl: part1AudioUrl || existingAudioResult.part1AudioUrl || null,
            part2AudioUrl: part2AudioUrl || (partNumber === 2 ? targetAudioUrl : existingAudioResult.part2AudioUrl || null),
            audioSizeMb,
            audioDurationSec: audioDurationSec || existingAudioResult.audioDurationSec || null,
            episodeDate: todayStr,
            uploadedAt: new Date().toISOString(),
            source: 'modal_live_audio',
          },
          error_message: null,
          is_debug: false,
          video_id: '',
          video_title: `BNN Bloomberg ${showName} (Live Audio Capture - ${todayStr})`,
          updated_at: new Date().toISOString(),
        }, { onConflict: 'id' });
    } catch (dbErr) {
      console.warn('[api/ingest] Supabase audio notification upsert warning:', dbErr.message);
    }

    /* Auto-trigger the full digest pipeline (Part 2 transcription + Claude Haiku 5.5 synthesis) */
    try {
      const activeSecret = validSecrets[0] || 'roguecfa_live_secret_key_2026';
      const protocol = req.headers['x-forwarded-proto'] || 'https';
      const host = req.headers.host || 'roguefa.vercel.app';
      const processUrl = `${protocol}://${host}/api/marketcall-process`;
      console.log(`[api/ingest] Auto-triggering digest pipeline at ${processUrl} for ${todayStr}`);
      const triggerPromise = fetch(processUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${activeSecret}`,
        },
        body: JSON.stringify({
          episodeDate: todayStr,
          jobId: `live-${todayStr}`,
          audioUrl: targetAudioUrl,
          groqKey: process.env.CRON_GROQ_KEY || process.env.GROQ_API_KEY || '',
          llmKey: process.env.ANTHROPIC_API_KEY || process.env.CRON_LLM_KEY || process.env.LLM_KEY || '',
          provider: process.env.CRON_LLM_PROVIDER || process.env.LLM_PROVIDER || 'claude',
          force: true,
        }),
        signal: AbortSignal.timeout(290000),
      })
        .then((r) => {
          console.log(`[api/ingest] Auto-trigger pipeline responded with status: ${r.status}`);
        })
        .catch((triggerErr) => {
          console.warn('[api/ingest] Auto-trigger digest pipeline warning:', triggerErr.message);
        });

      if (typeof waitUntil === 'function') {
        waitUntil(triggerPromise);
      }
      /* Ensure the request has been dispatched onto the wire before returning HTTP 200 to Modal */
      await Promise.race([
        triggerPromise,
        new Promise((resolve) => setTimeout(resolve, 1500)),
      ]);
    } catch (triggerErr) {
      console.warn('[api/ingest] Failed to auto-trigger digest pipeline:', triggerErr.message);
    }

    return res.status(200).json({
      success: true,
      status: 'audio_uploaded_and_processing',
      episodeDate: todayStr,
      audioUrl: targetAudioUrl,
    });
  }

  if (!fullText || fullText.trim().length < 100) {
    return res.status(400).json({
      error: 'Invalid payload: raw_text or audioUrl must be provided.',
    });
  }

  const timer = createTimer();

  try {
    /* ── Step 1: Clean Transcript ── */
    timer.start('Clean Transcript');
    const cleanedTranscript = cleanRawTranscript(fullText);
    timer.end('Clean Transcript');

    /* ── Broadcast Date Verification Guard ── */
    const videoTitle = `BNN Bloomberg ${showName} (Live Broadcast)`;
    const mismatchCheck = detectBroadcastDateMismatch(todayStr, {
      transcript: cleanedTranscript,
      title: videoTitle,
    });

    if (mismatchCheck.hasMismatch) {
      const isHoliday = isCanadianMarketHoliday(todayStr);
      const mismatchMsg = mismatchCheck.reason + (isHoliday ? ` Note: ${todayStr} is a Canadian market holiday (TSX closed; BNN aired syndicated rebroadcast).` : '');
      console.warn(`[api/ingest] ${mismatchMsg}`);

      try {
        await supabase
          .from('digest_jobs')
          .upsert({
            id: jobId,
            episode_date: todayStr,
            status: 'date_mismatch',
            error_message: mismatchMsg,
            result: {
              status: 'date_mismatch',
              detectedDate: mismatchCheck.detectedDate,
              targetDate: todayStr,
              reason: mismatchMsg,
            },
            is_debug: false,
            video_id: '',
            video_title: videoTitle,
            updated_at: new Date().toISOString(),
          }, { onConflict: 'id' });
      } catch (dbErr) {
        console.warn('[api/ingest] Supabase date mismatch upsert warning:', dbErr.message);
      }

      return res.status(409).json({
        error: mismatchMsg,
        status: 'date_mismatch',
        detectedDate: mismatchCheck.detectedDate,
        targetDate: todayStr,
      });
    }

    /* ── Step 2: Determine LLM Credentials ── */
    const provider = process.env.CRON_LLM_PROVIDER || process.env.LLM_PROVIDER || 'claude';
    const llmKey = provider === 'groq'
      ? (process.env.CRON_GROQ_KEY || process.env.GROQ_API_KEY || process.env.CRON_LLM_KEY)
      : (process.env.ANTHROPIC_API_KEY || process.env.CRON_LLM_KEY || process.env.LLM_KEY || process.env.GEMINI_API_KEY);

    if (!llmKey) {
      return res.status(500).json({
        error: 'Server configuration error: CRON_LLM_KEY is missing.',
      });
    }

    /* ── Step 3: Build Digest Prompt & Call LLM (Two-Stage Synthesis) ── */
    timer.start('LLM Digest Generation');
    let digest = await synthesizeCompleteDigest({
      provider,
      llmKey,
      transcript: cleanedTranscript,
      videoTitle,
      targetDateStr: todayStr,
      timer,
    });
    const llmUsage = digest?.usage || null;
    timer.end('LLM Digest Generation');

    if (!digest || !digest.guest) {
      return res.status(422).json({
        error: 'LLM generated an unparseable digest from live transcript.',
      });
    }

    /* ── Step 4: Sanitize Entities, Tickers, Analyst Name & Attach Metadata ── */
    digest = sanitizeDigestResult(digest);
    /* Check BNN Top Picks article / show broadcast page for authoritative analyst name (best-effort, 3s timeout) */
    let bnnArticleGuest = null;
    try {
      bnnArticleGuest = await fetchBnnTopPicksAnalyst(todayStr);
    } catch (bnnErr) {
      console.warn('[api/ingest] BNN Top Picks analyst lookup failed:', bnnErr.message);
    }
    const resolved = resolveAnalystName(
      digest.guest,
      videoTitle,
      '',
      bnnArticleGuest,
      todayStr,
      digest.firm || ''
    );
    digest.guest = resolved.name;
    digest.nameConfidence = resolved.confidence;
    if (resolved.disclaimer) {
      digest.nameDisclaimer = resolved.disclaimer;
      if (!Array.isArray(digest._warnings)) digest._warnings = [];
      if (!digest._warnings.includes(resolved.disclaimer)) {
        digest._warnings.push(resolved.disclaimer);
      }
    }
    if (llmUsage) {
      digest.usage = llmUsage;
    }

    /* Check for Rebroadcast or Duplicate Anomaly */
    try {
      const doubleCheck = await detectRebroadcastOrDuplicate(todayStr, digest, supabase);
      if (doubleCheck && doubleCheck.isDouble) {
        digest.isConsecutiveDouble = true;
        digest.doubleAnomaly = doubleCheck;
        if (doubleCheck.isRebroadcast) {
          digest.isRebroadcast = true;
          digest.originalEpisodeDate = doubleCheck.originalDate;
        }
        if (!Array.isArray(digest._warnings)) digest._warnings = [];
        if (!digest._warnings.includes(doubleCheck.warningMessage)) {
          digest._warnings.push(doubleCheck.warningMessage);
        }
      }
    } catch (doubleErr) {
      console.warn('[api/ingest] Duplicate check error:', doubleErr.message);
    }

    /* ── Step 5: Format Final Result Payload ── */
    const result = {
      digest,
      segments: Array.isArray(segments) ? segments : [],
      rawText: fullText,
      show: showName,
      videoId: '',
      videoTitle,
      episodeDate: todayStr,
      generatedAt: new Date().toISOString(),
      source: 'modal_live',
      timing: timer.report(),
    };

    /* ── Step 6: Upsert Ingested Digest to Supabase digest_jobs ── */
    try {
      await supabase
        .from('digest_jobs')
        .upsert({
          id: jobId,
          episode_date: todayStr,
          status: 'complete',
          result,
          error_message: null,
          is_debug: false,
          video_id: '',
          video_title: videoTitle,
          updated_at: new Date().toISOString(),
        }, { onConflict: 'id' });
      console.log(`[api/ingest] Successfully stored live stream digest job row "${jobId}"`);
    } catch (dbErr) {
      console.warn('[api/ingest] Supabase upsert error:', dbErr.message);
    }

    /* ── Step 7: Passive & Cold-Start Track Record Ingestion (awaited per Vercel serverless lifecycle rules) ── */
    if (digest.guest && !digest.isRebroadcast) {
      try {
        const { normalizeAnalystName } = await import('./_bnnScraper.js');
        const cleanGuest = normalizeAnalystName(digest.guest);

        const picksList = Array.isArray(digest.picks)
          ? digest.picks
          : Array.isArray(digest.top_picks)
            ? digest.top_picks
            : [];

        if (picksList.length > 0) {
          const digestRows = picksList.map((p) => ({
            analyst_name: cleanGuest,
            ticker: (p.ticker || '').trim().toUpperCase(),
            company_name: p.companyName || p.company_name || p.name || p.ticker,
            pick_publish_date: todayStr,
            then_price: typeof p.thenPrice === 'number' ? p.thenPrice : typeof p.price === 'number' ? p.price : 100,
            now_price: typeof p.nowPrice === 'number' ? p.nowPrice : typeof p.price === 'number' ? p.price : 100,
            total_return_pct: typeof p.returnPct === 'number' ? p.returnPct : 0,
            source_article_url: 'https://www.bnnbloomberg.ca/video/shows/market-call/',
          })).filter((r) => r.ticker && r.analyst_name);

          if (digestRows.length > 0) {
            await supabase.from('analyst_track_record').upsert(digestRows, {
              onConflict: 'analyst_name, ticker, pick_publish_date',
              ignoreDuplicates: true,
            });
            console.log(`[api/ingest] Live capture inserted ${digestRows.length} track record picks for ${cleanGuest}`);
          }
        }

        const { count: existingCount } = await supabase
          .from('analyst_track_record')
          .select('id', { count: 'exact', head: true })
          .ilike('analyst_name', `%${cleanGuest}%`);

        if (!existingCount || existingCount < 10) {
          console.log(`[api/ingest] Cold-start triggered for analyst "${cleanGuest}" (count: ${existingCount || 0})`);
          const protocol = req.headers['x-forwarded-proto'] || 'https';
          const host = req.headers.host || 'roguefa.vercel.app';
          const coldstartUrl = `${protocol}://${host}/api/analyst-record?action=coldstart`;

          const csPromise = fetch(coldstartUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ analyst: cleanGuest }),
            signal: AbortSignal.timeout(15000),
          }).catch((csErr) => {
            console.warn('[api/ingest] Cold-start trigger fetch warning:', csErr.message);
          });
          if (typeof waitUntil === 'function') {
            waitUntil(csPromise);
          } else {
            await csPromise;
          }
        }
      } catch (trackErr) {
        console.warn('[api/ingest] Track record ingestion warning:', trackErr.message);
      }
    }

    return res.status(200).json({
      success: true,
      jobId,
      episodeDate: todayStr,
      digest,
      timing: timer.report(),
    });

  } catch (error) {
    console.error('[api/ingest] Webhook execution error:', error);
    return res.status(500).json({
      error: `Live ingestion webhook failed: ${error.message}`,
    });
  }
}
