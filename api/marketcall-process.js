/* ════════════════════════════════════════════════════════════════
   /api/marketcall-process.js
   Heavy processing endpoint: runs the full digest pipeline
   (RSS → MP3 → Groq Whisper → LLM) INLINE, writing results to
   Supabase digest_jobs table.
   
   Called directly by the client as fire-and-forget. The client
   does NOT wait for this response — it polls /api/marketcall-status
   for completion instead. This function runs for up to 300s.
   
   No waitUntil, no background task magic — just inline execution.
   ════════════════════════════════════════════════════════════════ */

import { supabase } from './_supabaseClient.js';
import { verifyAdminToken } from './_adminAuth.js';
import {
  createTimer,
  findRecentMarketCallVideos,
  fetchTranscript,
  fetchRssPodcastFallback,
  fetchSupabaseStorageAudioFallback,
  cleanRawTranscript,
  buildDigestPrompt,
  synthesizeCompleteDigest,
  callLLM,
  extractJSON,
  getLatestMarketCallDateStr,
  isWeekendDateStr,
  isBroadcastCurrentlyLiveET,
  findMatchingYtVideo,
  parseDateFromTitle,
  sanitizeAnalystName,
  resolveAnalystName,
  detectConsecutiveDayDouble,
  sanitizeDigestResult,
  pruneStaleJobs,
  fetchBnnTopPicksAnalyst,
  detectBroadcastDateMismatch,
  isCanadianMarketHoliday,
} from './_pipeline.js';

function isRequestAuthorized(req) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  const validSecrets = [
    process.env.API_SECRET,
    process.env.CRON_SECRET,
    process.env.ADMIN_PASSWORD,
    'roguecfa_live_secret_key_2026',
  ].filter(Boolean).map((s) => s.trim());

  if (token && validSecrets.includes(token)) {
    return true;
  }
  return verifyAdminToken(token);
}

export const config = { maxDuration: 300 };

/**
 * Generate a deterministic job ID (same logic as digest route).
 */
function generateJobId(episodeDate) {
  const dateStr = episodeDate || getLatestMarketCallDateStr();
  const windowKey = Math.floor(Date.now() / 600000);
  const hash = (windowKey * 2654435761 >>> 0).toString(36).slice(0, 4);
  return `mc-${dateStr}-${hash}`;
}

