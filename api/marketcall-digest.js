/* ════════════════════════════════════════════════════════════════
   /api/marketcall-digest.js
   Smart router: handles extension-provided transcripts inline,
   checks Supabase cache for today's digest, and returns a job ID
   for the client to kick off /api/marketcall-process independently.
   
   This route always responds in < 2s. No internal server-to-server
   fetch, no waitUntil — pure routing.
   ════════════════════════════════════════════════════════════════ */

import { supabase } from './_supabaseClient.js';
import { verifyAdminToken } from './_adminAuth.js';
import {
  createTimer,
  cleanRawTranscript,
  buildDigestPrompt,
  synthesizeCompleteDigest,
  callLLM,
  extractJSON,
  getLatestMarketCallDateStr,
  isWeekendDateStr,
  isBroadcastCurrentlyLiveET,
  findRecentMarketCallVideos,
  findMatchingYtVideo,
  parseDateFromTitle,
  resolveAnalystName,
  sanitizeAnalystName,
  sanitizeDigestResult,
  fetchBnnTopPicksAnalyst,
} from './_pipeline.js';

function isRequestAuthorized(req) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();
  const secretKey = process.env.API_SECRET || process.env.CRON_SECRET || process.env.ADMIN_PASSWORD;

  if (token && (token === secretKey || token === process.env.CRON_SECRET || token === process.env.ADMIN_PASSWORD)) {
    return true;
  }
  return verifyAdminToken(token);
}

export const config = { maxDuration: 60 };

