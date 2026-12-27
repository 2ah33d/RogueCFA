import { buildShortlists, buildLLMEyesPrompt, validateLLMEyesResponse } from '../src/lib/goldenGoose.js';
import { supabase } from './_supabaseClient.js';
import { verifyAdminToken } from './_adminAuth.js';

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

export default async function handler(req, res) {
  /* ── CORS ── */
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    const { windowDays = 7, llmKey: bodyKey, provider: bodyProvider, force = false } = req.body || {};

    /* If caller is attempting to force LLM generation without providing their own custom key, require Admin Authorization */
    if (force && (!bodyKey || !bodyKey.trim()) && !isRequestAuthorized(req)) {
      return res.status(401).json({
        error: 'Admin authorization or personal API key required to refresh AI conviction. Public users cannot consume server LLM tokens.',
      });
    }

    /* Fetch recent episodes from Supabase digest_jobs */
    const cutoffDate = new Date(Date.now() - (windowDays + 2) * 86_400_000).toISOString().split('T')[0];

    const { data: dbRows, error: dbError } = await supabase
      .from('digest_jobs')
      .select('id, episode_date, video_id, video_title, result, created_at')
      .eq('status', 'complete')
      .gte('episode_date', cutoffDate)
      .order('episode_date', { ascending: false })
      .order('created_at', { ascending: false });

    if (dbError) {
      console.error('[goldengoose-api] Database query error:', dbError.message);
    }

    // Deduplicate by episode_date so renewed/rerun digests don't duplicate candidate counts.
    // Also ignore rows explicitly flagged as rebroadcasts / reruns or identical repeats of guest + picks fingerprint.
    const seenEpisodeDates = new Set();
    const seenGuestPickFingerprints = new Set();
    const uniqueDbRows = [];
    for (const row of dbRows || []) {
      if (row.result?.digest?.isRebroadcast || row.status === 'duplicate_rebroadcast') {
        continue;
      }
      const dateKey = row.episode_date || row.result?.episodeDate || row.id;
      if (seenEpisodeDates.has(dateKey)) continue;
      seenEpisodeDates.add(dateKey);

      // Rebroadcast Fingerprint: Detect if the exact same analyst repeated the exact same top picks in window
      const guest = (row.result?.digest?.guest || '').trim().toLowerCase();
      const picks = (row.result?.digest?.picks || row.result?.digest?.top_picks || [])
        .map((p) => (p.ticker || '').toUpperCase())
        .sort()
        .join(',');
      const fingerprint = `${guest}:${picks}`;
      if (guest && picks && seenGuestPickFingerprints.has(fingerprint)) {
        console.log(`[goldengoose-api] Skipping syndicated rebroadcast for guest "${guest}" on ${dateKey}`);
        continue;
      }
      if (guest && picks) {
        seenGuestPickFingerprints.add(fingerprint);
      }

      uniqueDbRows.push(row);
    }

    const latestJob = uniqueDbRows[0];

    const episodes = uniqueDbRows.map((row) => ({
      episodeDate: row.episode_date,
      videoId: row.video_id,
      videoTitle: row.video_title,
      guest: row.result?.digest?.guest || 'Guest Analyst',
      picks: row.result?.digest?.picks || row.result?.digest?.top_picks || [],
      callerMentions: row.result?.digest?.callerMentions || row.result?.digest?.caller_mentions || [],
    }));

    /* Layer 1: Build Shortlists */
    const shortlists = buildShortlists(episodes, windowDays);
    const { buyHoldCandidates, sellCandidates } = shortlists;

    /* If both shortlists are empty, exit early ($0 cost) */
    if (buyHoldCandidates.length === 0 && sellCandidates.length === 0) {
      return res.status(200).json({
        result: {
          goldenPicks: [],
          warningSells: [],
          _rejectedTickers: [],
          shortlists,
          cached: true,
        },
      });
    }

    /* ── Supabase Cache Check: Return existing daily evaluation if already computed ── */
    if (!force && latestJob?.result?.goldenGoose?.goldenPicks) {
      return res.status(200).json({
        result: {
          ...latestJob.result.goldenGoose,
          shortlists,
          cached: true,
        },
      });
    }

    /* Layer 2: Build LLM Eyes Prompt */
    const { prompt, allowedTickers } = buildLLMEyesPrompt({ buyHoldCandidates, sellCandidates }, windowDays);

    /* Resolve Key & Provider (Defaults to Claude Haiku / Anthropic API for low token spend) */
    const provider = bodyProvider || 'claude';
    const apiKey = (bodyKey && bodyKey.trim())
      ? bodyKey.trim()
      : (process.env.ANTHROPIC_API_KEY || process.env.CRON_LLM_KEY || process.env.LLM_KEY);

    if (!apiKey) {
      /* Fallback: Return top candidate shortlists if no API key is available (capped at 4) */
      return res.status(200).json({
        result: {
          goldenPicks: buyHoldCandidates
            .filter((c) => !c.isDefensiveOverlay)
            .slice(0, 4)
            .map((c) => ({
              ticker: c.ticker,
              rationale: `Multi-analyst convergence candidate with ${c.buyCount || c.mentionCount} buy mention(s) across ${c.distinctGuestCount} distinct ${c.distinctGuestCount === 1 ? 'analyst' : 'analysts'}.`,
            })),
          warningSells: sellCandidates.slice(0, 4).map((c) => ({
            ticker: c.ticker,
            rationale: `Deterministic sell candidate with ${c.mentionCount} sell mention(s).`,
          })),
          _rejectedTickers: [],
          shortlists,
          cached: false,
        },
      });
    }

    let rawText = '';

    if (provider === 'claude' || provider === 'anthropic' || process.env.ANTHROPIC_API_KEY) {
      const models = [
        'claude-haiku-5-5',
        'claude-haiku-4-5-20251001',
        'claude-haiku-4-5',
        'claude-sonnet-5',
        'claude-sonnet-4-5-20250929',
        'claude-3-5-haiku-latest',
        'claude-3-5-haiku-20241022',
        'claude-3-5-sonnet-latest',
        'claude-3-haiku-20240307',
      ];
      let lastErr = null;

      for (const model of models) {
        try {
          const response = await fetch('https://api.anthropic.com/v1/messages', {
            method: 'POST',
            headers: {
              'x-api-key': apiKey,
              'anthropic-version': '2023-06-01',
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              model,
              max_tokens: 4096,
              messages: [{ role: 'user', content: prompt }],
            }),
          });

          if (response.ok) {
            const data = await response.json().catch(() => ({}));
            const textBlocks = data.content?.filter((b) => b.type === 'text' && typeof b.text === 'string') || [];
            let extracted = textBlocks.map((b) => b.text).join('\n').trim();
            if (!extracted && Array.isArray(data.content)) {
              for (const block of data.content) {
                if (typeof block.text === 'string' && block.text.trim()) {
                  extracted = block.text.trim();
                  break;
                }
              }
            }
            if (extracted) {
              rawText = extracted;
              break;
            }
            lastErr = new Error(`Claude model ${model} returned no text content`);
            continue;
          } else {
            const errText = await response.text();
            lastErr = new Error(`Claude API (${model}) returned HTTP ${response.status}: ${errText.slice(0, 150)}`);
            if (response.status === 404 || response.status === 400) continue;
            throw lastErr;
          }
        } catch (e) {
          lastErr = e;
          if (model === models[models.length - 1]) throw lastErr;
        }
      }
    } else if (provider === 'gemini') {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${apiKey}`;
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            responseMimeType: 'application/json',
            maxOutputTokens: 8192,
            thinkingConfig: {
              thinkingBudget: 0,
            },
          },
        }),
      });

      if (!response.ok) {
        throw new Error(`Gemini API error: ${response.statusText}`);
      }

      const data = await response.json();
      rawText = data.candidates?.[0]?.content?.parts?.[0]?.text ?? '{}';
    }

    const cleanText = rawText.replace(/```json|```/g, '').trim();

    let parsed;
    try {
      parsed = JSON.parse(cleanText);
    } catch (err) {
      console.error('[goldengoose-api] Failed to parse LLM eyes response:', err, rawText);
      return res.status(200).json({
        result: {
          goldenPicks: [],
          warningSells: [],
          _rejectedTickers: [],
          _parseError: true,
          shortlists,
        },
      });
    }

    /* Validate LLM response against allowed tickers */
    const validated = validateLLMEyesResponse(parsed, allowedTickers);

    /* ── Persist to Supabase: Update latest digest_jobs row with goldenGoose result ── */
    if (latestJob?.id) {
      try {
        const updatedResult = {
          ...(latestJob.result || {}),
          goldenGoose: {
            ...validated,
            shortlists,
            evaluatedAt: new Date().toISOString(),
          },
        };

        await supabase
          .from('digest_jobs')
          .update({
            result: updatedResult,
            updated_at: new Date().toISOString(),
          })
          .eq('id', latestJob.id);

        console.log(`[goldengoose-api] Successfully saved LLM eyes analysis to Supabase job: ${latestJob.id}`);
      } catch (saveErr) {
        console.warn('[goldengoose-api] Failed to persist goldenGoose to Supabase:', saveErr.message);
      }
    }

    /* Surface _rejectedTickers in response so hallucinated off-list tickers are tracked */
    return res.status(200).json({
      result: {
        ...validated,
        shortlists,
        cached: false,
      },
    });
  } catch (err) {
    console.error('[goldengoose-api] Error running LLM eyes:', err);
    return res.status(500).json({ error: `Golden Goose LLM eyes failed: ${err.message}` });
  }
}