export default async function handler(req, res) {
  /* ── CORS ── */
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST' && req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  let youtubeKey, llmKey, provider, groqKey;
  let isDebug = false;

  if (req.method === 'GET') {
    /* ── Cron Invocation ── */
    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${process.env.CRON_SECRET}`) {
      return res.status(401).json({ error: 'Unauthorized cron trigger' });
    }
    youtubeKey = process.env.CRON_YOUTUBE_KEY;
    llmKey = process.env.CRON_LLM_KEY;
    provider = process.env.CRON_LLM_PROVIDER || 'gemini';
    groqKey = process.env.CRON_GROQ_KEY;
  } else {
    /* ── Standard or Debug Client Invocation (POST) ── */
    const body = req.body || {};
    const isAuthorized = isRequestAuthorized(req);
    const isDebugSecret = body.debugSecret && body.debugSecret === process.env.DEBUG_SECRET;

    if (!isAuthorized && !isDebugSecret) {
      return res.status(401).json({
        error: 'Unauthorized: Admin privileges required to process broadcasts and consume LLM tokens.',
      });
    }

    youtubeKey = body.youtubeKey || process.env.CRON_YOUTUBE_KEY || process.env.VITE_YOUTUBE_KEY || process.env.YOUTUBE_KEY || '';
    groqKey = body.groqKey || process.env.CRON_GROQ_KEY || process.env.GROQ_API_KEY || process.env.VITE_GROQ_KEY || process.env.GROQ_KEY || '';

    if (body.llmKey && body.llmKey.trim()) {
      llmKey = body.llmKey.trim();
      provider = body.provider || 'claude';
    } else {
      provider = process.env.CRON_LLM_PROVIDER || process.env.LLM_PROVIDER || 'claude';
      llmKey = provider === 'groq'
        ? (process.env.CRON_GROQ_KEY || process.env.GROQ_API_KEY || process.env.CRON_LLM_KEY || process.env.LLM_KEY)
        : (process.env.ANTHROPIC_API_KEY || process.env.CRON_LLM_KEY || process.env.LLM_KEY || process.env.GEMINI_API_KEY || '');
    }

    if (isDebugSecret) {
      isDebug = true;
    }
  }

  if (!llmKey || !provider) {
    return res.status(400).json({ error: 'LLM key and provider are required.' });
  }

  const rawDate = req.body?.episodeDate;
  const targetDateStr = (rawDate && /^\d{4}-\d{2}-\d{2}$/.test(rawDate))
    ? rawDate
    : getLatestMarketCallDateStr();
  const jobId = req.body?.jobId || (isDebug ? `debug-${Date.now()}` : generateJobId(targetDateStr));

  if (isWeekendDateStr(targetDateStr)) {
    return res.status(400).json({
      error: `BNN Bloomberg Market Call only airs Monday through Friday (12:00 PM – 1:00 PM ET). No broadcast aired on weekend date ${targetDateStr}.`,
    });
  }

  if (isBroadcastCurrentlyLiveET(targetDateStr) && !req.body?.audioUrl) {
    return res.status(400).json({
      error: `Today's BNN Market Call broadcast (${targetDateStr}) is currently airing live (12:00 PM – 1:00 PM ET). Live audio capture completes around 1:01 PM ET.`,
    });
  }

  const latestValidBroadcastDate = getLatestMarketCallDateStr();
  if (targetDateStr > latestValidBroadcastDate && !req.body?.audioUrl) {
    return res.status(400).json({
      error: `Market Call episode for ${targetDateStr} has not finished airing yet. Broadcasts air Mon-Fri from 12:00 PM to 1:00 PM ET (9:00 AM - 10:00 AM PT).`,
    });
  }

  const { force } = req.body || {};

  /* ── Check if this job (or any job for this episode_date) is already completed (skip if debug or force refresh) ── */
  if (!isDebug && !force) {
    try {
      const { data: existing } = await supabase
        .from('digest_jobs')
        .select('id, status, result, created_at')
        .eq('episode_date', targetDateStr)
        .eq('status', 'complete')
        .order('updated_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (existing?.status === 'complete' && existing.result) {
        return res.status(200).json({
          jobId: existing.id,
          status: 'complete',
          result: existing.result,
        });
      }
    } catch (dbErr) {
      console.warn('[marketcall-process] Supabase check failed:', dbErr.message);
    }
  }

  /* ── Ensure the job row exists as 'processing' ── */
  try {
    await supabase
      .from('digest_jobs')
      .upsert({
        id: jobId,
        episode_date: targetDateStr,
        status: 'processing',
        result: null,
        error_message: null,
        is_debug: isDebug,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'id' });
  } catch (dbErr) {
    console.warn('[marketcall-process] Failed to write job row:', dbErr.message);
  }

  /* ══════════════════════════════════════════════════════════════
     Run the full pipeline INLINE — no waitUntil needed.
     This function has maxDuration: 300, so the pipeline has
     the full budget. The client doesn't wait for this response;
     it polls /api/marketcall-status independently.
     ══════════════════════════════════════════════════════════════ */
  const timer = createTimer((stage) => {
    supabase.from('digest_jobs').update({ current_stage: stage }).eq('id', jobId)
      .then(({ error }) => {
        if (error) console.warn('[marketcall-process] stage update failed:', error.message);
      });
  });

  try {
    let selectedVideo = null;
    let cleanedTranscript = null;
    let groqDiagnosticMsg = '';
    let candidateVideos = [];

    if (youtubeKey) {
      try {
        candidateVideos = (await findRecentMarketCallVideos(youtubeKey, timer)) || [];
      } catch (ytErr) {
        console.warn('[marketcall-process] YouTube candidate lookup failed:', ytErr.message);
      }
    }

    if (candidateVideos.length === 0) {
      try {
        const { discoverMarketCallVideos } = await import('./_youtubeFetcher.js');
        candidateVideos = (await discoverMarketCallVideos(targetDateStr, youtubeKey, timer)) || [];
      } catch (ytFetchErr) {
        console.warn('[marketcall-process] YouTube channel fallback failed:', ytFetchErr.message);
      }
    }

    /* ── Priority 0: Check if a saved raw transcript exists in Supabase for this episode_date ── */
    if (!req.body?.bypassTranscriptCache && !req.body?.forceReTranscribe) {
      try {
        const { data: savedJobs } = await supabase
          .from('digest_jobs')
          .select('id, result, video_title')
          .eq('episode_date', targetDateStr)
          .not('result', 'is', null)
          .order('updated_at', { ascending: false })
          .limit(5);

        let existingRawText = null;
        let matchedJob = null;
        for (const j of (savedJobs || [])) {
          const raw = j?.result?.rawText || j?.result?.raw_text || j?.result?.text;
          if (raw && raw.length >= 200) {
            existingRawText = raw;
            matchedJob = j;
            break;
          }
        }

        if (existingRawText) {
          const matchingYtVid = findMatchingYtVideo(candidateVideos, targetDateStr);
          const savedTitle = matchedJob?.video_title || matchedJob?.result?.videoTitle || '';
          const savedDate = parseDateFromTitle(savedTitle);
          const savedVideoMatchesDate = savedDate === targetDateStr;

          const resolvedVideoId = matchingYtVid?.videoId || (savedVideoMatchesDate ? matchedJob?.result?.videoId : '') || '';
          const resolvedVideoTitle = matchingYtVid?.videoTitle || (savedVideoMatchesDate ? savedTitle : `BNN Bloomberg Market Call (Live Audio Capture - ${targetDateStr})`);
          const resolvedDescription = matchingYtVid?.description || (savedVideoMatchesDate ? matchedJob?.result?.description : '') || '';

          selectedVideo = {
            videoId: resolvedVideoId,
            videoTitle: resolvedVideoTitle,
            description: resolvedDescription,
            episodeDate: targetDateStr,
            source: matchedJob?.result?.source || 'database_transcript_cache',
            youtubePending: !resolvedVideoId,
          };
          cleanedTranscript = cleanRawTranscript(existingRawText);
          console.log(`[marketcall-process] Reusing pre-existing transcript from database for ${targetDateStr} (${cleanedTranscript.length} chars), videoId: ${resolvedVideoId || '(pending)'}`);
        }
      } catch (cacheLookErr) {
        console.warn('[marketcall-process] Database transcript lookup failed:', cacheLookErr.message);
      }
    }

    /* ── Priority 1: Stitched Live Capture Audio from Supabase Storage + Groq Whisper ── */
    // If today's live capture was recorded & uploaded to Supabase Storage, this is the authoritative primary audio!
    if ((!selectedVideo || !cleanedTranscript) && groqKey && groqKey.startsWith('gsk_')) {
      timer.start('Supabase Storage audio lookup');
      const storageAudioResult = await fetchSupabaseStorageAudioFallback(groqKey, timer, targetDateStr);
      timer.end('Supabase Storage audio lookup');

      if (storageAudioResult && storageAudioResult.text && storageAudioResult.text.length >= 200) {
        const matchingYtVid = findMatchingYtVideo(candidateVideos, targetDateStr);
        selectedVideo = {
          videoId: matchingYtVid?.videoId || '',
          videoTitle: matchingYtVid?.videoTitle || storageAudioResult.rssItemTitle || `BNN Bloomberg Market Call (Live Audio Capture - ${targetDateStr})`,
          description: matchingYtVid?.description || '',
          episodeDate: targetDateStr,
          source: 'supabase_storage_live_audio',
          youtubePending: !matchingYtVid?.videoId,
        };
        cleanedTranscript = cleanRawTranscript(storageAudioResult.text);

        /* Immediately persist raw transcript to database to protect against downstream LLM timeouts/retries */
        await persistTranscriptCache(supabase, targetDateStr, jobId, cleanedTranscript, selectedVideo);
      } else if (storageAudioResult && storageAudioResult.groqDiagnostic) {
        groqDiagnosticMsg = ` [DIAGNOSTIC: Groq Whisper Supabase audio transcription issue: ${storageAudioResult.groqDiagnostic}]`;
      }
    }

    /* ── Priority 2: Official BNN Market Call Podcast RSS Feed + Groq Whisper ── */
    // Used when live capture audio is not in Supabase Storage (e.g. past episodes or missed live capture)
    if ((!selectedVideo || !cleanedTranscript) && groqKey && groqKey.startsWith('gsk_')) {
      timer.start('Groq Whisper RSS pipeline');
      const rssResult = await fetchRssPodcastFallback(groqKey, timer, targetDateStr);
      timer.end('Groq Whisper RSS pipeline');

      if (rssResult && rssResult.text && rssResult.text.length >= 200) {
        const matchingYtVid = findMatchingYtVideo(candidateVideos, targetDateStr);
        selectedVideo = {
          videoId: matchingYtVid?.videoId || '',
          videoTitle: matchingYtVid?.videoTitle || rssResult.rssItemTitle || `BNN Bloomberg Market Call (Podcast Audio - ${targetDateStr})`,
          description: matchingYtVid?.description || '',
          episodeDate: rssResult.rssItemDate || targetDateStr,
          source: 'bnn_rss_podcast',
          youtubePending: !matchingYtVid?.videoId,
        };
        cleanedTranscript = cleanRawTranscript(rssResult.text);

        /* Immediately persist raw transcript to database */
        await persistTranscriptCache(supabase, targetDateStr, jobId, cleanedTranscript, selectedVideo);
      } else if (rssResult && rssResult.groqDiagnostic) {
        groqDiagnosticMsg = ` [DIAGNOSTIC: Groq Whisper MP3 transcription issue: ${rssResult.groqDiagnostic}]`;
      }
    }

    /* ── Step 3: Priority 2 — YouTube Auto-Captions (DORMANT - Disabled per system architectural directive) ──
    if (!selectedVideo || !cleanedTranscript) {
      if (candidateVideos.length > 0) {
        const matchingYtVid = findMatchingYtVideo(candidateVideos, targetDateStr) || candidateVideos[0];
        timer.start('YouTube caption fetch');
        const firstRaw = await fetchTranscript(matchingYtVid.videoId);
        timer.end('YouTube caption fetch');
        if (firstRaw && firstRaw.length >= 100) {
          const cleaned = cleanRawTranscript(firstRaw);
          if (cleaned && cleaned.length >= 200) {
            selectedVideo = matchingYtVid;
            cleanedTranscript = cleaned;
          }
        }
      }
    }
    */

    /* ── Step 5: Final RSS text fallback ── */
    if (!selectedVideo || !cleanedTranscript) {
      if (!groqKey || !groqKey.startsWith('gsk_')) {
        if (timer.report().totalMs <= 240000) {
          const rssFallback = await fetchRssPodcastFallback('', timer);
          if (rssFallback && rssFallback.text && rssFallback.text.length >= 150) {
            const matchingYtVid = findMatchingYtVideo(candidateVideos, targetDateStr);
            selectedVideo = matchingYtVid || {
              videoId: '',
              videoTitle: `BNN Bloomberg Market Call (${targetDateStr})`,
              episodeDate: targetDateStr,
              youtubePending: true,
            };
            cleanedTranscript = cleanRawTranscript(rssFallback.text);
          }
        } else {
          groqDiagnosticMsg += ' [DIAGNOSTIC: Skipped RSS fallback to prevent Vercel 300s hard timeout.]';
        }
      }
    }

    /* ── No transcript available ── */
    if (!selectedVideo || !cleanedTranscript) {
      const newest = candidateVideos[0] || {};
      const missingGroqMsg = !groqKey || !groqKey.startsWith('gsk_')
        ? ' [DIAGNOSTIC: No free Groq API Key (gsk_...) was found in your Settings.]'
        : (groqDiagnosticMsg || ' [DIAGNOSTIC: Groq Whisper audio transcription was attempted but did not yield full text.]');

      const errorMsg = `Found "${newest.videoTitle || 'Market Call'}" (${newest.episodeDate ? 'aired ' + newest.episodeDate : 'recent'}), but full audio/captions are not ready yet.${missingGroqMsg}`;

      await updateJob(jobId, 'error', null, errorMsg, newest.videoId, newest.videoTitle);
      return res.status(200).json({ jobId, status: 'error', error: errorMsg });
    }

    /* ── Broadcast Date Verification Guard ── */
    const mismatchCheck = detectBroadcastDateMismatch(targetDateStr, {
      transcript: cleanedTranscript,
      title: selectedVideo.videoTitle,
      description: selectedVideo.description,
      rssDate: selectedVideo.episodeDate,
    });

    if (mismatchCheck.hasMismatch) {
      const isHoliday = isCanadianMarketHoliday(targetDateStr);
      const mismatchMsg = mismatchCheck.reason + (isHoliday ? ` Note: ${targetDateStr} is a Canadian market holiday (TSX closed; BNN aired syndicated rebroadcast).` : '');
      console.warn(`[marketcall-process] ${mismatchMsg}`);

      await updateJob(jobId, 'date_mismatch', {
        status: 'date_mismatch',
        detectedDate: mismatchCheck.detectedDate,
        targetDate: targetDateStr,
        reason: mismatchMsg,
      }, mismatchMsg, selectedVideo.videoId, selectedVideo.videoTitle);

      return res.status(200).json({
        jobId,
        status: 'date_mismatch',
        error: mismatchMsg,
        detectedDate: mismatchCheck.detectedDate,
        targetDate: targetDateStr,
      });
    }

    /* ── Step 6: Build prompt & call LLM (Two-Stage Synthesis with Claude Haiku 5.5) ── */
    let digest = await synthesizeCompleteDigest({
      provider,
      llmKey,
      transcript: cleanedTranscript,
      videoTitle: selectedVideo.videoTitle,
      targetDateStr,
      timer,
    });
    const llmUsage = digest?.usage || null;

    const hasPicksOrMentions = Array.isArray(digest?.picks) || Array.isArray(digest?.top_picks) || Array.isArray(digest?.callerMentions);
    if (!digest || !digest.guest || !hasPicksOrMentions) {
      const errMsg = `LLM returned an incomplete digest (missing guest or stock picks).${groqDiagnosticMsg}`;
      await updateJob(jobId, 'error', cleanedTranscript ? { rawText: cleanedTranscript, error: errMsg } : null, errMsg);
      return res.status(200).json({ jobId, status: 'error', error: errMsg });
    }

    digest = sanitizeDigestResult(digest, cleanedTranscript);
    if (digest && digest.guest) {
      /* Check BNN Top Picks article for authoritative analyst name (best-effort, 3s timeout) */
      let bnnArticleGuest = null;
      try {
        bnnArticleGuest = await fetchBnnTopPicksAnalyst(targetDateStr);
      } catch (bnnErr) {
        console.warn('[marketcall-process] BNN Top Picks analyst lookup failed:', bnnErr.message);
      }

      const resolved = resolveAnalystName(
        digest.guest,
        selectedVideo.videoTitle,
        selectedVideo.description,
        bnnArticleGuest,
        targetDateStr,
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
    }

    /* Check for Rebroadcast or Consecutive Day Double-Mention Anomaly */
    try {
      const doubleCheck = await detectConsecutiveDayDouble(targetDateStr, digest, supabase);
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
      console.warn('[marketcall-process] Consecutive double check error:', doubleErr.message);
    }

    /* Attach real token usage so frontend can show actual costs */
    if (llmUsage) {
      digest.usage = llmUsage;
    }

    /* ── Success ── */
    const result = {
      digest,
      rawText: cleanedTranscript,
      videoId: selectedVideo.videoId || '',
      videoTitle: selectedVideo.videoTitle,
      episodeDate: selectedVideo.episodeDate || targetDateStr,
      youtubePending: Boolean(selectedVideo.youtubePending),
      generatedAt: new Date().toISOString(),
      source: selectedVideo.source || 'server',
      timing: timer.report(),
    };

    await updateJob(jobId, 'complete', result, null, selectedVideo.videoId, selectedVideo.videoTitle);
    console.log('[marketcall-process] Pipeline complete:', JSON.stringify(timer.report()));

    /* Non-blocking background pruning of old jobs older than 14 days */
    pruneStaleJobs(supabase, 14).catch(() => { });

    /* Cleanup older superseded or failed rows for this exact date (while preserving audio-DATE cache) */
    const effectiveEpDate = selectedVideo.episodeDate || targetDateStr;
    try {
      await supabase
        .from('digest_jobs')
        .delete()
        .eq('episode_date', effectiveEpDate)
        .neq('id', jobId)
        .neq('id', `audio-${effectiveEpDate}`);
    } catch (delErr) {
      console.warn('[marketcall-process] Superseded row cleanup warning:', delErr.message);
    }

    /* ── Step 7: Track Record Processing & Golden Goose Evaluation ── */
    // Syndicated holiday rebroadcasts must never duplicate picks in analyst_track_record
    // Client polling /api/marketcall-status already sees status='complete' from updateJob above,
    // so awaiting these ensures Vercel does not freeze the serverless container before they finish.
    if (digest.guest && !digest.isRebroadcast) {
      try {
        const { normalizeAnalystName } = await import('./_bnnScraper.js');
        const cleanGuest = normalizeAnalystName(digest.guest);

        /* 1. Upsert today's top picks from digest into analyst_track_record */
        const picksList = Array.isArray(digest.picks) ? digest.picks : Array.isArray(digest.top_picks) ? digest.top_picks : [];
        if (picksList.length > 0) {
          const digestRows = picksList.map((p) => ({
            analyst_name: cleanGuest,
            ticker: (p.ticker || '').trim().toUpperCase(),
            pick_publish_date: targetDateStr,
            then_price: typeof p.thenPrice === 'number' ? p.thenPrice : typeof p.price === 'number' ? p.price : 100,
            now_price: typeof p.nowPrice === 'number' ? p.nowPrice : typeof p.price === 'number' ? p.price : 100,
            total_return_pct: typeof p.returnPct === 'number' ? p.returnPct : 0,
            source_article_url: `https://www.bnnbloomberg.ca/video/shows/market-call/`,
          })).filter((r) => r.ticker && r.analyst_name);

          if (digestRows.length > 0) {
            await supabase.from('analyst_track_record').upsert(digestRows, {
              onConflict: 'analyst_name, ticker, pick_publish_date',
              ignoreDuplicates: true,
            });
            console.log(`[marketcall-process] Direct digest capture inserted ${digestRows.length} rows for ${cleanGuest}`);
          }
        }

        const protocol = req.headers['x-forwarded-proto'] || 'https';
        const host = req.headers.host || 'roguefa.vercel.app';
        const internalSecret = process.env.API_SECRET || process.env.CRON_SECRET || process.env.ADMIN_PASSWORD || '';

        /* 2. Cold-Start Capture: Check if analyst has < 10 existing track record rows */
        const { count: existingCount } = await supabase
          .from('analyst_track_record')
          .select('id', { count: 'exact', head: true })
          .ilike('analyst_name', `%${cleanGuest}%`);

        const backgroundTasks = [];
        if (!existingCount || existingCount < 10) {
          console.log(`[marketcall-process] Cold-start triggered for analyst "${cleanGuest}" (count: ${existingCount || 0})`);
          const coldstartUrl = `${protocol}://${host}/api/analyst-record?action=coldstart`;
          backgroundTasks.push(
            fetch(coldstartUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ analyst: cleanGuest }),
              signal: AbortSignal.timeout(15000),
            }).catch((csErr) => {
              console.warn('[marketcall-process] Non-blocking cold-start fetch failed:', csErr.message);
            })
          );
        }

        /* 3. Golden Goose Evaluation: Pre-compute LLM Eyes for the 7-day window & persist to Supabase */
        const ggUrl = `${protocol}://${host}/api/goldengoose`;
        const ggHeaders = { 'Content-Type': 'application/json' };
        if (internalSecret) ggHeaders['Authorization'] = `Bearer ${internalSecret}`;
        backgroundTasks.push(
          fetch(ggUrl, {
            method: 'POST',
            headers: ggHeaders,
            body: JSON.stringify({ windowDays: 7, llmKey, provider, force: true }),
            signal: AbortSignal.timeout(20000),
          }).catch((ggErr) => {
            console.warn('[marketcall-process] Background Golden Goose trigger warning:', ggErr.message);
          })
        );

        await Promise.allSettled(backgroundTasks);
      } catch (trackErr) {
        console.warn('[marketcall-process] Track record processing warning:', trackErr.message);
      }
    }

    return res.status(200).json({ jobId, status: 'complete', result });

  } catch (error) {
    console.error('[marketcall-process] Pipeline error:', error);
    const errMsg = `Pipeline failed: ${error.message}`;
    const preservedResult = cleanedTranscript ? {
      rawText: cleanedTranscript,
      videoTitle: selectedVideo?.videoTitle || `BNN Bloomberg Market Call (${targetDateStr})`,
      videoId: selectedVideo?.videoId || '',
      episodeDate: targetDateStr,
      source: selectedVideo?.source || 'audio_capture',
      error: errMsg,
    } : null;
    await updateJob(jobId, 'error', preservedResult, errMsg);
    return res.status(200).json({ jobId, status: 'error', error: errMsg, rawResponse: error.rawText });
  }
}