/**
 * Generate a deterministic job ID for today's episode.
 * 10-minute windows for dedup: retries in the same window reuse the same job.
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
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const {
    youtubeKey: bodyYoutubeKey, llmKey: bodyLlmKey, provider: bodyProvider, groqKey: bodyGroqKey,
    /* Client-provided transcript (from Chrome extension) */
    transcript: clientTranscript,
    videoId: clientVideoId,
    videoTitle: clientVideoTitle,
    episodeDate: clientEpisodeDate,
  } = req.body || {};

  const youtubeKey = bodyYoutubeKey || process.env.CRON_YOUTUBE_KEY || process.env.VITE_YOUTUBE_KEY || process.env.YOUTUBE_KEY || '';
  const groqKey = bodyGroqKey || process.env.CRON_GROQ_KEY || process.env.GROQ_API_KEY || process.env.VITE_GROQ_KEY || process.env.GROQ_KEY || '';

  let provider, llmKey;
  if (bodyLlmKey && bodyLlmKey.trim()) {
    llmKey = bodyLlmKey.trim();
    provider = bodyProvider || 'claude';
  } else {
    provider = process.env.CRON_LLM_PROVIDER || process.env.LLM_PROVIDER || 'claude';
    llmKey = provider === 'groq'
      ? (process.env.CRON_GROQ_KEY || process.env.GROQ_API_KEY || process.env.CRON_LLM_KEY || process.env.LLM_KEY)
      : (process.env.ANTHROPIC_API_KEY || process.env.CRON_LLM_KEY || process.env.LLM_KEY || process.env.GEMINI_API_KEY || '');
  }

  try {
    /* ══════════════════════════════════════════
       Fast path A: Client-provided transcript
       (Chrome extension extracted it from the user's browser)
       — runs inline, typically < 15s (just one LLM call)
       ══════════════════════════════════════════ */
    if (clientTranscript && clientTranscript.length >= 200) {
      if (!llmKey || !provider) {
        return res.status(400).json({
          error: 'LLM key and provider are required to synthesize transcript.',
        });
      }
      const timer = createTimer();
      const cleanedTranscript = cleanRawTranscript(clientTranscript);
      if (cleanedTranscript.length < 200) {
        return res.status(200).json({
          error: 'no_transcript',
          message: 'The transcript provided by the extension was too short after cleaning. Try a different episode.',
        });
      }

      let digest = await synthesizeCompleteDigest({
        provider,
        llmKey,
        transcript: cleanedTranscript,
        videoTitle: clientVideoTitle || '',
        timer,
      });
      const llmUsage = digest?.usage || null;

      if (!digest || !digest.guest) {
        return res.status(422).json({
          error: 'LLM returned an unparseable digest. Try again.',
        });
      }

      /* Sanitize entities, tickers, and detect under-extraction */
      digest = sanitizeDigestResult(digest, cleanedTranscript);

      /* Sanitize analyst name against YouTube video title & phonetic mishearing dictionary */
      if (digest && digest.guest) {
        digest.guest = sanitizeAnalystName(digest.guest, clientVideoTitle || '');
      }

      /* Attach usage to digest so frontend can show real costs */
      if (llmUsage) {
        digest.usage = llmUsage;
      }

      return res.status(200).json({
        digest,
        videoId: clientVideoId || '',
        videoTitle: clientVideoTitle || '',
        episodeDate: clientEpisodeDate || '',
        generatedAt: new Date().toISOString(),
        source: 'extension',
      });
    }

    /* ══════════════════════════════════════════
       Fast path B: Check Supabase cache for target episode digest
       — returns in < 1s if a previous run already completed
       (Bypassed if user explicitly clicked 'Renew' with force: true)
       ══════════════════════════════════════════ */
    const { force, bypassCache } = req.body || {};
    const isAuth = isRequestAuthorized(req);
    const effectiveForce = isAuth && Boolean(force || bypassCache);

    const rawDate = req.body?.episodeDate || clientEpisodeDate;
    const targetDateStr = (rawDate && /^\d{4}-\d{2}-\d{2}$/.test(rawDate))
      ? rawDate
      : getLatestMarketCallDateStr();

    if (isWeekendDateStr(targetDateStr)) {
      return res.status(200).json({
        error: 'no_episode',
        message: `BNN Bloomberg Market Call only airs Monday through Friday (12:00 PM – 1:00 PM ET). No broadcast aired on weekend date ${targetDateStr}.`,
      });
    }

    if (!effectiveForce) {
      try {
        const { data: cached } = await supabase
          .from('digest_jobs')
          .select('id, status, result, error_message, video_id, video_title')
          .eq('episode_date', targetDateStr)
          .eq('status', 'complete')
          .order('updated_at', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (cached && cached.result) {
          /* 1. Date Sanitization: If cached row has a video whose date contradicts targetDateStr, strip it */
          const currentVTitle = cached.result.videoTitle || cached.video_title || '';
          const parsedVDate = parseDateFromTitle(currentVTitle);
          let sanitizedMismatch = false;
          if (parsedVDate && parsedVDate !== targetDateStr) {
            console.warn(`[marketcall-digest] Detected cross-episode video mismatch for ${targetDateStr} (video was for ${parsedVDate}). Stripping video.`);
            cached.result.videoId = '';
            cached.result.videoTitle = `BNN Bloomberg Market Call (Live Audio Capture - ${targetDateStr})`;
            cached.result.youtubePending = true;
            sanitizedMismatch = true;
          }

          /* 2. Backfill YouTube videoId & analyst name if missing / pending */
          const effectiveYtKey = youtubeKey || process.env.CRON_YOUTUBE_KEY || process.env.YOUTUBE_API_KEY || '';
          const isPending = !cached.result.videoId || cached.result.youtubePending;

          if (isPending) {
            try {
              let candidateVideos = [];
              if (effectiveYtKey) {
                candidateVideos = (await findRecentMarketCallVideos(effectiveYtKey)) || [];
              }
              if (candidateVideos.length === 0) {
                const { discoverMarketCallVideos } = await import('./_youtubeFetcher.js');
                candidateVideos = (await discoverMarketCallVideos(targetDateStr, effectiveYtKey)) || [];
              }
              const matchingYtVid = findMatchingYtVideo(candidateVideos, targetDateStr);
              if (matchingYtVid && matchingYtVid.videoId) {
                cached.result.videoId = matchingYtVid.videoId;
                cached.result.videoTitle = matchingYtVid.videoTitle || cached.result.videoTitle;
                cached.result.youtubePending = false;

                if (cached.result.digest && cached.result.digest.guest) {
                  if (cached.result.digest.nameConfidence === 'audio_only' || !cached.result.digest.nameConfidence) {
                    const resolved = resolveAnalystName(
                      cached.result.digest.guest,
                      matchingYtVid.videoTitle,
                      matchingYtVid.description,
                      '',
                      targetDateStr
                    );
                    if (resolved.confidence === 'verified_youtube') {
                      cached.result.digest.guest = resolved.name;
                      cached.result.digest.nameConfidence = resolved.confidence;
                      cached.result.digest.nameDisclaimer = null;
                    }
                  }
                }

                /* Persist updated result & video_id to Supabase */
                supabase
                  .from('digest_jobs')
                  .update({
                    video_id: matchingYtVid.videoId,
                    video_title: matchingYtVid.videoTitle,
                    result: cached.result,
                    updated_at: new Date().toISOString(),
                  })
                  .eq('id', cached.id)
                  .then(({ error }) => {
                    if (error) console.warn('[marketcall-digest] Failed to persist YouTube backfill:', error.message);
                  });
              } else if (sanitizedMismatch) {
                /* Persist the stripped videoId to database so it stays clean */
                supabase
                  .from('digest_jobs')
                  .update({
                    video_id: '',
                    video_title: cached.result.videoTitle,
                    result: cached.result,
                    updated_at: new Date().toISOString(),
                  })
                  .eq('id', cached.id)
                  .catch(() => {});
              }
            } catch (backfillErr) {
              console.warn('[marketcall-digest] YouTube backfill check failed:', backfillErr.message);
            }
          }

          /* 3. Re-reconcile analyst name against authoritative BNN broadcast page / database if currently audio_only */
          if (cached.result && cached.result.digest && (cached.result.digest.nameConfidence === 'audio_only' || !cached.result.digest.nameConfidence)) {
            try {
              const bnnGuest = await fetchBnnTopPicksAnalyst(targetDateStr);
              const resolved = resolveAnalystName(
                cached.result.digest.guest,
                cached.result.videoTitle || '',
                '',
                bnnGuest,
                targetDateStr,
                cached.result.digest.firm || ''
              );
              if (resolved.name && (resolved.name !== cached.result.digest.guest || (resolved.confidence !== 'audio_only' && cached.result.digest.nameConfidence === 'audio_only'))) {
                const oldName = cached.result.digest.guest;
                cached.result.digest.guest = resolved.name;
                cached.result.digest.nameConfidence = resolved.confidence;
                cached.result.digest.nameDisclaimer = resolved.disclaimer;
                if (Array.isArray(cached.result.digest._warnings)) {
                  cached.result.digest._warnings = cached.result.digest._warnings.filter((w) => !w.includes('spelling may vary'));
                }

                /* Persist updated analyst name to Supabase */
                supabase
                  .from('digest_jobs')
                  .update({
                    result: cached.result,
                    updated_at: new Date().toISOString(),
                  })
                  .eq('id', cached.id)
                  .then(({ error }) => {
                    if (error) console.warn('[marketcall-digest] Failed to persist analyst name upgrade:', error.message);
                  });

                /* Re-assign track record picks to authoritative analyst name */
                if (oldName && oldName !== resolved.name) {
                  supabase
                    .from('analyst_track_record')
                    .update({ analyst_name: resolved.name })
                    .eq('analyst_name', oldName)
                    .eq('pick_publish_date', targetDateStr)
                    .then(({ error }) => {
                      if (error) console.warn('[marketcall-digest] Failed to migrate track record picks to resolved analyst:', error.message);
                    });
                }
              }
            } catch (reconErr) {
              console.warn('[marketcall-digest] Analyst re-reconciliation check failed:', reconErr.message);
            }
          }

          return res.status(200).json(cached.result);
        }
      } catch (cacheErr) {
        console.warn('[marketcall-digest] Cache check failed:', cacheErr.message);
      }
    }

    if (isBroadcastCurrentlyLiveET(targetDateStr)) {
      return res.status(200).json({
        error: 'no_transcript',
        message: `Today's BNN Market Call broadcast (${targetDateStr}) is currently airing live (12:00 PM – 1:00 PM ET). Live audio capture and AI digest synthesis will complete automatically around 1:00 PM ET.`,
      });
    }

    const latestValidBroadcastDate = getLatestMarketCallDateStr();
    if (targetDateStr > latestValidBroadcastDate) {
      return res.status(200).json({
        error: 'no_episode',
        message: `Market Call episode for ${targetDateStr} has not finished airing yet. Broadcasts air Mon–Fri from 12:00 PM to 1:00 PM ET (9:00 AM – 10:00 AM PT).`,
      });
    }

    if (effectiveForce) {
      /* Force refresh / Renew: delete error and stale processing jobs for targetDateStr so pipeline runs fresh while preserving completed live captures */
      try {
        await supabase
          .from('digest_jobs')
          .delete()
          .eq('episode_date', targetDateStr)
          .in('status', ['error', 'processing']);
      } catch {
        /* ignore */
      }
    }

    /* Public visitors are strictly view-only: prevent unauthorized pipeline job creation */
    if (!isAuth) {
      return res.status(200).json({
        status: 'not_published',
        message: `No broadcast digest has been published for ${targetDateStr} yet. Pipeline processing is restricted to administrators.`,
      });
    }

    /* ══════════════════════════════════════════
       Standard path: Create job row and return jobId.
       The CLIENT will fire /api/marketcall-process separately.
       No server-to-server fetch, no waitUntil.
       ══════════════════════════════════════════ */
    if (!youtubeKey && (!groqKey || !groqKey.startsWith('gsk_'))) {
      return res.status(400).json({
        error: 'YouTube API key or Groq API key is required. Add one in Settings, or use the Chrome extension to provide transcripts directly.',
      });
    }

    const jobId = effectiveForce ? `renew-${targetDateStr}-${Date.now()}` : generateJobId(targetDateStr);

    /* Check if there's already an active job for targetDateStr (skip if force refresh) */
    if (!effectiveForce) {
      try {
        const { data: existingJob } = await supabase
          .from('digest_jobs')
          .select('id, status, error_message, created_at')
          .eq('episode_date', targetDateStr)
          .in('status', ['processing', 'complete'])
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (existingJob) {
          if (existingJob.status === 'complete') {
            return res.status(200).json({ status: 'complete', jobId: existingJob.id });
          }
          /* If processing, check for staleness */
          const jobAge = Date.now() - new Date(existingJob.created_at).getTime();
          if (jobAge > 5 * 60 * 1000) {
            console.warn(`[marketcall-digest] Stale job ${existingJob.id} — marking as error`);
            await supabase
              .from('digest_jobs')
              .update({ status: 'error', error_message: 'Job timed out', updated_at: new Date().toISOString() })
              .eq('id', existingJob.id);
            /* Fall through to create fresh job */
          } else {
            /* Active job — tell client to poll it AND kick off process (idempotent) */
            return res.status(200).json({
              status: 'processing',
              jobId: existingJob.id,
              message: 'Digest is being generated.',
            });
          }
        }
      } catch {
        /* proceed */
      }
    }

    /* Create fresh job row */
    try {
      await supabase
        .from('digest_jobs')
        .upsert({
          id: jobId,
          episode_date: targetDateStr,
          status: 'processing',
          result: null,
          error_message: null,
          is_debug: false,
          updated_at: new Date().toISOString(),
        }, { onConflict: 'id' });
    } catch (dbErr) {
      console.warn('[marketcall-digest] Failed to create job row:', dbErr.message);
    }

    /* Return immediately — client will fire /api/marketcall-process */
    return res.status(200).json({
      status: 'processing',
      jobId,
      message: 'Job created. Starting processing...',
    });

  } catch (error) {
    console.error('MarketCall digest error:', error);
    return res.status(500).json({
      error: `Digest generation failed: ${error.message}`,
    });
  }
}