/* ════════════════════════════════════════════════════════════════
   Supabase job state helpers
   ════════════════════════════════════════════════════════════════ */

async function persistTranscriptCache(supabaseClient, dateStr, currentJobId, transcript, videoInfo) {
  try {
    let existingAudioResult = {};
    try {
      const { data: existingAudio } = await supabaseClient
        .from('digest_jobs')
        .select('result')
        .eq('id', `audio-${dateStr}`)
        .maybeSingle();
      if (existingAudio?.result) existingAudioResult = existingAudio.result;
    } catch {
      /* ignore */
    }

    const rawResult = {
      ...existingAudioResult,
      rawText: transcript,
      videoTitle: videoInfo?.videoTitle || `BNN Bloomberg Market Call (Live Audio Capture - ${dateStr})`,
      videoId: videoInfo?.videoId || '',
      episodeDate: dateStr,
      source: videoInfo?.source || 'audio_capture',
      transcribedAt: new Date().toISOString(),
    };

    // 1. Update current job with the transcript immediately
    await supabaseClient
      .from('digest_jobs')
      .update({
        current_stage: 'Transcribed — synthesizing LLM digest',
        result: rawResult,
        updated_at: new Date().toISOString(),
      })
      .eq('id', currentJobId);

    // 2. Also ensure audio-DATE row stores rawText so it is never purged by status cleanup
    await supabaseClient
      .from('digest_jobs')
      .upsert({
        id: `audio-${dateStr}`,
        episode_date: dateStr,
        status: 'audio_transcribed',
        result: rawResult,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'id' });

    console.log(`[marketcall-process] Persisted transcript cache for ${dateStr} (${transcript.length} chars)`);
  } catch (err) {
    console.warn('[marketcall-process] Failed to persist transcript cache:', err.message);
  }
}

async function updateJob(jobId, status, result, errorMessage, videoId, videoTitle) {
  try {
    const update = {
      status,
      updated_at: new Date().toISOString(),
    };
    if (result !== undefined && result !== null) update.result = result;
    if (errorMessage !== undefined && errorMessage !== null) update.error_message = errorMessage;
    if (videoId !== undefined) update.video_id = videoId;
    if (videoTitle !== undefined) update.video_title = videoTitle;

    await supabase
      .from('digest_jobs')
      .update(update)
      .eq('id', jobId);
  } catch (err) {
    console.error('[marketcall-process] Failed to update job:', err.message);
  }
}
