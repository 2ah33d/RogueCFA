/* ════════════════════════════════════════════════════════════════
   Date Utilities (Weekend Guard for BNN MarketCall broadcasts)
   ════════════════════════════════════════════════════════════════ */

/**
 * Returns latest weekday date string (YYYY-MM-DD).
 * MarketCall only airs Mon-Fri. If invoked on Sat/Sun, resolves to Friday.
 */
export function getLatestMarketCallDateStr(d = new Date()) {
  /* Enforce North American Eastern timezone (America/Toronto where BNN airs) */
  const options = { timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false };
  const formatter = new Intl.DateTimeFormat('en-CA', options);
  const parts = formatter.formatToParts(d);
  const getPart = (type) => parts.find(p => p.type === type)?.value;
  
  const year = parseInt(getPart('year'), 10);
  const month = parseInt(getPart('month'), 10);
  const day = parseInt(getPart('day'), 10);
  const hour = parseInt(getPart('hour'), 10);

  const dateObj = new Date(Date.UTC(year, month - 1, day));
  
  /* BNN Market Call airs live Mon-Fri from 12:00 PM to 1:00 PM ET (9:00 AM - 10:00 AM PT).
     Before 1:00 PM ET (hour < 13) on any day, today's show has either not started or is still airing live on TV
     (Modal live audio capture finishes at ~1:00:50 PM ET) -> latest completed broadcast is previous trading day! */
  if (hour < 13) {
    dateObj.setUTCDate(dateObj.getUTCDate() - 1);
  }

  const dayOfWeek = dateObj.getUTCDay();
  if (dayOfWeek === 6) { // Saturday -> Friday
    dateObj.setUTCDate(dateObj.getUTCDate() - 1);
  } else if (dayOfWeek === 0) { // Sunday -> Friday
    dateObj.setUTCDate(dateObj.getUTCDate() - 2);
  }
  return dateObj.toISOString().split('T')[0];
}

/**
 * Checks whether a YYYY-MM-DD date string falls on a weekend (Saturday or Sunday).
 */
export function isWeekendDateStr(dateStr) {
  if (!dateStr || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const d = new Date(`${dateStr}T12:00:00Z`);
  const day = d.getUTCDay();
  return day === 0 || day === 6;
}

/**
 * Checks if today's live Market Call broadcast (12:00 PM - 1:00 PM ET) is currently airing live right now.
 */
export function isBroadcastCurrentlyLiveET(targetDateStr, d = new Date()) {
  const options = { timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false };
  const parts = new Intl.DateTimeFormat('en-CA', options).formatToParts(d);
  const getPart = (type) => parts.find(p => p.type === type)?.value;
  const todayEt = `${getPart('year')}-${getPart('month')}-${getPart('day')}`;
  const hour = parseInt(getPart('hour'), 10);
  if (targetDateStr && targetDateStr !== todayEt) return false;
  return !isWeekendDateStr(todayEt) && hour === 12;
}

/**
 * Returns current calendar date and wall-clock hour/minute in America/Toronto (ET).
 * Used by /api/ingest so mid-broadcast (12:28 PM ET) and 12:59 PM ET webhooks preserve today's date.
 */
export function getCurrentTorontoDateInfo(d = new Date()) {
  const options = { timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false };
  const parts = new Intl.DateTimeFormat('en-CA', options).formatToParts(d);
  const getPart = (type) => parts.find((p) => p.type === type)?.value;
  return {
    todayEtStr: `${getPart('year')}-${getPart('month')}-${getPart('day')}`,
    hour: parseInt(getPart('hour'), 10),
    minute: parseInt(getPart('minute'), 10),
  };
}

/* ════════════════════════════════════════════════════════════════
   Timing instrumentation
   ════════════════════════════════════════════════════════════════ */

/**
 * Creates a timing tracker that logs stage durations to console.
 * Usage:
 *   const timer = createTimer();
 *   timer.start('MP3 download');
 *   ... await work ...
 *   timer.end('MP3 download');   // logs: [TIMING] MP3 download: 12345ms
 *   const report = timer.report(); // returns { stages: [...], totalMs }
 */
export function createTimer(onProgress) {
  const stages = [];
  const active = new Map();
  const t0 = Date.now();

  return {
    start(label) {
      active.set(label, Date.now());
      if (onProgress) onProgress(label);
    },
    end(label) {
      const started = active.get(label);
      if (started !== undefined) {
        const ms = Date.now() - started;
        stages.push({ label, ms });
        active.delete(label);
        console.log(`[TIMING] ${label}: ${ms}ms`);
      }
    },
    report() {
      return { stages, totalMs: Date.now() - t0 };
    },
  };
}

/* ════════════════════════════════════════════════════════════════
   HTML entity decoding
   ════════════════════════════════════════════════════════════════ */

export function decodeHTMLEntities(str) {
  if (!str) return '';
  return str
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#([0-9]+);/g, (_, dec) => String.fromCharCode(dec));
}

/* ════════════════════════════════════════════════════════════════
   YouTube video discovery (DEPRECATED - Legacy Fallback)
   ════════════════════════════════════════════════════════════════ */

const BNN_CHANNEL_ID = 'UC5aNPmKYwbudeNngDMTY3lw';

const YOUTUBE_BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

/**
 * @deprecated [LEGACY YOUTUBE FALLBACK]
 * Primary capture is now handled via Modal Live Stream Capture (modal_app/live_capture.py).
 */
export async function findRecentMarketCallVideos(youtubeKey, timer) {
  timer?.start('YouTube video search');
  const candidateMap = new Map();

  const isMarketCallVideo = (t) => {
    if (!t) return false;
    const title = t.toLowerCase();
    return title.includes('market call') ||
           title.includes('marketcall') ||
           title.includes('market outlook') ||
           title.includes('market-outlook') ||
           title.includes('top picks') ||
           title.includes('past picks');
  };

  /* Strategy 1: Check BNN Bloomberg's Uploads playlist directly (UU... instead of UC...). */
  try {
    const uploadsPlaylistId = BNN_CHANNEL_ID.replace(/^UC/, 'UU');
    const playlistUrl = new URL('https://www.googleapis.com/youtube/v3/playlistItems');
    playlistUrl.searchParams.set('part', 'snippet');
    playlistUrl.searchParams.set('playlistId', uploadsPlaylistId);
    playlistUrl.searchParams.set('maxResults', '25');
    playlistUrl.searchParams.set('key', youtubeKey);

    const res = await fetch(playlistUrl.toString(), { signal: AbortSignal.timeout(8000) });
    if (res.ok) {
      const data = await res.json();
      const items = data.items || [];
      for (const item of items) {
        const rawTitle = decodeHTMLEntities(item.snippet?.title || '');
        const desc = decodeHTMLEntities(item.snippet?.description || '');
        if (isMarketCallVideo(rawTitle)) {
          const videoId = item.snippet?.resourceId?.videoId;
          if (videoId && !candidateMap.has(videoId)) {
            const extractedDate = parseDateFromTitle(rawTitle);
            candidateMap.set(videoId, {
              videoId,
              videoTitle: rawTitle,
              episodeDate: extractedDate || '',
              publishDate: extractedDate || '',
              description: desc,
            });
          }
        }
      }
    } else if (res.status === 403 || res.status === 401) {
      const errBody = await res.json().catch(() => ({}));
      throw new Error(`YouTube API key rejected: ${errBody.error?.message || res.statusText}`);
    }
  } catch (err) {
    if (err.message && err.message.includes('rejected')) throw err;
    console.warn('Uploads playlist lookup failed, trying search fallback:', err.message);
  }

  /* Strategy 2: Global YouTube search ordered by date (no channelId filter to bypass channel lag). */
  if (candidateMap.size < 5) {
    const searchUrl = new URL('https://www.googleapis.com/youtube/v3/search');
    searchUrl.searchParams.set('part', 'snippet');
    searchUrl.searchParams.set('q', 'BNN Bloomberg Market Call');
    searchUrl.searchParams.set('type', 'video');
    searchUrl.searchParams.set('order', 'date');
    searchUrl.searchParams.set('maxResults', '25');
    searchUrl.searchParams.set('key', youtubeKey);

    const searchRes = await fetch(searchUrl.toString(), { signal: AbortSignal.timeout(10000) });
    if (!searchRes.ok) {
      const errBody = await searchRes.json().catch(() => ({}));
      const detail = errBody.error?.message || searchRes.statusText;
      if (searchRes.status === 403 || searchRes.status === 401) {
        if (candidateMap.size === 0) throw new Error(`YouTube API key rejected: ${detail}`);
      } else {
        if (candidateMap.size === 0) throw new Error(`YouTube search failed: ${detail}`);
      }
    } else {
      const searchData = await searchRes.json();
      const videos = searchData.items || [];
      for (const v of videos) {
        const rawTitle = decodeHTMLEntities(v.snippet?.title || '');
        const desc = decodeHTMLEntities(v.snippet?.description || '');
        const channel = (v.snippet?.channelTitle || '').toLowerCase();
        const isBnnOrRelevant = channel.includes('bnn') || channel.includes('bloomberg') || isMarketCallVideo(rawTitle);
        if (isBnnOrRelevant && isMarketCallVideo(rawTitle)) {
          const videoId = v.id?.videoId;
          if (videoId && !candidateMap.has(videoId)) {
            const extractedDate = parseDateFromTitle(rawTitle);
            candidateMap.set(videoId, {
              videoId,
              videoTitle: rawTitle,
              episodeDate: extractedDate || '',
              publishDate: extractedDate || '',
              description: desc,
            });
          }
        }
      }
    }
  }

  timer?.end('YouTube video search');
  return Array.from(candidateMap.values()).slice(0, 8);
}

/**
 * Extract YYYY-MM-DD date string from video or article title (e.g., "Sept. 11, 2026" → "2026-09-11").
 * Supports ISO (2026-10-15), numeric slash (10/15/2026), full month with year, and month+day without year.
 */
export function parseDateFromTitle(title, referenceYear = null) {
  if (!title || typeof title !== 'string') return null;

  // 1. ISO format (YYYY-MM-DD)
  const isoMatch = title.match(/\b(202[0-9])-(0[1-9]|1[0-2])-([0-3][0-9])\b/);
  if (isoMatch) {
    return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
  }

  // 2. Numeric slash/dash format (MM/DD/YYYY or M/D/YYYY)
  const slashMatch = title.match(/\b(0?[1-9]|1[0-2])[\/\-](0?[1-9]|[12][0-9]|3[01])[\/\-](202[0-9])\b/);
  if (slashMatch) {
    const month = slashMatch[1].padStart(2, '0');
    const day = slashMatch[2].padStart(2, '0');
    const year = slashMatch[3];
    return `${year}-${month}-${day}`;
  }

  const monthMap = {
    january: '01', february: '02', march: '03', april: '04', may: '05', june: '06',
    july: '07', august: '08', september: '09', october: '10', november: '11', december: '12',
    jan: '01', feb: '02', mar: '03', apr: '04', jun: '06', jul: '07', aug: '08', sept: '09', sep: '09', oct: '10', nov: '11', dec: '12',
  };

  const monthNames = 'january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec';

  // 3. Month Day, Year (e.g., "October 15, 2026", "Oct. 15th, 2026")
  const mDayYear = new RegExp(`(${monthNames})\\.?\\s+([0-9]{1,2})(?:st|nd|rd|th)?,?\\s+([0-9]{4})`, 'i');
  const match1 = title.match(mDayYear);
  if (match1) {
    const mStr = match1[1].toLowerCase();
    const month = monthMap[mStr] || '01';
    const day = match1[2].padStart(2, '0');
    const year = match1[3];
    return `${year}-${month}-${day}`;
  }

  // 4. Day Month Year (e.g. "15th of October, 2026", "15 October 2026")
  const dMonthYear = new RegExp(`([0-9]{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${monthNames})\\.?\\s+([0-9]{4})`, 'i');
  const match2 = title.match(dMonthYear);
  if (match2) {
    const day = match2[1].padStart(2, '0');
    const mStr = match2[2].toLowerCase();
    const month = monthMap[mStr] || '01';
    const year = match2[3];
    return `${year}-${month}-${day}`;
  }

  // 5. Month Day without Year (e.g., "Market Call for Thursday, October 15", "Market Call: Oct 15")
  const mDayNoYear = new RegExp(`(?:market\\s+call[\\s\\-:]+)?(?:for\\s+)?(?:monday|tuesday|wednesday|thursday|friday)?,?\\s*(${monthNames})\\.?\\s+([0-9]{1,2})(?:st|nd|rd|th)?\\b`, 'i');
  const match3 = title.match(mDayNoYear);
  if (match3) {
    const mStr = match3[1].toLowerCase();
    const month = monthMap[mStr] || '01';
    const day = match3[2].padStart(2, '0');
    const year = referenceYear ? String(referenceYear) : String(new Date().getUTCFullYear());
    return `${year}-${month}-${day}`;
  }

  return null;
}

/**
 * Extract broadcast date mentioned verbally by host in the transcript introduction.
 * BNN Market Call hosts announce the show date at the top of the hour:
 * e.g., "Welcome to Market Call for Tuesday, October 6th, 2026", "Today is October 6th".
 */
export function extractDateFromTranscript(transcriptText, referenceYear = null) {
  if (!transcriptText || typeof transcriptText !== 'string') return null;

  // Inspect the first 4,000 characters where host greeting occurs
  const intro = transcriptText.slice(0, 4000);

  const monthMap = {
    january: '01', february: '02', march: '03', april: '04', may: '05', june: '06',
    july: '07', august: '08', september: '09', october: '10', november: '11', december: '12',
    jan: '01', feb: '02', mar: '03', apr: '04', jun: '06', jul: '07', aug: '08', sept: '09', sep: '09', oct: '10', nov: '11', dec: '12',
  };

  const monthNames = 'january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec';

  // Pattern 1: Explicit month, day, and year (e.g. "October 6th, 2026", "October 6 2026")
  const pWithYear = new RegExp(
    `(?:welcome\\s+to\\s+market\\s+call|today\\s+is|it['’]s|broadcast(?:ing)?\\s+on|show\\s+for|on\\s+this|welcome\\s+back)?\\s*(?:monday|tuesday|wednesday|thursday|friday)?,?\\s*(${monthNames})\\.?\\s+(?:the\\s+)?([0-9]{1,2})(?:st|nd|rd|th)?,?\\s+([0-9]{4})`,
    'i'
  );
  const m1 = intro.match(pWithYear);
  if (m1) {
    const mStr = m1[1].toLowerCase();
    const month = monthMap[mStr] || '01';
    const day = m1[2].padStart(2, '0');
    const year = m1[3];
    return `${year}-${month}-${day}`;
  }

  // Pattern 2: Contextual greeting without year (e.g. "Welcome to Market Call for Tuesday, October 6th", "Today is Tuesday, October 6th")
  const pIntroNoYear = new RegExp(
    `(?:welcome\\s+to\\s+market\\s+call(?:\\s+for|\\s+on)?|today\\s+is|it['’]s|on\\s+this|show\\s+for)\\s+(?:monday|tuesday|wednesday|thursday|friday)?,?\\s*(${monthNames})\\.?\\s+(?:the\\s+)?([0-9]{1,2})(?:st|nd|rd|th)?\\b`,
    'i'
  );
  const m2 = intro.match(pIntroNoYear);
  if (m2) {
    const mStr = m2[1].toLowerCase();
    const month = monthMap[mStr] || '01';
    const day = m2[2].padStart(2, '0');
    const year = referenceYear ? String(referenceYear) : String(new Date().getUTCFullYear());
    return `${year}-${month}-${day}`;
  }

  // Pattern 3: Day first with month and year (e.g. "6th of October, 2026")
  const pDayFirst = new RegExp(
    `([0-9]{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${monthNames})\\.?,?\\s+([0-9]{4})`,
    'i'
  );
  const m3 = intro.match(pDayFirst);
  if (m3) {
    const day = m3[1].padStart(2, '0');
    const mStr = m3[2].toLowerCase();
    const month = monthMap[mStr] || '01';
    const year = m3[3];
    return `${year}-${month}-${day}`;
  }

  return null;
}

/**
 * Detects whether the source broadcast content date matches the requested generation date.
 * If audio/transcript/title originates from a past day (e.g. Oct 6) while generation is requested
 * for a new day (e.g. Oct 12 holiday rerun), flags hasMismatch: true to abort corrupting the ledger.
 */
export function detectBroadcastDateMismatch(targetDateStr, { transcript = '', title = '', description = '', rssDate = '' } = {}) {
  if (!targetDateStr) return { hasMismatch: false, detectedDate: null, targetDate: targetDateStr };

  const refYear = targetDateStr.split('-')[0];

  const transcriptDate = extractDateFromTranscript(transcript, refYear);
  const titleDate = parseDateFromTitle(title);
  const descDate = parseDateFromTitle(description);
  const cleanRssDate = rssDate && /^\d{4}-\d{2}-\d{2}$/.test(rssDate) ? rssDate : null;

  const detectedDate = transcriptDate || titleDate || cleanRssDate || descDate;

  if (detectedDate && detectedDate !== targetDateStr) {
    const source = transcriptDate
      ? 'verbal transcript intro'
      : titleDate
        ? 'video/podcast title'
        : cleanRssDate
          ? 'RSS publication date'
          : 'description metadata';

    return {
      hasMismatch: true,
      detectedDate,
      targetDate: targetDateStr,
      source,
      reason: `Broadcast date mismatch detected: The source content is dated ${detectedDate} (via ${source}), which contradicts the requested generation date ${targetDateStr}. Refusing to stamp rerun broadcast as a live episode for ${targetDateStr}.`,
    };
  }

  return {
    hasMismatch: false,
    detectedDate: detectedDate || targetDateStr,
    targetDate: targetDateStr,
  };
}

/**
 * Normalizes candidate video items and finds the best matching YouTube video for targetDateStr.
 * Strictly verifies that the video title or description explicitly contains targetDateStr.
 * Never matches prior-day videos or loose upload timestamps.
 */
export function findMatchingYtVideo(candidateVideos, targetDateStr) {
  if (!Array.isArray(candidateVideos) || candidateVideos.length === 0 || !targetDateStr) return null;

  const refYear = targetDateStr.slice(0, 4);

  const normalized = candidateVideos.map((v) => {
    if (!v || !v.videoId) return null;
    const title = v.videoTitle || v.title || '';
    const extractedDate = parseDateFromTitle(title, refYear);
    const descDate = parseDateFromTitle(v.description || '', refYear);
    return {
      videoId: v.videoId,
      videoTitle: title,
      title: title,
      extractedDate: extractedDate || descDate,
      description: v.description || '',
    };
  }).filter(Boolean);

  if (normalized.length === 0) return null;

  /* Strict match: Video title or description date MUST explicitly equal targetDateStr */
  const exactMatch = normalized.find((v) => v.extractedDate && v.extractedDate === targetDateStr);
  if (exactMatch) return exactMatch;

  /* Strict: Never fall back to yesterday's video, loose publish timestamps, or newest video */
  return null;
}

/* ════════════════════════════════════════════════════════════════
   Transcript fetching — YouTube auto-captions
   ════════════════════════════════════════════════════════════════ */

/**
 * Extract a balanced JSON object from a string that may have trailing content.
 */
function extractBalancedJSON(str) {
  let depth = 0;
  let start = str.indexOf('{');
  if (start === -1) return str;

  for (let i = start; i < str.length; i++) {
    if (str[i] === '{') depth++;
    else if (str[i] === '}') {
      depth--;
      if (depth === 0) return str.slice(start, i + 1);
    }
  }
  return str;
}

export async function fetchTranscript(videoId) {

  /* Strategy B: YouTube Page HTML with GDPR CONSENT cookies */
  try {
    const pageUrl = `https://www.youtube.com/watch?v=${videoId}`;
    const pageRes = await fetch(pageUrl, {
      headers: YOUTUBE_BROWSER_HEADERS,
      signal: AbortSignal.timeout(8000),
    });

    if (pageRes.ok) {
      const html = await pageRes.text();
      const captionsMatch = html.match(/"captions":\s*(\{.*?"playerCaptionsTracklistRenderer".*?\})\s*,\s*"videoDetails"/s) ||
                            html.match(/"playerCaptionsTracklistRenderer":\s*(\{.*?\})/s);
      if (captionsMatch) {
        let captionsData;
        try {
          const jsonStr = extractBalancedJSON(captionsMatch[1]);
          captionsData = JSON.parse(jsonStr);
        } catch {
          /* ignore json parse error */
        }

        const trackList = captionsData?.playerCaptionsTracklistRenderer?.captionTracks || captionsData?.captionTracks;
        if (Array.isArray(trackList) && trackList.length > 0) {
          const asrTrack = trackList.find((t) => t.languageCode === 'en' && t.kind === 'asr');
          const enTrack = trackList.find((t) => t.languageCode === 'en');
          const track = asrTrack || enTrack || trackList[0];

          if (track?.baseUrl) {
            const captionUrl = track.baseUrl + '&fmt=json3';
            const captionRes = await fetch(captionUrl, {
              headers: YOUTUBE_BROWSER_HEADERS,
              signal: AbortSignal.timeout(8000),
            });
            if (captionRes.ok) {
              const captionData = await captionRes.json();
              const text = (captionData?.events || [])
                .filter((e) => e.segs)
                .map((e) => e.segs.map((s) => s.utf8 || '').join(''))
                .filter(Boolean)
                .join(' ');
              if (text.length >= 200) return text;
            }
          }
        }
      }
    }
  } catch (err) {
    console.warn('Primary transcript fetch failed, trying timedtext fallback:', err.message);
  }

  /* Strategy C: Direct YouTube timedtext endpoints with CONSENT cookies */
  return await fetchTimedText(videoId);
}

/**
 * Fallback: hit timedtext endpoints directly (checking both ASR and manual en tracks)
 */
async function fetchTimedText(videoId) {
  const fetchJson = async (url) => {
    const res = await fetch(url, {
      headers: YOUTUBE_BROWSER_HEADERS,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    if (data && data.events) {
      const text = data.events
        .filter((e) => e.segs)
        .map((e) => e.segs.map((s) => s.utf8 || '').join(''))
        .filter((t) => t.trim())
        .join(' ');
      if (text.length >= 200) return text;
    }
    throw new Error('Insufficient length');
  };

  const fetchXml = async (url) => {
    const res = await fetch(url, {
      headers: YOUTUBE_BROWSER_HEADERS,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const xmlText = await res.text();
    const textMatches = xmlText.match(/<text[^>]*>([\s\S]*?)<\/text>/gi);
    if (textMatches) {
      const text = textMatches
        .map((m) => m.replace(/<[^>]+>/g, '').trim())
        .filter(Boolean)
        .join(' ');
      if (text.length >= 200) return text;
    }
    throw new Error('Insufficient length');
  };

  try {
    return await Promise.any([
      fetchJson(`https://www.youtube.com/api/timedtext?v=${videoId}&lang=en&kind=asr&fmt=json3`),
      fetchJson(`https://www.youtube.com/api/timedtext?v=${videoId}&lang=en&fmt=json3`),
      fetchXml(`https://www.youtube.com/api/timedtext?v=${videoId}&lang=en&kind=asr`),
      fetchXml(`https://www.youtube.com/api/timedtext?v=${videoId}&lang=en`)
    ]);
  } catch {
    return '';
  }
}

/* ════════════════════════════════════════════════════════════════
   Groq Multi-Model Whisper Engine & M4A Dual-Part Splitter
   
   Groq Free Tier (on_demand) enforces 1,800 audio-seconds/hour (ASPH)
   independently per Whisper model:
     - Model A: whisper-large-v3-turbo (1,800 ASPH / 7,200 ASPD)
     - Model B: whisper-large-v3       (1,800 ASPH / 7,200 ASPD)
   (Note: distil-whisper-large-v3-en was sunset by Groq and returns 404.)
   Routing Part 1 -> whisper-large-v3-turbo and Part 2 -> whisper-large-v3
   with each part capped <= 1,560s (240s+ safety margin below 1,800s) gives
   3,600s/hr instant capacity with automatic cross-model failover.
   ════════════════════════════════════════════════════════════════ */

export const ACTIVE_GROQ_WHISPER_MODELS = [
  'whisper-large-v3-turbo',
  'whisper-large-v3',
];

export const GROQ_SAFE_PART_MAX_SECONDS = 1560; // 26.0 mins (240s safety margin below 1,800s ASPH limit)

/**
 * Transcribes a single audio buffer via Groq Whisper with automatic cross-model
 * failover between whisper-large-v3-turbo and whisper-large-v3 on 400/404/413/429/5xx.
 */
export async function transcribeAudioChunkWithGroq(
  audioBuffer,
  filename,
  mimeType,
  groqKey,
  preferredModel = 'whisper-large-v3-turbo',
  timeoutMs = 110000
) {
  if (!groqKey || !groqKey.startsWith('gsk_')) {
    return { text: '', modelUsed: null, error: 'Missing valid Groq API key (gsk_...)' };
  }

  const alternateModel = preferredModel === 'whisper-large-v3-turbo'
    ? 'whisper-large-v3'
    : 'whisper-large-v3-turbo';
  const modelOrder = [preferredModel, alternateModel];
  const errors = [];

  for (const modelId of modelOrder) {
    try {
      const formData = new FormData();
      formData.append('file', new Blob([audioBuffer], { type: mimeType }), filename);
      formData.append('model', modelId);
      formData.append('response_format', 'json');

      const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${groqKey}` },
        body: formData,
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (res.ok) {
        const data = await res.json().catch(() => null);
        const text = (data?.text || '').trim();
        if (text.length > 0) {
          return { text, modelUsed: modelId, error: null };
        }
        errors.push(`${modelId}: empty transcription payload`);
      } else {
        const errText = await res.text().catch(() => res.statusText);
        console.warn(`[Groq Whisper] ${modelId} returned HTTP ${res.status} for ${filename}: ${errText.slice(0, 260)}`);
        errors.push(`${modelId} HTTP ${res.status}: ${errText.slice(0, 240)}`);
        if (![400, 404, 413, 429, 500, 502, 503, 504].includes(res.status)) {
          break;
        }
      }
    } catch (err) {
      console.warn(`[Groq Whisper] ${modelId} fetch exception for ${filename}: ${err.message}`);
      errors.push(`${modelId} exception: ${err.message}`);
    }
  }

  return { text: '', modelUsed: null, error: errors.join(' | ') };
}

/**
 * Pure-JS MP4 (.m4a AAC-LC) -> Dual ADTS (.aac) splitter for Vercel Serverless (zero native binaries).
 * Guarantees every chunk sent to Groq is strictly <= maxPartSeconds (1,560s = 240s safety margin under 1,800s).
 */
export function splitM4aBufferToAdtsParts(arrayBuffer, maxPartSeconds = GROQ_SAFE_PART_MAX_SECONDS) {
  const buf = Buffer.from(arrayBuffer);
  const findBoxes = (start, end) => {
    const boxes = [];
    let pos = start;
    while (pos + 8 <= end) {
      let size = buf.readUInt32BE(pos);
      const type = buf.toString('ascii', pos + 4, pos + 8);
      let headerSize = 8;
      if (size === 1) {
        if (pos + 16 > end) break;
        size = Number(buf.readBigUInt64BE(pos + 8));
        headerSize = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < headerSize || pos + size > end) break;
      boxes.push({ type, start: pos, dataStart: pos + headerSize, end: pos + size, size });
      pos += size;
    }
    return boxes;
  };
  const findPath = (boxPath) => {
    let cs = 0;
    let ce = buf.length;
    let found = null;
    for (const name of boxPath) {
      found = findBoxes(cs, ce).find((b) => b.type === name);
      if (!found) return null;
      cs = found.dataStart;
      ce = found.end;
    }
    return found;
  };

  const mdhd = findPath(['moov', 'trak', 'mdia', 'mdhd']);
  const stsz = findPath(['moov', 'trak', 'mdia', 'minf', 'stbl', 'stsz']);
  const stsc = findPath(['moov', 'trak', 'mdia', 'minf', 'stbl', 'stsc']);
  const stco = findPath(['moov', 'trak', 'mdia', 'minf', 'stbl', 'stco']);
  const co64 = !stco ? findPath(['moov', 'trak', 'mdia', 'minf', 'stbl', 'co64']) : null;
  if (!mdhd || !stsz || !stsc || (!stco && !co64)) {
    return null;
  }

  const mdhdVer = buf[mdhd.dataStart];
  const sampleRate = mdhdVer === 1
    ? buf.readUInt32BE(mdhd.dataStart + 20)
    : buf.readUInt32BE(mdhd.dataStart + 12);
  const durationUnits = mdhdVer === 1
    ? Number(buf.readBigUInt64BE(mdhd.dataStart + 24))
    : buf.readUInt32BE(mdhd.dataStart + 16);
  if (!sampleRate || sampleRate <= 0) return null;
  const totalSeconds = durationUnits / sampleRate;

  // Already safely under Groq's 1,800s ASPH ceiling with >= 180s safety margin
  if (totalSeconds <= 1620) {
    return [{
      buffer: arrayBuffer,
      durationSec: Number(totalSeconds.toFixed(1)),
      mimeType: 'audio/mp4',
      ext: 'm4a',
    }];
  }

  let channels = 1;
  const stsd = findPath(['moov', 'trak', 'mdia', 'minf', 'stbl', 'stsd']);
  if (stsd && stsd.end - stsd.dataStart >= 36) {
    const ch = buf.readUInt16BE(stsd.dataStart + 8 + 24);
    if (ch >= 1 && ch <= 2) channels = ch;
  }

  const FREQ_INDEX_MAP = {
    96000: 0, 88200: 1, 64000: 2, 48000: 3, 44100: 4, 32000: 5,
    24000: 6, 22050: 7, 16000: 8, 12000: 9, 11025: 10, 8000: 11,
  };
  const freqIdx = FREQ_INDEX_MAP[sampleRate] ?? 4;

  const fixedSize = buf.readUInt32BE(stsz.dataStart + 4);
  const sampleCount = buf.readUInt32BE(stsz.dataStart + 8);
  const sampleSizes = new Uint32Array(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    sampleSizes[i] = fixedSize || buf.readUInt32BE(stsz.dataStart + 12 + i * 4);
  }

  const stscCount = buf.readUInt32BE(stsc.dataStart + 4);
  const stscEntries = [];
  for (let i = 0; i < stscCount; i++) {
    const b = stsc.dataStart + 8 + i * 12;
    stscEntries.push({
      firstChunk: buf.readUInt32BE(b),
      samplesPerChunk: buf.readUInt32BE(b + 4),
    });
  }

  const chunkOffsets = [];
  if (stco) {
    const count = buf.readUInt32BE(stco.dataStart + 4);
    for (let i = 0; i < count; i++) chunkOffsets.push(buf.readUInt32BE(stco.dataStart + 8 + i * 4));
  } else {
    const count = buf.readUInt32BE(co64.dataStart + 4);
    for (let i = 0; i < count; i++) chunkOffsets.push(Number(buf.readBigUInt64BE(co64.dataStart + 8 + i * 8)));
  }

  const sampleOffsets = new Float64Array(sampleCount);
  let mappedCount = 0;
  for (let cIdx = 0; cIdx < chunkOffsets.length && mappedCount < sampleCount; cIdx++) {
    const chunkNum = cIdx + 1;
    let spc = stscEntries[0].samplesPerChunk;
    for (let e = 0; e < stscEntries.length; e++) {
      if (stscEntries[e].firstChunk <= chunkNum) spc = stscEntries[e].samplesPerChunk;
      else break;
    }
    let off = chunkOffsets[cIdx];
    for (let s = 0; s < spc && mappedCount < sampleCount; s++) {
      sampleOffsets[mappedCount] = off;
      off += sampleSizes[mappedCount];
      mappedCount++;
    }
  }

  const framesPerSec = sampleRate / 1024;
  const buildAdtsSlice = (startSec, endSec) => {
    const iStart = Math.max(0, Math.floor(startSec * framesPerSec));
    const iEnd = Math.min(mappedCount, Math.ceil(endSec * framesPerSec));
    let totalBytes = 0;
    for (let i = iStart; i < iEnd; i++) totalBytes += 7 + sampleSizes[i];
    const out = Buffer.allocUnsafe(totalBytes);
    let writePos = 0;
    const profile = 1; // AAC-LC
    for (let i = iStart; i < iEnd; i++) {
      const rawLen = sampleSizes[i];
      const frameLen = rawLen + 7;
      const srcOff = sampleOffsets[i];
      if (srcOff + rawLen > buf.length) break;
      out[writePos] = 0xFF;
      out[writePos + 1] = 0xF1;
      out[writePos + 2] = ((profile & 0x03) << 6) | ((freqIdx & 0x0F) << 2) | ((channels >> 2) & 0x01);
      out[writePos + 3] = ((channels & 0x03) << 6) | ((frameLen >> 11) & 0x03);
      out[writePos + 4] = (frameLen >> 3) & 0xFF;
      out[writePos + 5] = ((frameLen & 0x07) << 5) | 0x1F;
      out[writePos + 6] = 0xFC;
      buf.copy(out, writePos + 7, srcOff, srcOff + rawLen);
      writePos += frameLen;
    }
    return {
      buffer: out.buffer.slice(out.byteOffset, out.byteOffset + writePos),
      durationSec: Number(((iEnd - iStart) / framesPerSec).toFixed(1)),
      mimeType: 'audio/mp4',
      ext: 'm4a',
    };
  };

  // Trim pre-noon (55s) and post-12:58:30 (115s) TV commercials; any mid-hour gap falls inside the 12:28-12:32 commercial break
  const trimStart = totalSeconds > 3400 ? 55 : 0;
  const trimEnd = totalSeconds > 3400 ? Math.max(trimStart + 120, totalSeconds - 115) : totalSeconds;
  const p1End = Math.min(trimStart + maxPartSeconds, (trimStart + trimEnd) / 2);
  const p2Start = Math.max(p1End - 2, trimEnd - maxPartSeconds);

  return [
    buildAdtsSlice(trimStart, p1End),
    buildAdtsSlice(p2Start, trimEnd),
  ];
}

/* ════════════════════════════════════════════════════════════════
   RSS Podcast Fallback + Groq Whisper ASR (Architecture A)
   ════════════════════════════════════════════════════════════════ */

export async function fetchRssPodcastFallback(groqKey = '', timer, targetDate = null) {
  const rssUrls = [
    'https://www.omnycontent.com/d/playlist/4809bc8a-e41a-405c-93da-a8cf011df2f4/fcfd42e4-d5c6-4b4a-8c62-ae32016f1b9a/4ecaf48c-23a4-4f5e-84b3-ae3201711923/podcast.rss',
  ];

  const targetDateStr = targetDate || getLatestMarketCallDateStr();

  for (const url of rssUrls) {
    try {
      timer?.start('RSS feed fetch');
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
        signal: AbortSignal.timeout(8000),
      });
      const xml = await res.text();
      timer?.end('RSS feed fetch');
      const items = xml.match(/<item>([\s\S]*?)<\/item>/gi) || [];

      const isOmny = url.includes('omnycontent.com');
      for (const itemXml of items) {
        if (isOmny || itemXml.toLowerCase().includes('market call') || itemXml.toLowerCase().includes('marketcall')) {
          /* Extract pubDate and title from RSS item */
          const titleMatch = itemXml.match(/<title>([\s\S]*?)<\/title>/i);
          const pubDateMatch = itemXml.match(/<pubDate>([\s\S]*?)<\/pubDate>/i);
          const rssItemTitle = titleMatch ? decodeHTMLEntities(titleMatch[1].replace(/<!\[CDATA\[|\]\]>/g, '').trim()) : '';
          let rssItemDate = '';
          if (pubDateMatch && pubDateMatch[1]) {
            const parsedD = new Date(pubDateMatch[1].trim());
            if (!isNaN(parsedD.getTime())) {
              rssItemDate = parsedD.toISOString().split('T')[0];
            }
          }

          /* Extract explicit episode date from title e.g. "(Dec. 14, 2026)" -> "2026-12-14" */
          const titleDateStr = parseDateFromTitle(rssItemTitle) || '';

          /* Enforce strict date check: if title explicitly states a date, NEVER let a late-night UTC pubDate override it! */
          const matchesTarget = titleDateStr
            ? titleDateStr === targetDateStr
            : ((rssItemDate && rssItemDate === targetDateStr) || rssItemTitle.includes(targetDateStr));
          if (!matchesTarget) {
            continue;
          }
          rssItemDate = titleDateStr || rssItemDate || targetDateStr;

          /* If groqKey is present, attempt Whisper audio transcription across dual Whisper models */
          if (groqKey && groqKey.startsWith('gsk_')) {
            const mp3Match = itemXml.match(/https?:\/\/[^"'\s<>]+\.mp3[^"'\s<>]*/i);
            if (mp3Match) {
              try {
                let mp3Url = mp3Match[0]
                  .replace(/&amp;/g, '&')
                  .replace(/&lt;/g, '<')
                  .replace(/&gt;/g, '>');
                if (mp3Url.includes('dts.podtrac.com/redirect.mp3/')) {
                  const unwrapped = mp3Url.split('dts.podtrac.com/redirect.mp3/')[1];
                  if (unwrapped) {
                    mp3Url = unwrapped.startsWith('http') ? unwrapped : `https://${unwrapped}`;
                  }
                }

                timer?.start('MP3 download');
                const audioRes = await fetch(mp3Url, {
                  headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
                  redirect: 'follow',
                  signal: AbortSignal.timeout(120000),
                });
                if (!audioRes.ok) {
                  timer?.end('MP3 download');
                  return { text: '', groqDiagnostic: `BNN Bloomberg audio stream returned HTTP ${audioRes.status}` };
                }
                const audioBuffer = await audioRes.arrayBuffer();
                timer?.end('MP3 download');
                console.log(`[TIMING] MP3 size: ${(audioBuffer.byteLength / 1024 / 1024).toFixed(1)}MB`);

                /* Nullify Xing/Info VBR header in the first 512KB so byte-sliced chunks never hang Groq's FFmpeg */
                const HEADER_SCAN_BYTES = Math.min(524288, audioBuffer.byteLength);
                const headerRegion = new Uint8Array(audioBuffer, 0, HEADER_SCAN_BYTES);
                const markers = [
                  [0x58, 0x69, 0x6E, 0x67], /* "Xing" */
                  [0x49, 0x6E, 0x66, 0x6F], /* "Info" */
                ];
                for (const marker of markers) {
                  for (let i = 0; i < headerRegion.length - 3; i++) {
                    if (headerRegion[i] === marker[0] && headerRegion[i+1] === marker[1] &&
                        headerRegion[i+2] === marker[2] && headerRegion[i+3] === marker[3]) {
                      headerRegion[i] = 0; headerRegion[i+1] = 0;
                      headerRegion[i+2] = 0; headerRegion[i+3] = 0;
                    }
                  }
                }

                /*
                 * Always split >14MB (~20+ min) podcast MP3s into EXACTLY 2 equal halves (up to 24.5MB each,
                 * safely under Groq's 25MB upload limit) so a 43-46MB (~2,780s) BNN episode yields
                 * 2 chunks of ~1,390s each (NOT 3 chunks of ~926s, which would put 2 chunks = 1,852s
                 * onto the same model and breach Groq's 1,800s/hr ASPH cap!).
                 * Half 1 -> whisper-large-v3-turbo (~1,390s < 1,800s)
                 * Half 2 -> whisper-large-v3       (~1,390s < 1,800s)
                 */
                const MAX_CHUNK_BYTES = Math.floor(24.5 * 1024 * 1024);
                const numChunks = audioBuffer.byteLength > 14 * 1024 * 1024
                  ? Math.max(2, Math.ceil(audioBuffer.byteLength / MAX_CHUNK_BYTES))
                  : 1;
                const chunkSize = Math.ceil(audioBuffer.byteLength / numChunks);
                const chunks = [];
                for (let offset = 0; offset < audioBuffer.byteLength; offset += chunkSize) {
                  chunks.push(audioBuffer.slice(offset, Math.min(offset + chunkSize, audioBuffer.byteLength)));
                }
                console.log(`[TIMING] RSS MP3 split into ${chunks.length} balanced chunks (${(audioBuffer.byteLength / 1024 / 1024).toFixed(1)}MB total)`);

                timer?.start('Whisper transcription');
                const results = await Promise.all(
                  chunks.map((buf, idx) => {
                    const preferred = ACTIVE_GROQ_WHISPER_MODELS[idx % ACTIVE_GROQ_WHISPER_MODELS.length];
                    return transcribeAudioChunkWithGroq(buf, `marketcall_part${idx + 1}.mp3`, 'audio/mpeg', groqKey, preferred, 120000);
                  })
                );
                timer?.end('Whisper transcription');

                const failedChunk = results.find((r) => r.error && (!r.text || r.text.length < 100));
                if (failedChunk && results.some((r) => !r.text)) {
                  return { text: '', groqDiagnostic: failedChunk.error };
                }

                const combinedText = results.map((r) => r.text).filter(Boolean).join('\n\n');
                if (combinedText.length >= 200) {
                  return { text: combinedText, rssItemDate, rssItemTitle, groqDiagnostic: null };
                }
                return { text: '', groqDiagnostic: 'Groq API returned an empty audio transcription payload.' };
              } catch (asrErr) {
                const isTimeout = asrErr.name === 'TimeoutError' || asrErr.message?.toLowerCase().includes('timeout') || asrErr.message?.toLowerCase().includes('aborted');
                return {
                  text: '',
                  groqDiagnostic: isTimeout
                    ? 'Downloading and transcribing the complete MP3 file exceeded Vercel\'s serverless execution timeout.'
                    : `Groq MP3 transcription exception: ${asrErr.message}`,
                };
              }
            }
          }

          /* Text-based RSS description fallback */
          const contentMatches = itemXml.match(/<(?:content:encoded|description)[^>]*>([\s\S]*?)<\/(?:content:encoded|description)>/gi);
          if (contentMatches) {
            const text = contentMatches
              .map((m) => m.replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/gi, ' ').trim())
              .filter((t) => t.length > 50)
              .join(' ');
            if (text.length >= 100) {
              return { text, groqDiagnostic: null };
            }
          }
        }
      }
    } catch (rssErr) {
      if (groqKey && groqKey.startsWith('gsk_')) {
        return { text: '', groqDiagnostic: `RSS/MP3 fetch exception: ${rssErr.message}` };
      }
    }
  }

  return null;
}

/**
 * Primary Live Audio Engine:
 * 1. Reuses mid-broadcast pre-transcribed Part 1 (`part1Text` cached at ~12:28:40 PM ET in `audio-{date}`) if present.
 * 2. Downloads `marketcall-{date}-part1.m4a` and/or `marketcall-{date}-part2.m4a` (< 1,560s each, 240s+ safety margin)
 *    and routes Part 1 -> `whisper-large-v3-turbo` and Part 2 -> `whisper-large-v3` concurrently.
 * 3. For legacy single-file 1-hour `marketcall-{date}.m4a` archives (> 1,620s), splits in-memory via pure-JS
 *    `splitM4aBufferToAdtsParts` into two <= 1,560s ADTS AAC streams and transcribes across both Whisper models.
 */
export async function fetchSupabaseStorageAudioFallback(groqKey = '', timer, targetDate = null) {
  const targetDateStr = targetDate || getLatestMarketCallDateStr();
  const part1Filename = `marketcall-${targetDateStr}-part1.m4a`;
  const part2Filename = `marketcall-${targetDateStr}-part2.m4a`;
  const fullFilename = `marketcall-${targetDateStr}.m4a`;
  const audioJobId = `audio-${targetDateStr}`;

  try {
    const { supabase } = await import('./_supabaseClient.js');

    if (!groqKey || !groqKey.startsWith('gsk_')) {
      return { text: '', groqDiagnostic: 'Groq API key required for transcription of stored live capture audio.' };
    }

    /* 1. Check `audio-DATE` row for mid-broadcast cached part1Text / part2Text */
    let cachedAudioRow = null;
    try {
      const { data: rowData } = await supabase
        .from('digest_jobs')
        .select('id, status, result')
        .eq('id', audioJobId)
        .maybeSingle();
      cachedAudioRow = rowData?.result || null;
    } catch {
      /* ignore cache read error */
    }

    let part1Text = (cachedAudioRow?.part1Text && cachedAudioRow.part1Text.length >= 100) ? cachedAudioRow.part1Text : '';
    let part2Text = (cachedAudioRow?.part2Text && cachedAudioRow.part2Text.length >= 100) ? cachedAudioRow.part2Text : '';

    if (part1Text && part2Text) {
      const stitched = `${part1Text}\n\n${part2Text}`.trim();
      console.log(`[Supabase Storage Audio] Reusing cached Part 1 + Part 2 transcripts for ${targetDateStr} (${stitched.length} chars)`);
      return {
        text: stitched,
        rssItemTitle: `BNN Bloomberg Market Call (Live Stream Capture - ${targetDateStr})`,
        rssItemDate: targetDateStr,
      };
    }

    /* 2. Fast Path: Dual-part files (`-part1.m4a` & `-part2.m4a`) created by Modal parallel live capture */
    const [p1Download, p2Download] = await Promise.all([
      part1Text
        ? Promise.resolve({ data: null, skippedBecauseCached: true })
        : supabase.storage.from('marketcall-audio').download(part1Filename),
      part2Text
        ? Promise.resolve({ data: null, skippedBecauseCached: true })
        : supabase.storage.from('marketcall-audio').download(part2Filename),
    ]);

    const hasPart1Source = Boolean(part1Text || p1Download?.data);
    const hasPart2Source = Boolean(part2Text || p2Download?.data);

    if (hasPart1Source && hasPart2Source) {
      timer?.start('Groq Whisper Dual-Model Live Audio Transcription');
      const tasks = [];

      if (!part1Text && p1Download?.data) {
        tasks.push(
          p1Download.data.arrayBuffer().then((buf) =>
            transcribeAudioChunkWithGroq(buf, part1Filename, 'audio/mp4', groqKey, 'whisper-large-v3-turbo')
              .then((res) => ({ part: 1, ...res }))
          )
        );
      } else {
        console.log(`[Supabase Storage Audio] Part 1 already transcribed mid-broadcast (${part1Text.length} chars) — skipping Part 1 Whisper call!`);
      }

      if (!part2Text && p2Download?.data) {
        tasks.push(
          p2Download.data.arrayBuffer().then((buf) =>
            transcribeAudioChunkWithGroq(buf, part2Filename, 'audio/mp4', groqKey, 'whisper-large-v3')
              .then((res) => ({ part: 2, ...res }))
          )
        );
      }

      const txResults = await Promise.all(tasks);
      timer?.end('Groq Whisper Dual-Model Live Audio Transcription');

      const errors = [];
      for (const r of txResults) {
        if (r.part === 1) {
          if (r.text) part1Text = r.text;
          else if (r.error) errors.push(`Part 1: ${r.error}`);
        } else if (r.part === 2) {
          if (r.text) part2Text = r.text;
          else if (r.error) errors.push(`Part 2: ${r.error}`);
        }
      }

      /* Persist partial/full part transcripts immediately so completed halves are never re-billed on retry */
      if (part1Text || part2Text) {
        try {
          await supabase.from('digest_jobs').upsert({
            id: audioJobId,
            episode_date: targetDateStr,
            status: (part1Text && part2Text) ? 'audio_transcribed' : 'part1_transcribed',
            result: {
              ...(cachedAudioRow || {}),
              episodeDate: targetDateStr,
              part1Text: part1Text || cachedAudioRow?.part1Text || '',
              part2Text: part2Text || cachedAudioRow?.part2Text || '',
              ...((part1Text && part2Text) ? { rawText: `${part1Text}\n\n${part2Text}` } : {}),
            },
            updated_at: new Date().toISOString(),
          }, { onConflict: 'id' });
        } catch {
          /* non-fatal */
        }
      }

      if (part1Text && part2Text) {
        const combined = `${part1Text}\n\n${part2Text}`.trim();
        console.log(`[Supabase Storage Audio] Dual-model transcription complete for ${targetDateStr} (${combined.length} chars)`);
        return {
          text: combined,
          rssItemTitle: `BNN Bloomberg Market Call (Live Stream Capture - ${targetDateStr})`,
          rssItemDate: targetDateStr,
        };
      }

      if (errors.length > 0) {
        return { text: '', groqDiagnostic: `Groq Whisper dual-part error: ${errors.join(' ; ')}` };
      }
    }

    /* 3. Legacy Single-File Archive Fallback (`marketcall-YYYY-MM-DD.m4a`) with Pure-JS ADTS Dual Split */
    const { data: fileData, error: downloadErr } = await supabase
      .storage
      .from('marketcall-audio')
      .download(fullFilename);

    if (downloadErr || !fileData) {
      console.log(`[Supabase Storage Fallback] No stored live audio found for ${fullFilename}: ${downloadErr?.message || 'File not found'}`);
      return null;
    }

    const audioBuffer = await fileData.arrayBuffer();
    const sizeMb = (audioBuffer.byteLength / 1024 / 1024).toFixed(1);
    const adtsParts = splitM4aBufferToAdtsParts(audioBuffer, GROQ_SAFE_PART_MAX_SECONDS);

    if (!adtsParts || adtsParts.length === 0) {
      return { text: '', groqDiagnostic: `Unable to parse M4A sample table for ${fullFilename} (${sizeMb} MB).` };
    }

    console.log(
      `[Supabase Storage Fallback] Split ${fullFilename} (${sizeMb} MB) into ${adtsParts.length} Groq-safe chunk(s): ` +
      adtsParts.map((p, i) => `part${i + 1}=${p.durationSec}s`).join(', ')
    );

    timer?.start('Groq Whisper Split Archive Transcription');
    const splitResults = await Promise.all(
      adtsParts.map((partObj, idx) => {
        if (idx === 0 && part1Text) return Promise.resolve({ text: part1Text, error: null });
        if (idx === 1 && part2Text) return Promise.resolve({ text: part2Text, error: null });
        const model = ACTIVE_GROQ_WHISPER_MODELS[idx % ACTIVE_GROQ_WHISPER_MODELS.length];
        const chunkName = `marketcall-${targetDateStr}-p${idx + 1}.${partObj.ext}`;
        return transcribeAudioChunkWithGroq(partObj.buffer, chunkName, partObj.mimeType, groqKey, model);
      })
    );
    timer?.end('Groq Whisper Split Archive Transcription');

    if (splitResults[0]?.text) part1Text = splitResults[0].text;
    if (splitResults[1]?.text) part2Text = splitResults[1].text;

    /* Save partial progress even if one half hit a rate limit */
    if (part1Text || part2Text) {
      try {
        await supabase.from('digest_jobs').upsert({
          id: audioJobId,
          episode_date: targetDateStr,
          status: (adtsParts.length === 1 ? Boolean(part1Text) : Boolean(part1Text && part2Text))
            ? 'audio_transcribed'
            : 'part1_transcribed',
          result: {
            ...(cachedAudioRow || {}),
            episodeDate: targetDateStr,
            part1Text,
            part2Text,
          },
          updated_at: new Date().toISOString(),
        }, { onConflict: 'id' });
      } catch {
        /* non-fatal */
      }
    }

    const missingHalfErr = splitResults.find((r) => !r.text && r.error);
    if (missingHalfErr) {
      return { text: '', groqDiagnostic: `Groq Whisper split-archive error: ${missingHalfErr.error}` };
    }

    const combinedText = splitResults.map((r) => r.text).filter(Boolean).join('\n\n').trim();
    if (combinedText.length >= 200) {
      console.log(`[Supabase Storage Fallback] Successfully transcribed split live archive for ${targetDateStr} (${combinedText.length} chars)`);
      return {
        text: combinedText,
        rssItemTitle: `BNN Bloomberg Market Call (Live Stream Capture - ${targetDateStr})`,
        rssItemDate: targetDateStr,
      };
    }
  } catch (err) {
    console.warn(`[Supabase Storage Fallback] Error fetching/transcribing stored audio for ${targetDateStr}:`, err.message);
  }

  return null;
}

/* ════════════════════════════════════════════════════════════════
   Transcript cleaning
   ════════════════════════════════════════════════════════════════ */

export function cleanRawTranscript(rawText) {
  return rawText
    .replace(/\[music\]/gi, '')
    .replace(/\[applause\]/gi, '')
    .replace(/\[laughter\]/gi, '')
    .replace(/\[inaudible\]/gi, '')
    .replace(/\[silence\]/gi, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\n+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/* ════════════════════════════════════════════════════════════════
   YouTube Analyst Name Extraction & Phonetic Overrides
   ════════════════════════════════════════════════════════════════ */

export const PHONETIC_ANALYST_OVERRIDES = {
  'julien nono-wamden': 'Julien Nono-Womdim',
  'julian nono-wamden': 'Julien Nono-Womdim',
  'julien nono wamden': 'Julien Nono-Womdim',
  'julian nono wamden': 'Julien Nono-Womdim',
  'julien nono-womden': 'Julien Nono-Womdim',
  'julian nono': 'Julien Nono-Womdim',
  'julien nono': 'Julien Nono-Womdim',
  'julian klymochko': 'Julian Klymochko',
  'julien klymochko': 'Julian Klymochko',
  'ryan madden': 'Brian Madden',
  'brian madden': 'Brian Madden',
};

/**
 * Computes Levenshtein distance between two strings (case-insensitive).
 */
export function levenshteinDistance(a, b) {
  if (a === b) return 0;
  if (!a) return b ? b.length : 0;
  if (!b) return a.length;

  const s1 = a.toLowerCase().trim();
  const s2 = b.toLowerCase().trim();
  if (s1 === s2) return 0;

  const m = s1.length;
  const n = s2.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));

  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,       // deletion
        dp[i][j - 1] + 1,       // insertion
        dp[i - 1][j - 1] + cost // substitution
      );
    }
  }
  return dp[m][n];
}

/**
 * Normalized string similarity score [0.0 - 1.0].
 */
export function nameSimilarity(a, b) {
  if (!a && !b) return 1.0;
  if (!a || !b) return 0.0;
  const dist = levenshteinDistance(a, b);
  const maxLen = Math.max(a.trim().length, b.trim().length);
  return maxLen === 0 ? 1.0 : 1 - dist / maxLen;
}

/**
 * Canonical registry of recurring BNN Bloomberg Market Call analysts with known affiliations.
 * Used for zero-cost in-memory fuzzy matching and disambiguation against audio speech mishearings.
 */
export const KNOWN_BNN_ANALYSTS = [
  { name: 'Brian Madden', firm: 'First Avenue Investment Counsel', aliases: ['Ryan Madden', 'Bryan Madden'] },
  { name: 'Kim Bolton', firm: 'Black Swan Dexteritas', aliases: ['Tim Bolton'] },
  { name: 'Bruce Campbell', firm: 'StoneCastle Investment Management', aliases: ['Bruce Gamble'] },
  { name: 'Christine Poole', firm: 'Create Value Wealth Management' },
  { name: 'Greg Newman', firm: 'Scotia Wealth Management' },
  { name: 'Stan Wong', firm: 'Scotia Wealth Management', aliases: ['Dan Wong'] },
  { name: 'David Burrows', firm: 'Barometer Capital Management' },
  { name: 'Ivana Delevska', firm: 'Spear Invest' },
  { name: 'Larry Berman', firm: 'ETF Capital Management' },
  { name: 'Julien Nono-Womdim', firm: 'TD Asset Management', aliases: ['Julien Nono-Wamden', 'Julian Nono-Wamden', 'Julian Nono'] },
  { name: 'Julian Klymochko', firm: 'Accelerate Financial Technologies', aliases: ['Julien Klymochko'] },
  { name: 'Andrew Pyle', firm: 'CIBC Wood Gundy' },
  { name: 'Keith Richards', firm: 'ValueTrend Wealth Management' },
  { name: 'Brooke Thackray', firm: 'Global X Investments' },
  { name: 'Darren Sissons', firm: 'Campbell, Lee & Ross' },
  { name: 'John Zechner', firm: 'J. Zechner Associates' },
  { name: 'Jason Del Vicario', firm: 'Hillside Wealth Management' },
  { name: 'Brian Acker', firm: 'Acker Finley' },
  { name: 'Barry Schwartz', firm: 'Baskin Wealth Management' },
  { name: 'Norman Levine', firm: 'Portfolio Management Corporation' },
  { name: 'Colin Cieszynski', firm: 'SIA Wealth Management' },
  { name: 'Martin Pelletier', firm: 'Wellington-Altus Private Counsel' },
  { name: 'Cameron Hurst', firm: 'Equium Capital Management' },
  { name: 'Ross Healy', firm: 'Strategic Analysis Corporation' },
  { name: 'Rob Lauzon', firm: 'Middlefield Capital' },
  { name: 'Peter Hodson', firm: '5i Research' },
  { name: 'Allan Small', firm: 'iA Private Wealth' },
  { name: 'David Driscoll', firm: 'Liberty International Investment Management' },
  { name: 'Robert McWhirter', firm: 'Selective Asset Management' },
  { name: 'Michael Sprung', firm: 'Sprung Investment Management' },
  { name: 'Stephen Takacsy', firm: 'Lester Asset Management' },
  { name: 'Bill Harris', firm: 'Avenue Investment Management' },
  { name: 'Lorne Steinberg', firm: 'Steinberg Wealth Management' },
  { name: 'John Stephenson', firm: 'Stephenson & Company Capital Management' },
  { name: 'James Telfser', firm: 'Aventine Management Group' },
  { name: 'David Baskin', firm: 'Baskin Wealth Management' },
  { name: 'Kevin O\'Leary', firm: 'O\'Shares Investments' },
  { name: 'Gord O\'Reilly', firm: 'Northland Wealth Management' },
  { name: 'Paul Gardner', firm: 'Avenue Investment Management' },
  { name: 'Benj Gallander', firm: 'Contra the Heard' },
  { name: 'Hap Sneddon', firm: 'CastleMoore Investment Consulting' },
  { name: 'Earl Davis', firm: 'BMO Global Asset Management' },
  { name: 'Craig Basinger', firm: 'Purpose Investments' },
  { name: 'Geoff Castle', firm: 'PenderFund Capital Management' },
  { name: 'Michael O\'Brien', firm: 'TD Asset Management' },
  { name: 'Les Stelmach', firm: 'Franklin Templeton' },
  { name: 'Ryan Bushell', firm: 'Newhaven Asset Management' },
  { name: 'Richard Orrell', firm: 'RN Croft Financial Group', aliases: ['Richard Arell', 'Richard Orrel'] },
  { name: 'Chris Blumas', firm: 'Raymond James', aliases: ['Chris Blumis'] },
];

/**
 * Automated Database & Phonetic Analyst Disambiguation Engine.
 * Dynamically resolves speech-to-text audio mishearings (e.g. "Ryan Madden" -> "Brian Madden",
 * "Tim Bolton" -> "Kim Bolton", "Dan Wong" -> "Stan Wong") by matching against known BNN analysts.
 * 
 * Hierarchy:
 * 1. Explicit override alias dictionary
 * 2. Exact match (case-insensitive)
 * 3. Exact last name match + first name edit distance <= 1
 * 4. Firm name corroboration
 * 5. Full name Levenshtein distance <= 2 (minimum 8 chars)
 */
export function matchKnownAnalyst(heardName, heardFirm = '', extraDbAnalysts = []) {
  if (!heardName || typeof heardName !== 'string') {
    return { matched: false, name: heardName || '', confidence: 'unknown', distance: null };
  }

  const cleaned = heardName.trim();
  const lower = cleaned.toLowerCase();

  // 1. Explicit phonetic override check (backward compatibility)
  if (PHONETIC_ANALYST_OVERRIDES[lower]) {
    return {
      matched: true,
      name: PHONETIC_ANALYST_OVERRIDES[lower],
      confidence: 'phonetic_override',
      distance: 0,
      matchType: 'explicit_override',
    };
  }

  // Combine canonical directory with extra database analysts if provided
  const pool = [...KNOWN_BNN_ANALYSTS];
  if (Array.isArray(extraDbAnalysts)) {
    for (const extra of extraDbAnalysts) {
      const name = typeof extra === 'string' ? extra : extra?.name;
      const firm = typeof extra === 'object' ? extra?.firm : '';
      if (name && !pool.some((p) => p.name.toLowerCase() === name.toLowerCase())) {
        pool.push({ name, firm, aliases: [] });
      }
    }
  }

  // 2. Exact match
  const exact = pool.find((a) => a.name.toLowerCase() === lower);
  if (exact) {
    return {
      matched: true,
      name: exact.name,
      confidence: 'exact_database_match',
      distance: 0,
      firm: exact.firm,
    };
  }

  // 3. Known aliases check
  for (const analyst of pool) {
    if (analyst.aliases && analyst.aliases.some((alias) => alias.toLowerCase() === lower)) {
      return {
        matched: true,
        name: analyst.name,
        confidence: 'database_fuzzy_match',
        distance: 1,
        matchType: 'known_alias',
        firm: analyst.firm,
      };
    }
  }

  // Tokenize heard name
  const heardTokens = cleaned.split(/\s+/).filter(Boolean);
  const heardFirst = heardTokens[0] || '';
  const heardLast = heardTokens.slice(1).join(' ') || '';

  let bestMatch = null;
  let minDistance = 999;

  for (const analyst of pool) {
    const candidateName = analyst.name;
    const candTokens = candidateName.split(/\s+/).filter(Boolean);
    const candFirst = candTokens[0] || '';
    const candLast = candTokens.slice(1).join(' ') || '';

    const fullDist = levenshteinDistance(cleaned, candidateName);

    // Rule A: Last name exact match + first name edit distance <= 1
    // (e.g., "Ryan Madden" vs "Brian Madden", "Tim Bolton" vs "Kim Bolton", "Dan Wong" vs "Stan Wong")
    const lastMatches = heardLast.toLowerCase() === candLast.toLowerCase() && heardLast.length >= 3;
    const firstDist = levenshteinDistance(heardFirst, candFirst);

    if (lastMatches && firstDist <= 2) {
      return {
        matched: true,
        name: candidateName,
        confidence: 'database_fuzzy_match',
        distance: firstDist,
        matchType: 'last_name_and_phonetic_first',
        firm: analyst.firm,
      };
    }

    // Rule B: Firm name corroboration
    if (heardFirm && analyst.firm) {
      const hFirmLower = heardFirm.toLowerCase().replace(/[\.,\-]/g, '');
      const aFirmLower = analyst.firm.toLowerCase().replace(/[\.,\-]/g, '');
      const firmMatches = hFirmLower.includes(aFirmLower) || aFirmLower.includes(hFirmLower) ||
        (hFirmLower.includes('first avenue') && aFirmLower.includes('first avenue')) ||
        (hFirmLower.includes('black swan') && aFirmLower.includes('black swan')) ||
        (hFirmLower.includes('stonecastle') && aFirmLower.includes('stonecastle')) ||
        (hFirmLower.includes('croft') && aFirmLower.includes('croft'));

      if (firmMatches && (lastMatches || firstDist <= 2 || fullDist <= 3)) {
        return {
          matched: true,
          name: candidateName,
          confidence: 'database_fuzzy_match',
          distance: fullDist,
          matchType: 'firm_corroborated_match',
          firm: analyst.firm,
        };
      }
    }

    // Rule C: Full name edit distance <= 2 for names of sufficient length (length >= 8)
    if (cleaned.length >= 8 && fullDist <= 2 && fullDist < minDistance) {
      minDistance = fullDist;
      bestMatch = {
        matched: true,
        name: candidateName,
        confidence: 'database_fuzzy_match',
        distance: fullDist,
        matchType: 'levenshtein_distance',
        firm: analyst.firm,
      };
    }
  }

  if (bestMatch) {
    return bestMatch;
  }

  return {
    matched: false,
    name: cleaned,
    confidence: 'audio_only',
    distance: minDistance < 999 ? minDistance : null,
  };
}

/**
 * Extracts official guest analyst name directly from YouTube video title & description.
 * Overrides phonetic audio Whisper transcription mishearings.
 */
export function extractAnalystFromYouTubeTitle(videoTitle, description = '') {
  if (!videoTitle || typeof videoTitle !== 'string') return null;

  const cleanTitle = decodeHTMLEntities(videoTitle).trim();

  // Pattern 0: "Jamie Murrays’ Market Outlook: ..." or "Keith Richards' Market Outlook: ..." or "Christine Poole's Top Picks"
  const p0 = cleanTitle.match(/^([A-Z][a-z]+(?:\s+[A-Z][a-z\-]+)+)(?:['’]s?|['’])\s+(?:Market\s+Outlook|Outlook|Top\s+Picks|Past\s+Picks|takes|shares|talks|discusses)/i);
  if (p0 && p0[1]) {
    let candidate = p0[1].trim();
    // Fix typo in plural possessive e.g. "Jamie Murrays’" -> "Jamie Murray"
    if (candidate.endsWith('s') && !['Chris', 'James', 'Denis', 'Charles', 'Curtis', 'Travis', 'Lucas', 'Thomas', 'Richards', 'Williams', 'Davis', 'Jones', 'Evans', 'Roberts', 'Andrews', 'Blumas'].includes(candidate.split(/\s+/).pop())) {
      candidate = candidate.replace(/s$/, '');
    }
    const words = candidate.split(/\s+/);
    if (words.length >= 2 && words.length <= 4) return candidate;
  }

  // Pattern 1: "Market Call: Julian Klymochko on U.S. equities" or "Market Call: Javed Mirza’s outlook..."
  const p1 = cleanTitle.match(/market\s*call\s*[:\-–—]\s*([^'"’:\-–—\d\(\)]+?)(?:['’]s?)?(?:\s+(?:on|'s|’s|takes|shares|talks|with|gives|top|picks|discusses|outlook)|$)/i);
  if (p1 && p1[1]) {
    const candidate = p1[1].replace(/['’]s?$/i, '').trim();
    const words = candidate.split(/\s+/);
    if (words.length >= 2 && words.length <= 4 && !/^(today|bnn|market|call|top|picks|christmas|special)$/i.test(words[0])) {
      return candidate;
    }
  }

  // Pattern 2: "Julian Klymochko on U.S. Equities - MarketCall"
  const p2 = cleanTitle.match(/^([^:\-–—\d\(\)]+?)\s+(?:on|takes|shares|talks|with|gives|top|picks|discusses)\s+.*(?:market\s*call|market\s*outlook)/i);
  if (p2 && p2[1]) {
    const candidate = p2[1].trim();
    const words = candidate.split(/\s+/);
    if (words.length >= 2 && words.length <= 4) {
      return candidate;
    }
  }

  // Pattern 3: "BNN Bloomberg MarketCall - Julian Klymochko"
  const p3 = cleanTitle.match(/(?:market\s*call|bnn\s+bloomberg)\s*[\-–—:]\s*([A-Z][a-z]+\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/i);
  if (p3 && p3[1]) {
    const candidate = p3[1].trim();
    if (!/^(top|picks|market|call|bnn|bloomberg)$/i.test(candidate.split(/\s+/)[0])) {
      return candidate;
    }
  }

  // Pattern 4: Search description for "Guest: Julian Klymochko"
  if (description && typeof description === 'string') {
    const p4 = description.match(/(?:guest|analyst|featured|interview(?:ing)?)\s*[:\-–—]?\s*([A-Z][a-z]+\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/i);
    if (p4 && p4[1]) {
      return p4[1].trim();
    }
  }

  return null;
}

/**
 * Scrapes BNN Bloomberg's Top Picks / Hot Picks page to find the analyst name
 * for a given broadcast date. Falls back to Queryly search API.
 * Returns the analyst name string or null if not found.
 * @param {string} targetDate - YYYY-MM-DD date string
 * @returns {Promise<string|null>}
 */
export async function fetchBnnTopPicksAnalyst(targetDate) {
  if (!targetDate) return null;

  const BROWSER_HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9',
  };

  /* Helper: extract analyst name from a headline like "Christine Poole's Top Picks" or "Jamie Murrays’ Market Outlook" */
  function extractNameFromHeadline(headline) {
    if (!headline || typeof headline !== 'string') return null;
    const decoded = decodeHTMLEntities(headline);
    const m = decoded.match(/^([A-Z][a-z]+(?:\s+[A-Z][a-z\-]+)+)(?:['’]s|['’]s?|,|\s*-\s*|\s+on\s+|\s+top\s+|\s+hot\s+|\s+market\s+)/i);
    if (m && m[1]) {
      let name = m[1].trim();
      if (name.endsWith('s') && !['Chris', 'James', 'Denis', 'Charles', 'Curtis', 'Travis', 'Lucas', 'Thomas', 'Richards', 'Williams', 'Davis', 'Jones', 'Evans', 'Roberts', 'Andrews', 'Blumas'].includes(name.split(/\s+/).pop())) {
        name = name.replace(/s$/, '');
      }
      const words = name.split(/\s+/);
      if (words.length >= 2 && words.length <= 4) return name;
    }
    return null;
  }

  /* Helper: check if an article/item matches the target date */
  function matchesDate(text, targetDateStr) {
    if (!text) return false;
    if (text.includes(targetDateStr)) return true;
    /* Parse dates like "Aug. 11, 2026" or "August 11, 2026" */
    const datePatterns = text.match(/([A-Z][a-z]+\.?\s+\d{1,2},?\s+\d{4})/g);
    if (datePatterns) {
      for (const dp of datePatterns) {
        try {
          const cleaned = dp.replace('.', '').replace(',', ',');
          const parsed = new Date(cleaned);
          if (!isNaN(parsed.getTime()) && parsed.toISOString().split('T')[0] === targetDateStr) {
            return true;
          }
        } catch { /* skip */ }
      }
    }
    return false;
  }

  /* Attempt 0: Official BNN Bloomberg Market Call Show Hub (Fastest, Same-Day Broadcast Authority) */
  try {
    const showRes = await fetch('https://www.bnnbloomberg.ca/video/shows/market-call/', {
      headers: BROWSER_HEADERS,
      signal: AbortSignal.timeout(4000),
    });
    if (showRes.ok) {
      const html = await showRes.text();
      if (html.length > 2000 && !html.includes('Access Denied')) {
        const targetDateSlash = targetDate.replace(/-/g, '/'); // e.g. 2026/10/16
        const dateMatched = html.includes(targetDate) || html.includes(targetDateSlash);
        if (dateMatched) {
          // Check H2 headlines
          const h2Matches = [...html.matchAll(/<h2[^>]*class="[^"]*headline[^"]*"[^>]*>([\s\S]*?)<\/h2>/gi)];
          for (const m of h2Matches) {
            const rawHeadline = decodeHTMLEntities(m[1].replace(/<[^>]+>/g, '').trim());
            const name = extractNameFromHeadline(rawHeadline);
            if (name) {
              console.log(`[fetchBnnTopPicksAnalyst] Found authoritative analyst from BNN Market Call show page: "${name}" for ${targetDate}`);
              return name;
            }
          }
          // Check description
          const descMatches = [...html.matchAll(/<p[^>]*class="[^"]*description[^"]*"[^>]*>([\s\S]*?)<\/p>/gi)];
          for (const m of descMatches) {
            const rawDesc = decodeHTMLEntities(m[1].replace(/<[^>]+>/g, '').trim());
            const descName = rawDesc.match(/^([A-Z][a-z]+(?:\s+[A-Z][a-z\-]+)+),\s+(?:portfolio manager|analyst|president|chief|senior|managing|wealth advisor)/i);
            if (descName && descName[1]) {
              const name = descName[1].trim();
              console.log(`[fetchBnnTopPicksAnalyst] Found authoritative analyst from BNN Market Call show description: "${name}" for ${targetDate}`);
              return name;
            }
          }
        }
      }
    }
  } catch (showErr) {
    console.warn(`[fetchBnnTopPicksAnalyst] BNN show page lookup failed: ${showErr.message}`);
  }

  /* Attempt 0: Official BNN Bloomberg Podcast RSS Feed (100% authoritative schedule & verified names) */
  try {
    const rssUrl = 'https://www.omnycontent.com/d/playlist/4809bc8a-e41a-405c-93da-a8cf011df2f4/fcfd42e4-d5c6-4b4a-8c62-ae32016f1b9a/4ecaf48c-23a4-4f5e-84b3-ae3201711923/podcast.rss';
    const rssRes = await fetch(rssUrl, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      signal: AbortSignal.timeout(4000),
    });
    if (rssRes.ok) {
      const xml = await rssRes.text();
      const items = xml.match(/<item>([\s\S]*?)<\/item>/gi) || [];
      for (const itemXml of items) {
        const titleMatch = itemXml.match(/<title>([\s\S]*?)<\/title>/i);
        const pubDateMatch = itemXml.match(/<pubDate>([\s\S]*?)<\/pubDate>/i);
        const rssItemTitle = titleMatch ? decodeHTMLEntities(titleMatch[1].replace(/<!\[CDATA\[|\]\]>/g, '').trim()) : '';

        let itemDate = '';
        if (pubDateMatch && pubDateMatch[1]) {
          const parsedD = new Date(pubDateMatch[1].trim());
          if (!isNaN(parsedD.getTime())) {
            itemDate = parsedD.toISOString().split('T')[0];
          }
        }

        const titleParsedDate = parseDateFromTitle(rssItemTitle);
        const effectiveItemDate = titleParsedDate || itemDate;

        if (effectiveItemDate === targetDate || rssItemTitle.includes(targetDate)) {
          const name = extractNameFromHeadline(rssItemTitle) || extractAnalystFromYouTubeTitle(rssItemTitle);
          if (name) {
            console.log(`[fetchBnnTopPicksAnalyst] Found authoritative analyst from BNN Podcast RSS: "${name}" for ${targetDate}`);
            return name;
          }
        }
      }
    }
  } catch (rssErr) {
    console.warn(`[fetchBnnTopPicksAnalyst] BNN podcast RSS lookup failed: ${rssErr.message}`);
  }

  /* Attempt 1: Scrape BNN Hot Picks page directly */
  try {
    const res = await fetch('https://www.bnnbloomberg.ca/investing/hot-picks/', {
      headers: BROWSER_HEADERS,
      signal: AbortSignal.timeout(3000),
    });
    if (res.ok) {
      const html = await res.text();
      if (html.length > 1500 && !html.includes('captcha') && !html.includes('Access Denied')) {
        /* Look for article links with headlines containing Top Picks / Hot Picks for today */
        const articleRegex = /<a[^>]+href=["']([^"']+)["'][^>]*>(.*?)<\/a>/gi;
        let match;
        while ((match = articleRegex.exec(html)) !== null) {
          const url = match[1];
          const rawContent = match[2].replace(/<[^>]+>/g, '').trim();
          if (rawContent.length < 15) continue;
          if (!/top\s+picks|hot\s+picks|market\s+outlook/i.test(rawContent) && !/top\s+picks|hot\s+picks|market\s+outlook/i.test(url)) continue;

          /* Check if the article is for today's date */
          const surroundingHtml = html.slice(Math.max(0, match.index - 300), match.index + 500);
          if (matchesDate(surroundingHtml, targetDate) || matchesDate(rawContent, targetDate)) {
            const name = extractNameFromHeadline(rawContent);
            if (name) {
              console.log(`[fetchBnnTopPicksAnalyst] Found analyst from BNN Hot Picks page: "${name}" for ${targetDate}`);
              return name;
            }
          }
        }

        /* If no date-matched article, check the most recent Top Picks headline
           (BNN often doesn't include dates in the article card — the newest is today's) */
        articleRegex.lastIndex = 0;
        while ((match = articleRegex.exec(html)) !== null) {
          const rawContent = match[2].replace(/<[^>]+>/g, '').trim();
          if (rawContent.length < 15) continue;
          if (!/top\s+picks/i.test(rawContent)) continue;
          const name = extractNameFromHeadline(rawContent);
          if (name) {
            console.log(`[fetchBnnTopPicksAnalyst] Found analyst from most recent BNN Top Picks headline: "${name}"`);
            return name;
          }
        }
      }
    }
  } catch (err) {
    console.warn(`[fetchBnnTopPicksAnalyst] BNN page scrape failed: ${err.message}`);
  }

  /* Attempt 2: Queryly search API */
  try {
    const QUERYLY_KEY = 'e5c9f131f6f04418';
    const queries = ['market-call', 'top picks'];
    for (const query of queries) {
      const searchUrl = `https://api.queryly.com/json.aspx?queryly_key=${QUERYLY_KEY}&query=${encodeURIComponent(query)}&endindex=15`;
      const res = await fetch(searchUrl, {
        headers: BROWSER_HEADERS,
        signal: AbortSignal.timeout(3000),
      });
      if (res.ok) {
        const data = await res.json();
        const items = data.items || [];
        for (const item of items) {
          if (!item || !item.title) continue;
          if (item.pubdate && matchesDate(item.pubdate, targetDate)) {
            const name = extractNameFromHeadline(item.title);
            if (name) {
              console.log(`[fetchBnnTopPicksAnalyst] Found analyst from Queryly search: "${name}" for ${targetDate}`);
              return name;
            }
          }
        }
      }
    }
  } catch (err) {
    console.warn(`[fetchBnnTopPicksAnalyst] Queryly search failed: ${err.message}`);
  }

  return null;
}

/**
 * Resolves the analyst name hierarchy:
 * 1. Authoritative BNN schedule / article / RSS guest for targetDateStr (overrides heard name)
 * 2. Date-verified YouTube / video title for targetDateStr
 * 3. Dynamic Database Fuzzy & Phonetic Matcher (Levenshtein <= 2, same last name + phonetic first name, firm corroboration)
 * 4. Audio-only fallback with pronunciation disclaimer
 */
export function resolveAnalystName(rawGuest, videoTitle = '', description = '', bnnArticleGuest = '', targetDateStr = '', guestFirm = '') {
  if (!rawGuest || typeof rawGuest !== 'string') {
    return { name: 'BNN Bloomberg Guest', confidence: 'audio_only', disclaimer: null };
  }

  const cleanedRaw = rawGuest.replace(/['’]s$/i, '').trim();

  /* Priority 1: BNN article or RSS schedule-confirmed analyst name for targetDateStr */
  if (bnnArticleGuest && typeof bnnArticleGuest === 'string' && bnnArticleGuest.trim().length > 2) {
    const verifiedName = bnnArticleGuest.replace(/['’]s$/i, '').trim();
    console.log(`[resolveAnalystName] Using authoritative BNN schedule-confirmed analyst: "${verifiedName}" (Audio/LLM said: "${cleanedRaw}")`);
    return {
      name: verifiedName,
      confidence: 'official_article',
      disclaimer: null,
    };
  }

  /* Priority 2: Video title extraction (STRICTLY ONLY IF video date matches targetDateStr) */
  if (videoTitle) {
    let titleDateOk = false;
    if (targetDateStr) {
      const vDate = parseDateFromTitle(videoTitle);
      if (vDate && vDate === targetDateStr) {
        titleDateOk = true;
      }
    } else {
      titleDateOk = Boolean(parseDateFromTitle(videoTitle));
    }
    if (titleDateOk) {
      const ytName = extractAnalystFromYouTubeTitle(videoTitle, description);
      if (ytName) {
        return {
          name: ytName,
          confidence: 'verified_youtube',
          disclaimer: null,
        };
      }
    }
  }

  /* Priority 3: Dynamic Database & Phonetic Fuzzy Matcher (for mishearings) */
  const dbMatch = matchKnownAnalyst(cleanedRaw, guestFirm);
  if (dbMatch.matched && dbMatch.confidence !== 'exact_database_match') {
    console.log(`[resolveAnalystName] Matched known analyst: "${cleanedRaw}" -> "${dbMatch.name}" (${dbMatch.confidence}, distance ${dbMatch.distance})`);
    return {
      name: dbMatch.name,
      confidence: dbMatch.confidence,
      disclaimer: null,
    };
  }

  /* Priority 4: Default to audio heard name + disclaimer */
  return {
    name: cleanedRaw,
    confidence: 'audio_only',
    disclaimer: 'Analyst name heard from live audio broadcast; spelling may vary pending official BNN publication.',
  };
}

export function sanitizeAnalystName(rawGuest, videoTitle = '', description = '', bnnArticleGuest = '', targetDateStr = '', guestFirm = '') {
  return resolveAnalystName(rawGuest, videoTitle, description, bnnArticleGuest, targetDateStr, guestFirm).name;
}

/**
 * Canadian / TSX Market Holiday Calendar Engine.
 * Accurately calculates all statutory Canadian market holidays where the TSX is closed
 * and BNN Bloomberg does not produce live Market Call programming.
 */
export function getEasterSunday(year) {
  const f = Math.floor;
  const G = year % 19;
  const C = f(year / 100);
  const H = (C - f(C / 4) - f((8 * C + 13) / 25) + 19 * G + 15) % 30;
  const I = H - f(H / 28) * (1 - f(29 / (H + 1)) * f((21 - G) / 11));
  const J = (year + f(year / 4) + I + 2 - C + f(C / 4)) % 7;
  const L = I - J;
  const month = 3 + f((L + 40) / 44);
  const day = L + 28 - 31 * f(month / 4);
  return new Date(Date.UTC(year, month - 1, day));
}

export function getNthWeekdayOfMonth(year, month, weekday, n) {
  const d = new Date(Date.UTC(year, month, 1));
  let count = 0;
  while (d.getUTCMonth() === month) {
    if (d.getUTCDay() === weekday) {
      count++;
      if (count === n) return d;
    }
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return null;
}

export function isCanadianMarketHoliday(dateStr) {
  if (!dateStr || typeof dateStr !== 'string') return false;
  const d = new Date(dateStr + 'T00:00:00Z');
  if (isNaN(d.getTime())) return false;
  const year = d.getUTCFullYear();
  const dayOfWeek = d.getUTCDay();

  // Weekend
  if (dayOfWeek === 0 || dayOfWeek === 6) return true;

  const toYMD = (dt) => dt.toISOString().split('T')[0];
  const holidays = new Set();

  // New Year's Day (Jan 1, observed Jan 2 if Sunday)
  const ny = new Date(Date.UTC(year, 0, 1));
  if (ny.getUTCDay() === 0) holidays.add(toYMD(new Date(Date.UTC(year, 0, 2))));
  else if (ny.getUTCDay() !== 6) holidays.add(toYMD(ny));

  // Family Day: 3rd Monday in February
  const familyDay = getNthWeekdayOfMonth(year, 1, 1, 3);
  if (familyDay) holidays.add(toYMD(familyDay));

  // Good Friday: 2 days before Easter
  const easter = getEasterSunday(year);
  const goodFriday = new Date(easter.getTime() - 2 * 86400000);
  holidays.add(toYMD(goodFriday));

  // Victoria Day: Monday on or before May 24
  const vDay = new Date(Date.UTC(year, 4, 24));
  while (vDay.getUTCDay() !== 1) {
    vDay.setUTCDate(vDay.getUTCDate() - 1);
  }
  holidays.add(toYMD(vDay));

  // Canada Day: July 1 (observed July 2 if Sunday)
  const canadaDay = new Date(Date.UTC(year, 6, 1));
  if (canadaDay.getUTCDay() === 0) holidays.add(toYMD(new Date(Date.UTC(year, 6, 2))));
  else if (canadaDay.getUTCDay() !== 6) holidays.add(toYMD(canadaDay));

  // Civic Holiday: 1st Monday in August
  const civicHoliday = getNthWeekdayOfMonth(year, 7, 1, 1);
  if (civicHoliday) holidays.add(toYMD(civicHoliday));

  // Labour Day: 1st Monday in September
  const labourDay = getNthWeekdayOfMonth(year, 8, 1, 1);
  if (labourDay) holidays.add(toYMD(labourDay));

  // Canadian Thanksgiving: 2nd Monday in October
  const thanksgiving = getNthWeekdayOfMonth(year, 9, 1, 2);
  if (thanksgiving) holidays.add(toYMD(thanksgiving));

  // Christmas (Dec 25) & Boxing Day (Dec 26) with TSX weekend observance:
  // - Dec 25 Fri / Dec 26 Sat -> Dec 25 & Mon Dec 28 observed (e.g. 2026-12-28)
  // - Dec 25 Sat / Dec 26 Sun -> Mon Dec 27 & Tue Dec 28 observed
  // - Dec 25 Sun / Dec 26 Mon -> Mon Dec 26 & Tue Dec 27 observed
  const xmas = new Date(Date.UTC(year, 11, 25));
  const xmasDow = xmas.getUTCDay();
  if (xmasDow === 5) {
    holidays.add(toYMD(xmas));
    holidays.add(toYMD(new Date(Date.UTC(year, 11, 28))));
  } else if (xmasDow === 6) {
    holidays.add(toYMD(new Date(Date.UTC(year, 11, 27))));
    holidays.add(toYMD(new Date(Date.UTC(year, 11, 28))));
  } else if (xmasDow === 0) {
    holidays.add(toYMD(new Date(Date.UTC(year, 11, 26))));
    holidays.add(toYMD(new Date(Date.UTC(year, 11, 27))));
  } else {
    holidays.add(toYMD(xmas));
    holidays.add(toYMD(new Date(Date.UTC(year, 11, 26))));
  }

  return holidays.has(dateStr);
}

/**
 * Syndicated Rebroadcast & Duplicate Episode Anomaly Detector.
 * Inspects recent completed digests within a 14-day rolling window to identify:
 * 1. Syndicated holiday reruns (same analyst with identical picks / commentary rebroadcast on holiday).
 * 2. Consecutive day double-mention anomalies (BNN Market Call does not host the same analyst two days in a row).
 */
export async function detectRebroadcastOrDuplicate(targetDateStr, newDigest, supabase) {
  if (!targetDateStr || !newDigest || !supabase) return null;

  try {
    const cutoffDate = new Date(new Date(targetDateStr).getTime() - 14 * 86400000).toISOString().split('T')[0];
    let query = supabase
      .from('digest_jobs')
      .select('id, episode_date, result')
      .lt('episode_date', targetDateStr);

    if (typeof query.gte === 'function') {
      query = query.gte('episode_date', cutoffDate);
    }

    const { data: pastRows, error } = await query
      .eq('status', 'complete')
      .not('result', 'is', null)
      .order('episode_date', { ascending: false })
      .limit(10);

    if (error || !pastRows || pastRows.length === 0) return null;

    const currGuest = (newDigest.guest || '').trim().toLowerCase();
    const currPicks = (newDigest.picks || []).map((p) => (p.ticker || p.company || '').toUpperCase().trim()).filter(Boolean);

    for (let i = 0; i < pastRows.length; i++) {
      const pastEpisode = pastRows[i];
      const pastDigest = pastEpisode.result?.digest;
      if (!pastDigest) continue;

      const pastGuest = (pastDigest.guest || '').trim().toLowerCase();
      const guestMatches = Boolean(
        currGuest &&
        pastGuest &&
        (currGuest === pastGuest || currGuest.includes(pastGuest) || pastGuest.includes(currGuest)) &&
        !currGuest.includes('guest')
      );

      const pastPicks = (pastDigest.picks || []).map((p) => (p.ticker || p.company || '').toUpperCase().trim()).filter(Boolean);
      const commonPicks = currPicks.filter((p) => pastPicks.includes(p));
      const pickOverlapRatio = currPicks.length > 0 ? commonPicks.length / currPicks.length : 0;
      const picksMatch = currPicks.length >= 2 && pickOverlapRatio >= 0.5;

      // Rebroadcast Detection: Same analyst AND high pick overlap in 14-day window
      if (guestMatches && picksMatch) {
        const isHoliday = isCanadianMarketHoliday(targetDateStr);
        const warningMsg = `Syndicated rebroadcast detected: Matches identical analyst (${newDigest.guest}) and overlapping picks (${commonPicks.join(', ')}) from ${pastEpisode.episode_date}.${isHoliday ? ' Note: Date is a Canadian exchange holiday (TSX closed).' : ''}`;
        console.warn(`[detectRebroadcastOrDuplicate] ${warningMsg}`);

        return {
          isDouble: true,
          isRebroadcast: true,
          isHolidayRebroadcast: isHoliday,
          originalDate: pastEpisode.episode_date,
          originalJobId: pastEpisode.id,
          prevDate: pastEpisode.episode_date,
          matchedGuest: true,
          matchedPicks: true,
          commonPicks,
          warningMessage: warningMsg,
        };
      }

      // Consecutive Day Check: only for the immediate previous recorded broadcast (i === 0)
      if (i === 0 && (guestMatches || picksMatch)) {
        const reason = guestMatches
          ? `identical analyst (${newDigest.guest})`
          : `overlapping picks (${commonPicks.join(', ')})`;
        const warningMsg = `Potential duplicate episode anomaly: Matches ${reason} from ${pastEpisode.episode_date}. BNN Market Call does not host the same analyst two consecutive trading days.`;
        console.warn(`[detectRebroadcastOrDuplicate] ${warningMsg}`);

        return {
          isDouble: true,
          isRebroadcast: false,
          prevDate: pastEpisode.episode_date,
          matchedGuest: guestMatches,
          matchedPicks: picksMatch,
          commonPicks,
          warningMessage: warningMsg,
        };
      }
    }
  } catch (err) {
    console.warn('[detectRebroadcastOrDuplicate] Check failed:', err.message);
  }

  return null;
}

export const detectConsecutiveDayDouble = detectRebroadcastOrDuplicate;

/* ════════════════════════════════════════════════════════════════
   Digest post-processing & canonical entity sanitization
   ════════════════════════════════════════════════════════════════ */

export const CANONICAL_TICKER_MAP = {
  'COGECO': { ticker: 'CCA', company: 'Cogeco Communications' },
  'COGECO COMMUNICATIONS': { ticker: 'CCA', company: 'Cogeco Communications' },
  'COGECO INC': { ticker: 'CCA', company: 'Cogeco Communications' },
  'KOJIKO': { ticker: 'CCA', company: 'Cogeco Communications' },
  'KOJIKO COMMUNICATIONS': { ticker: 'CCA', company: 'Cogeco Communications' },
  'QUEBECOR': { ticker: 'QBR.B', company: 'Quebecor Inc' },
  'QUEBECOIS': { ticker: 'QBR.B', company: 'Quebecor Inc' },
  'BIRD CONSTRUCTION': { ticker: 'BDT', company: 'Bird Construction' },
  'BIRD': { ticker: 'BDT', company: 'Bird Construction' },
  'CEREBRAS': { ticker: 'CBRS', company: 'Cerebras Systems' },
  'CEREBRAS SYSTEMS': { ticker: 'CBRS', company: 'Cerebras Systems' },
  'ANTHROPIC': { ticker: '', company: 'Anthropic' },
  'ANTHROPIK': { ticker: '', company: 'Anthropic' },
  'ROYAL BANK': { ticker: 'RY', company: 'Royal Bank of Canada' },
  'TD BANK': { ticker: 'TD', company: 'Toronto-Dominion Bank' },
  'TORONTO DOMINION': { ticker: 'TD', company: 'Toronto-Dominion Bank' },
  'BMO': { ticker: 'BMO', company: 'Bank of Montreal' },
  'BANK OF MONTREAL': { ticker: 'BMO', company: 'Bank of Montreal' },
  'ABBOTT': { ticker: 'ABT', company: 'Abbott Laboratories' },
  'ABBOTT LABS': { ticker: 'ABT', company: 'Abbott Laboratories' },
  'CHIPOTLE': { ticker: 'CMG', company: 'Chipotle Mexican Grill' },
  'MOTOROLA': { ticker: 'MSI', company: 'Motorola Solutions' },
  'ELEMENT FLEET': { ticker: 'EFN', company: 'Element Fleet Management' },
  'ELEMENT FLEET MANAGEMENT': { ticker: 'EFN', company: 'Element Fleet Management' },
  'BMO EQUAL WEIGHT GLOBAL BASE METALS': { ticker: 'ZMT', company: 'BMO Equal Weight Global Base Metals Hedged to CAD Index ETF' },
  'BMO EQUAL WEIGHT GLOBAL BASE METALS ETF': { ticker: 'ZMT', company: 'BMO Equal Weight Global Base Metals Hedged to CAD Index ETF' },
  'BMO METALS ETF': { ticker: 'ZMT', company: 'BMO Equal Weight Global Base Metals Hedged to CAD Index ETF' },
  'ZMT': { ticker: 'ZMT', company: 'BMO Equal Weight Global Base Metals Hedged to CAD Index ETF' },
  'ZUE': { ticker: 'ZUE', company: 'BMO S&P 500 Index ETF (CAD Hedged)' },
  'TPU': { ticker: 'TPU', company: 'TD U.S. Equity Index ETF' },
  'XSP': { ticker: 'XSP', company: 'iShares Core S&P 500 Index ETF (CAD Hedged)' },
};

/**
 * Reverse ticker lookup map: maps hallucinated or ambiguous tickers
 * to their verified canonical ticker & company name.
 */
export const CANONICAL_REVERSE_TICKER_MAP = {
  'CCI': { ticker: 'CCA', company: 'Cogeco Communications' },
  'CJR': { ticker: 'CCA', company: 'Cogeco Communications' },
  'CJR.B': { ticker: 'CCA', company: 'Cogeco Communications' },
  'CGO': { ticker: 'CCA', company: 'Cogeco Communications' },
  'EFP': { ticker: 'EFN', company: 'Element Fleet Management' },
  'BIRD': { ticker: 'BDT', company: 'Bird Construction' },
  'CCA': { ticker: 'CCA', company: 'Cogeco Communications' },
  'QBR.B': { ticker: 'QBR.B', company: 'Quebecor Inc' },
  'QBR': { ticker: 'QBR.B', company: 'Quebecor Inc' },
  'BDT': { ticker: 'BDT', company: 'Bird Construction' },
  'CBRS': { ticker: 'CBRS', company: 'Cerebras Systems' },
  'RY': { ticker: 'RY', company: 'Royal Bank of Canada' },
  'TD': { ticker: 'TD', company: 'Toronto-Dominion Bank' },
  'BMO': { ticker: 'BMO', company: 'Bank of Montreal' },
  'ABT': { ticker: 'ABT', company: 'Abbott Laboratories' },
  'CMG': { ticker: 'CMG', company: 'Chipotle Mexican Grill' },
  'MSI': { ticker: 'MSI', company: 'Motorola Solutions' },
  'EFN': { ticker: 'EFN', company: 'Element Fleet Management' },
  'ZMT': { ticker: 'ZMT', company: 'BMO Equal Weight Global Base Metals Hedged to CAD Index ETF' },
  'ZUE': { ticker: 'ZUE', company: 'BMO S&P 500 Index ETF (CAD Hedged)' },
  'TPU': { ticker: 'TPU', company: 'TD U.S. Equity Index ETF' },
  'XSP': { ticker: 'XSP', company: 'iShares Core S&P 500 Index ETF (CAD Hedged)' },
};

/**
 * Helper to perform word-boundary-aware fuzzy string matching.
 * Ensures short keys (e.g. 'TD' or 'BIRD') match full word phrases rather than arbitrary substrings.
 */
function isWordBoundaryMatch(text, patternKey) {
  if (!text || !patternKey) return false;
  if (text === patternKey) return true;

  const escapedPattern = patternKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patternRegex = new RegExp(`(?:^|\\s)${escapedPattern}(?:$|\\s)`, 'i');
  if (patternRegex.test(text)) return true;

  const escapedText = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const textRegex = new RegExp(`(?:^|\\s)${escapedText}(?:$|\\s)`, 'i');
  if (textRegex.test(patternKey)) return true;

  return false;
}

/**
 * Sanitizes, deduplicates, and resolves ASR phonetic mishearings in the LLM digest.
 *
 * @param {object} digest - Raw LLM output object
 * @param {string} [transcriptText] - Optional source transcript text to check for Past Picks markers
 */
export function sanitizeDigestResult(digest, transcriptText = '') {
  if (!digest || typeof digest !== 'object') return digest;

  if (!Array.isArray(digest._warnings)) {
    digest._warnings = [];
  }

  const normalizeItem = (item) => {
    if (!item) return item;
    let rawComp = (item.company || item.companyName || '').trim();
    // 1. Remove fabricated parentheticals from corporate names (e.g. "(Videotron/Cable subsidiary)")
    rawComp = rawComp.replace(/\(.*?\)/g, '').trim();

    const uppercaseComp = rawComp.toUpperCase();
    const rawTick = (item.ticker || '').trim().toUpperCase();

    // 2. Strip trailing parentheticals and corporate suffixes for fuzzy matching
    const stripped = uppercaseComp
      .replace(/\b(INC\.?|CORP\.?|CORPORATION|COMMUNICATIONS|LTD\.?|LIMITED|PLC\.?|CO\.?|HOLDINGS?|SUBSIDIARY)\b/g, '')
      .replace(/[^A-Z0-9\s]/g, '')
      .trim();

    // 3. Match against CANONICAL_TICKER_MAP via exact or word-boundary token match, or reverse ticker lookup
    let matchedCanonical = null;

    if (CANONICAL_TICKER_MAP[uppercaseComp]) {
      matchedCanonical = CANONICAL_TICKER_MAP[uppercaseComp];
    } else if (stripped) {
      const matchKey = Object.keys(CANONICAL_TICKER_MAP).find((k) => {
        const kStripped = k
          .replace(/\b(INC\.?|CORP\.?|CORPORATION|COMMUNICATIONS|LTD\.?|LIMITED|PLC\.?|CO\.?|HOLDINGS?|SUBSIDIARY)\b/g, '')
          .replace(/[^A-Z0-9\s]/g, '')
          .trim();
        return isWordBoundaryMatch(stripped, kStripped);
      });
      if (matchKey) {
        matchedCanonical = CANONICAL_TICKER_MAP[matchKey];
      }
    }

    if (matchedCanonical) {
      item.ticker = matchedCanonical.ticker;
      item.company = matchedCanonical.company;
    } else {
      // Disambiguate ETF / Index fund mentions from bank common equity
      const reasoningLower = (item.reasoning || '').toLowerCase();
      const isEtfOrFund =
        /\b(etf|fund|index|metals|s&p\s*500|equal weight|hedged|bond fund|ultra short)\b/i.test(rawComp) ||
        /\b(the etf|this etf|an etf|base metals?|bmo metals|zmt|zue|xsp|tpu|index etf)\b/i.test(reasoningLower);

      if (isEtfOrFund && (rawTick === 'BMO' || rawTick === 'TD' || rawTick === 'RY' || rawTick === 'BNS' || rawTick === 'CM')) {
        if (/base metals?/i.test(rawComp) || /base metals?/i.test(reasoningLower)) {
          item.ticker = 'ZMT';
          item.company = 'BMO Equal Weight Global Base Metals Hedged to CAD Index ETF';
          return item;
        }
        if (/s&p\s*500/i.test(rawComp) || /zue/i.test(reasoningLower)) {
          item.ticker = 'ZUE';
          item.company = 'BMO S&P 500 Index ETF (CAD Hedged)';
          return item;
        }
        // Strip bank equity ticker so fund never masquerades as common bank stock
        item.ticker = '';
        if (!rawComp || rawComp === 'Bank of Montreal' || rawComp === 'Toronto-Dominion Bank') {
          item.company = `${rawTick} Index ETF`;
        } else {
          item.company = rawComp;
        }
        return item;
      }

      if (CANONICAL_REVERSE_TICKER_MAP[rawTick]) {
        item.ticker = CANONICAL_REVERSE_TICKER_MAP[rawTick].ticker;
        item.company = CANONICAL_REVERSE_TICKER_MAP[rawTick].company;
      } else {
        item.company = rawComp;
      }
    }

    return item;
  };

  const deduplicateList = (list) => {
    if (!Array.isArray(list)) return [];
    const map = new Map();
    for (const rawItem of list) {
      const item = normalizeItem(rawItem);
      const key = (item.ticker || item.company || '').toUpperCase();
      if (!key) continue;
      if (!map.has(key)) {
        map.set(key, item);
      } else {
        const existing = map.get(key);
        if (item.reasoning && !existing.reasoning.includes(item.reasoning)) {
          existing.reasoning += ` ${item.reasoning}`;
        }
      }
    }
    return Array.from(map.values());
  };

  if (digest.picks) digest.picks = deduplicateList(digest.picks);
  if (digest.callerMentions) digest.callerMentions = deduplicateList(digest.callerMentions);
  if (digest.pastPicks || digest.past_picks) {
    const rawPast = digest.pastPicks || digest.past_picks;
    digest.pastPicks = deduplicateList(rawPast);
  }

  // Check for missing pastPicks when transcript contains Past Picks segment markers
  const textToCheck = transcriptText || digest.rawText || digest.transcript || '';
  if (textToCheck && typeof textToCheck === 'string') {
    const hasPastPicksMarkers = /past\s+picks|we\s+did\s+sell|looking\s+back\s+at|picks\s+from|prior\s+episode|months\s+ago|year\s+ago/i.test(textToCheck);
    const hasPastPicksItems = Array.isArray(digest.pastPicks) && digest.pastPicks.length > 0;
    if (hasPastPicksMarkers && !hasPastPicksItems) {
      const warnMsg = 'Transcript text contains Past Picks review markers but digest.pastPicks is empty.';
      console.warn(`[sanitizeDigestResult] WARNING: ${warnMsg}`);
      if (!digest._warnings.includes(warnMsg)) {
        digest._warnings.push(warnMsg);
      }
    }

    // Check for caller mentions under-extraction when transcript contains caller markers
    if (textToCheck.length > 200) {
      const callerCues = textToCheck.match(/\b(calling in from|email question|writes|on the line|on the phone|next caller|question on|email from|takes a question)\b/gi) || [];
      const extractedCallers = Array.isArray(digest.callerMentions) ? digest.callerMentions.length : 0;
      if (callerCues.length >= 4 && extractedCallers <= 2) {
        const warnMsg = `Under-extraction warning: broadcast contained at least ${callerCues.length} caller question markers, but only ${extractedCallers} caller mention(s) were extracted.`;
        console.warn(`[sanitizeDigestResult] ${warnMsg}`);
        if (!digest._warnings.includes(warnMsg)) {
          digest._warnings.push(warnMsg);
        }
      }
    }
  }

  return digest;
}

/* ════════════════════════════════════════════════════════════════
   Digest prompt construction
   ════════════════════════════════════════════════════════════════ */

export function buildDigestPrompt(transcript, videoTitle = '', description = '', targetDateStr = '') {
  let verifiedVideoTitle = videoTitle || '';
  if (targetDateStr && verifiedVideoTitle) {
    const vDate = parseDateFromTitle(verifiedVideoTitle);
    if (vDate && vDate !== targetDateStr) {
      verifiedVideoTitle = ''; // Reject title from a different date
    }
  }

  const officialGuest = verifiedVideoTitle ? extractAnalystFromYouTubeTitle(verifiedVideoTitle, description) : null;

  const systemPrompt = `You are a CFA-level financial research assistant that summarizes BNN Bloomberg MarketCall episodes.
Your job is to produce a structured, highly accurate digest from the provided episode transcript.

STRICT ACCURACY & GROUNDING RULES:
1. ONLY reference what the guest ACTUALLY SAID in the transcript. Do NOT add outside analysis, opinion, or unstated facts not present in the transcript. Do NOT add corporate structure, ownership, or subsidiary relationship details (e.g. parentheticals like "(Videotron/Cable subsidiary)") unless explicitly stated in the transcript.
2. ACCURATE GUEST NAME & FIRM: ${officialGuest ? `The verified official guest name for this episode is "${officialGuest}". ALWAYS set "guest": "${officialGuest}".` : `Extract the guest's real full name and firm accurately from the host's introduction in the broadcast transcript (e.g. "Thanks for joining us today here on Market Call... [Name] with us on the show. [Title/Firm]").`} Do NOT output phonetic Whisper mishearings (e.g. "Julian Nono-Wamden").
3. ENTITY RESOLUTION & NO INVENTED TICKERS:
   - Silently resolve phonetic ASR errors to real company names & tickers (e.g. "Kojiko" → Cogeco Communications / CCA; "Quebecois" → Quebecor Inc / QBR.B; "Bird Construction" → BDT; "Element Fleet" → EFN).
   - CRITICAL ETF & FUND SPONSOR RULE:
     Many ETFs and mutual funds have names beginning with the sponsor bank or manager (e.g. "BMO Equal Weight Global Base Metals ETF", "TD U.S. Equity Index ETF", "BMO S&P 500 Index ETF", "RBC Global Precious Metals").
     NEVER map an ETF or mutual fund to the sponsor bank's stock ticker (e.g. NEVER assign ticker "BMO" or company "Bank of Montreal" to a BMO ETF; NEVER assign ticker "TD" to a TD ETF; NEVER assign ticker "RY" to an RBC fund)!
     If the fund has a specific ETF ticker stated or known (e.g. ZMT, ZUE, TPU, XSP, VFV, XLY), use that ETF ticker and the fund's actual name as company. If the specific ETF ticker is not stated or uncertain, use the full fund name as company (e.g. "BMO Equal Weight Global Base Metals Index ETF") and leave ticker as an empty string "".
   - Verify every ticker symbol. If you are not fully certain of a ticker, do not substitute a similar-sounding real ticker from a different company — leave the ticker field as an empty string instead (e.g. do not output CCI or CJR for Cogeco; do not output EFP for Element Fleet Management).
   - ONE ENTRY PER COMPANY: Combine all discussions of the same company into ONE single entry. Never emit multiple duplicate entries or alternative listing tickers for the same underlying company.
4. STRICT OWNERSHIP, RECOMMENDATION TRUTH & NARRATIVE DIRECTION:
   - Pay strict attention to whether the analyst explicitly states they OWN or DO NOT OWN the stock.
   - When an analyst compares two companies and states a preference, identify clearly which company is the one being discussed/asked about and which is the preferred alternative — do not attribute the preference statement to the company under discussion (e.g. if the analyst avoids Cogeco and prefers Quebecor, state clearly that Quebecor is the preferred alternative, NOT Cogeco).
   - STANCE TAXONOMY:
     * "buy": Analyst explicitly recommends buying, adding, or gives a clear positive/bullish recommendation.
     * "sell": Analyst recommends selling, trimming, exiting, or expresses an avoid/underweight posture. This includes explicit sell/trim advice, steering capital to competitors instead, citing major operational/financial deterrents (e.g., negative FCF, persistent lag vs peers), or advising callers to diversify away from the stock to reduce downside risk.
     * "hold": Analyst recommends holding, neutral posture, wait-and-see, fair valuation, or staying on the sidelines without adding capital pending confirmation of a turnaround.
     * "unsure": Analyst explicitly does not cover/track the company, lacks basic data, or explicitly declines to take a stance. Do NOT classify nuanced caution or negative risk-adjusted evaluations as "unsure".
   - RISK-REWARD & EXECUTION STRUCTURE:
     * Note any stated target prices, current trading prices, and expected upside delta.
     * If an analyst cites stretched/high valuation and advises a defensive structure (e.g. selling short-dated covered calls to manufacture yield, advising staged limit buy orders down 10-15% as downside buffers, or avoiding a full position), explicitly detail this in the reasoning. Do NOT present defensive covered-call yield trades or capped-upside hedges as high-conviction directional long bets.
5. COMPLETE COVERAGE OF ALL SEGMENTS:
   - "picks": MUST contain EXACTLY the guest's NEW official featured Top Picks (typically 3 stocks) introduced for today's market.
   - "callerMentions": MUST contain ALL caller Q&A stock discussions and sector overviews (e.g. Canadian Banks like RY, TD, BMO). Do NOT drop caller turns or sector exchanges.
   - "pastPicks": MUST contain historical "Past Picks" reviewed during the episode whenever present (e.g. Abbott Labs, Chipotle, Motorola Solutions). Indicate whether each was exited at a loss, gain, or held.
6. NO UNSTATED QUALIFIERS: Do NOT add time-bound or quantitative qualifiers (such as "year-to-date", "quarter-over-quarter", or "52-week") unless explicitly stated in the source transcript text.
7. CRITICAL JSON ESCAPING & STRUCTURE: Ensure your output is perfectly valid JSON. Do NOT use unescaped double quotes inside strings (escape them as \"). ALWAYS close all open arrays with ] before closing the root object with }.

OUTPUT FORMAT — respond with valid JSON only, no markdown fences:
{
  "guest": "${officialGuest || 'Full Name'}",
  "firm": "Firm/Title",
  "episodeFocus": "Stated theme of the episode, e.g. Technical Analysis / Energy Sector Outlook",
  "marketOutlook": {
    "takeaway": "1-2 sentence (20-35 words) high-signal key takeaway summarizing the guest's core market thesis & posture.",
    "details": "100-150 word detailed breakdown of the guest's market view, rate/inflation logic, sector allocations, and macroeconomic rationale."
  },
  "picks": [
    {
      "ticker": "TICKER",
      "company": "Company Name",
      "country": "CAD" | "US",
      "reasoning": "80-150 words condensing the guest's own logic for this official top pick — WHY they like it, any stated price target or timeframe, any specific catalyst or metric they referenced.",
      "stance": "buy"
    }
  ],
  "pastPicks": [
    {
      "ticker": "TICKER",
      "company": "Company Name",
      "country": "CAD" | "US",
      "reasoning": "40-80 words summarizing the past pick evaluation, performance since prior pick date, and current posture (held/exited).",
      "stance": "buy" | "sell" | "hold" | "unsure"
    }
  ],
  "callerMentions": [
    {
      "ticker": "TICKER",
      "company": "Company Name",
      "country": "CAD" | "US",
      "reasoning": "35-65 words condensing what the guest said about this stock when answering a caller question (buy/sell/hold stance, technicals/fundamentals, risks or valuation concerns).",
      "stance": "buy" | "sell" | "hold" | "unsure"
    }
  ],
  "closingNotes": "Optional 50-100 words. Any general macro risks or concluding thoughts the guest mentioned. Empty string if none."
}`;

  const titleContext = verifiedVideoTitle ? ` titled "${verifiedVideoTitle}"` : (targetDateStr ? ` (${targetDateStr})` : '');
  const userPrompt = `Here is the transcript from today's BNN Bloomberg MarketCall episode${titleContext}:

---BEGIN TRANSCRIPT---
${transcript}
---END TRANSCRIPT---

Produce the structured digest following the exact JSON format specified. Remember: "picks" must ONLY contain NEW official featured Top Picks (usually 3), EXCLUDING any past picks reviews from prior months. All caller Q&A stock discussions belong in "callerMentions".`;

  return { systemPrompt, userPrompt };
}

/**
 * Stage 1 Prompt: Focuses exclusively on Guest, Firm, Episode Focus, Market Outlook,
 * 3 Top Picks, and 3 Past Picks. Omits caller Q&A to guarantee low output token payload (~1,500 tokens).
 */
export function buildCoreDigestPrompt(transcript, videoTitle = '', targetDateStr = '', description = '') {
  let verifiedVideoTitle = videoTitle || '';
  if (targetDateStr && verifiedVideoTitle) {
    const vDate = parseDateFromTitle(verifiedVideoTitle);
    if (vDate && vDate !== targetDateStr) {
      verifiedVideoTitle = '';
    }
  }

  const officialGuest = verifiedVideoTitle ? extractAnalystFromYouTubeTitle(verifiedVideoTitle, description) : null;

  const systemPrompt = `You are a CFA-level financial research assistant that summarizes BNN Bloomberg MarketCall episodes.
Your job is to produce a structured, high-accuracy core digest from the episode transcript focusing on the guest, macro outlook, Top Picks, and Past Picks.

STRICT ACCURACY RULES:
1. ONLY reference what the guest ACTUALLY SAID in the transcript.
2. GUEST & FIRM: ${officialGuest ? `The verified official guest is "${officialGuest}". ALWAYS set "guest": "${officialGuest}".` : `Extract the guest's real full name and firm accurately from the broadcast.`}
3. PICKS: MUST contain EXACTLY the guest's NEW official featured Top Picks (typically 3 stocks).
4. PAST PICKS: MUST contain historical "Past Picks" reviewed during the episode whenever present (typically 3 stocks).
5. DO NOT extract caller Q&A or audience questions — those are extracted separately in a dedicated caller pass.

OUTPUT FORMAT — valid JSON only, no markdown fences:
{
  "guest": "${officialGuest || 'Full Name'}",
  "firm": "Firm/Title",
  "episodeFocus": "Stated theme of the episode, e.g. Global and Technology Stocks",
  "marketOutlook": {
    "takeaway": "1-2 sentence (20-35 words) high-signal key takeaway summarizing the guest's core market thesis & posture.",
    "details": "80-140 word detailed breakdown of the guest's market view, interest rate logic, sector allocations, and macroeconomic rationale."
  },
  "picks": [
    {
      "ticker": "TICKER",
      "company": "Company Name",
      "country": "CAD" | "US",
      "reasoning": "60-120 words condensing the guest's logic for this official top pick — why they like it, catalysts, valuation, or time horizon.",
      "stance": "buy"
    }
  ],
  "pastPicks": [
    {
      "ticker": "TICKER",
      "company": "Company Name",
      "country": "CAD" | "US",
      "reasoning": "40-80 words summarizing the past pick evaluation, performance since prior pick date, and whether the analyst is holding or trimming.",
      "stance": "buy" | "sell" | "hold" | "unsure"
    }
  ],
  "closingNotes": "Optional 30-60 words of macro risks or concluding thoughts. Empty string if none."
}`;

  const titleContext = verifiedVideoTitle ? ` titled "${verifiedVideoTitle}"` : (targetDateStr ? ` (${targetDateStr})` : '');
  const userPrompt = `Here is the transcript from today's BNN Bloomberg MarketCall episode${titleContext}:

---BEGIN TRANSCRIPT---
${transcript}
---END TRANSCRIPT---

Produce the structured core digest JSON focusing exclusively on Guest, Firm, Episode Focus, Market Outlook, Top Picks (usually 3), and Past Picks (usually 3). Do NOT include caller questions.`;

  return { systemPrompt, userPrompt };
}

/**
 * Stage 2 Prompt: Dedicated exclusively to extracting ALL caller and viewer questions from the broadcast.
 * Has a 100% token budget dedicated to capturing all 10-18 inquiries with concise rationale.
 */
export function buildCallerMentionsPrompt(transcript, videoTitle = '', targetDateStr = '') {
  let verifiedVideoTitle = videoTitle || '';
  if (targetDateStr && verifiedVideoTitle) {
    const vDate = parseDateFromTitle(verifiedVideoTitle);
    if (vDate && vDate !== targetDateStr) {
      verifiedVideoTitle = '';
    }
  }

  const systemPrompt = `You are a CFA-level financial research assistant that extracts caller and audience questions from BNN Bloomberg MarketCall episodes.
Your job is to scan the transcript from beginning to end and extract EVERY stock, company, or sector asked by phone callers, viewers, or email inquiries.

STRICT EXTRACTION RULES:
1. EXHAUSTIVE COVERAGE: Capture EVERY caller/email question throughout the broadcast. Episodes typically have 10 to 18 caller inquiries. Do NOT stop after the first few callers.
2. DO NOT include the guest's official new Top Picks (those are introduced in a separate Top Picks segment).
3. DO NOT include Past Picks reviews (stocks recommended months ago that are being reviewed).
4. Combine duplicate inquiries about the exact same company into one entry.
5. Provide a crisp 40-75 word summary for each caller inquiry explaining the guest's view, posture, and key risks/catalysts.
6. STANCE TAXONOMY (Classify actionable investor posture; do not rely strictly on literal keywords):
   - "buy": Analyst recommends buying, adding, accumulating, or expresses a clear bullish/positive recommendation on valuation, fundamentals, or catalysts.
   - "sell": Analyst recommends selling, trimming, exiting, or clearly discourages holding/buying the stock (AVOID / UNDERWEIGHT). This includes:
     * Explicit instructions to sell, trim, or rotate capital out.
     * Recommending a competitor over this stock (e.g., "own Microsoft instead of Alphabet").
     * Highlighting thesis-breaking negative fundamentals (e.g., negative free cash flow, severe capex drag, persistent underperformance vs peers) to discourage ownership.
     * Advising callers to trim, diversify away, or reduce exposure due to over-concentration or elevated risk.
   - "hold": Analyst recommends holding existing shares, wait-and-see, fair valuation, or likes the business long-term but advises waiting on the sidelines for a pullback or turnaround before buying.
   - "unsure": STRICTLY reserved for when the analyst explicitly states they do not cover/follow the stock, lacks basic data, or explicitly declines to give an opinion. NEVER use "unsure" for analyst skepticism, caution, or negative risk/reward evaluations.

OUTPUT FORMAT — valid JSON only, no markdown fences:
{
  "callerMentions": [
    {
      "ticker": "TICKER",
      "company": "Company Name",
      "country": "CAD" | "US",
      "reasoning": "40-75 words condensing what the guest said answering this specific caller/email question.",
      "stance": "buy" | "sell" | "hold" | "unsure"
    }
  ]
}`;

  const titleContext = verifiedVideoTitle ? ` titled "${verifiedVideoTitle}"` : (targetDateStr ? ` (${targetDateStr})` : '');
  const userPrompt = `Here is the transcript from today's BNN Bloomberg MarketCall episode${titleContext}:

---BEGIN TRANSCRIPT---
${transcript}
---END TRANSCRIPT---

Scan the ENTIRE transcript from start to finish and extract ALL caller and email inquiries. Return valid JSON containing the "callerMentions" array only.`;

  return { systemPrompt, userPrompt };
}

/**
 * Orchestrates two-stage parallel digest synthesis:
 * Stage 1: Core macro, Top Picks & Past Picks (~1,500 tokens).
 * Stage 2: Exhaustive Caller Mentions (~3,000-4,000 tokens).
 * Merges both results into a complete, non-truncated digest.
 */
export async function synthesizeCompleteDigest({
  provider = 'claude',
  llmKey,
  transcript,
  videoTitle = '',
  targetDateStr = '',
  timer,
}) {
  const activeProvider = provider || 'claude';
  const corePrompt = buildCoreDigestPrompt(transcript, videoTitle, targetDateStr);
  const callerPrompt = buildCallerMentionsPrompt(transcript, videoTitle, targetDateStr);

  let coreRaw = null;
  let callerRaw = null;

  try {
    [coreRaw, callerRaw] = await Promise.all([
      callLLM(activeProvider, llmKey, corePrompt.systemPrompt, corePrompt.userPrompt, timer, 'Core LLM synthesis'),
      callLLM(activeProvider, llmKey, callerPrompt.systemPrompt, callerPrompt.userPrompt, timer, 'Caller Q&A LLM synthesis'),
    ]);
  } catch (parallelErr) {
    console.warn('[synthesizeCompleteDigest] Parallel LLM synthesis encountered an error, falling back to unified prompt:', parallelErr.message);
    const unifiedPrompt = buildDigestPrompt(transcript, videoTitle, targetDateStr);
    const unifiedRaw = await callLLM(activeProvider, llmKey, unifiedPrompt.systemPrompt, unifiedPrompt.userPrompt, timer, 'Unified LLM synthesis');
    const unifiedDigest = extractJSON(unifiedRaw.text);
    if (unifiedRaw.usage) unifiedDigest.usage = unifiedRaw.usage;
    return unifiedDigest;
  }

  const coreDigest = extractJSON(coreRaw.text);
  let callerDigest = { callerMentions: [] };
  try {
    if (callerRaw && callerRaw.text) {
      callerDigest = extractJSON(callerRaw.text);
    }
  } catch (err) {
    console.warn('[synthesizeCompleteDigest] Failed to parse caller mentions JSON, falling back to empty list:', err.message);
  }

  const mergedDigest = {
    ...coreDigest,
    callerMentions: Array.isArray(callerDigest.callerMentions) ? callerDigest.callerMentions : [],
    usage: {
      input_tokens: (coreRaw.usage?.input_tokens || 0) + (callerRaw?.usage?.input_tokens || 0),
      output_tokens: (coreRaw.usage?.output_tokens || 0) + (callerRaw?.usage?.output_tokens || 0),
    },
  };

  return mergedDigest;
}

/* ════════════════════════════════════════════════════════════════
   LLM routing — mirrors api/score.js patterns
   ════════════════════════════════════════════════════════════════ */

export const VALID_CLAUDE_MODELS = [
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

export async function callLLM(provider = 'claude', key, systemPrompt, userPrompt, timer, label = 'LLM synthesis') {
  timer?.start(label);
  let result;
  const activeProvider = (provider || 'claude').toLowerCase();
  try {
    switch (activeProvider) {
      case 'claude':
      case 'anthropic':
        result = await callClaude(key, systemPrompt, userPrompt);
        break;
      case 'gemini':
        result = await callGemini(key, systemPrompt, userPrompt);
        break;
      case 'openai':
        result = await callOpenAI(key, systemPrompt, userPrompt);
        break;
      case 'groq':
        result = await callGroq(key, systemPrompt, userPrompt);
        break;
      default:
        throw new Error(`Unknown provider: ${activeProvider}`);
    }
  } catch (primaryErr) {
    console.warn(`[callLLM] Primary provider '${activeProvider}' failed: ${primaryErr.message}. Attempting fallback providers...`);

    // Fallback 0: If primary was NOT Claude, try Claude if a server Anthropic key is available
    const claudeKey = [process.env.ANTHROPIC_API_KEY, process.env.CRON_LLM_KEY, process.env.LLM_KEY, key]
      .find((k) => k && typeof k === 'string' && k.trim().startsWith('sk-ant-'));
    if (!result && activeProvider !== 'claude' && activeProvider !== 'anthropic' && claudeKey) {
      try {
        console.log('[callLLM] Falling back to Claude...');
        result = await callClaude(claudeKey.trim(), systemPrompt, userPrompt);
      } catch (claudeErr) {
        console.warn('[callLLM] Claude fallback failed:', claudeErr.message);
      }
    }

    // Fallback 1: Try Gemini if a Gemini key is available
    const geminiKey = [process.env.GEMINI_API_KEY, process.env.CRON_LLM_KEY, process.env.LLM_KEY, key]
      .find((k) => k && typeof k === 'string' && !k.trim().startsWith('sk-ant-') && !k.trim().startsWith('sk-proj-') && !k.trim().startsWith('gsk_'));
    if (!result && activeProvider !== 'gemini' && geminiKey) {
      try {
        console.log('[callLLM] Falling back to Gemini...');
        result = await callGemini(geminiKey.trim(), systemPrompt, userPrompt);
      } catch (geminiErr) {
        console.warn('[callLLM] Gemini fallback failed:', geminiErr.message);
      }
    }

    // Fallback 2: Try Groq (Llama 3.3 70B) if a Groq key is available
    const groqKey = [process.env.CRON_GROQ_KEY, process.env.GROQ_API_KEY, process.env.VITE_GROQ_KEY, process.env.GROQ_KEY, key]
      .find((k) => k && typeof k === 'string' && k.trim().startsWith('gsk_'));
    if (!result && activeProvider !== 'groq' && groqKey) {
      try {
        console.log('[callLLM] Falling back to Groq Llama 3.3 70B...');
        result = await callGroq(groqKey.trim(), systemPrompt, userPrompt);
      } catch (groqErr) {
        console.warn('[callLLM] Groq fallback failed:', groqErr.message);
      }
    }

    // Fallback 3: Try OpenAI if an OpenAI key is available
    const openaiKey = process.env.OPENAI_API_KEY || (key && key.startsWith('sk-proj-') ? key : null);
    if (!result && activeProvider !== 'openai' && openaiKey) {
      try {
        console.log('[callLLM] Falling back to OpenAI...');
        result = await callOpenAI(openaiKey, systemPrompt, userPrompt);
      } catch (openaiErr) {
        console.warn('[callLLM] OpenAI fallback failed:', openaiErr.message);
      }
    }

    if (!result) {
      timer?.end(label);
      throw primaryErr;
    }
  }
  timer?.end(label);
  return result; /* { text: string, usage: { input_tokens, output_tokens } } */
}

async function callGemini(key, systemPrompt, userPrompt) {
  const models = ['gemini-2.0-flash', 'gemini-1.5-flash'];
  let lastErr = null;

  for (const model of models) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`;
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ parts: [{ text: userPrompt }] }],
          generationConfig: {
            responseMimeType: 'application/json',
            maxOutputTokens: 8192,
            thinkingConfig: {
              thinkingBudget: 0,
            },
          },
        }),
        signal: AbortSignal.timeout(150000),
      });

      if (!response.ok) {
        const errBody = await response.json().catch(() => ({}));
        throw Object.assign(
          new Error(`Gemini API error (${model}): ${errBody.error?.message || response.statusText}`),
          { status: response.status }
        );
      }

      const data = await response.json();
      const parts = data.candidates?.[0]?.content?.parts;
      if (Array.isArray(parts)) {
        const textPart = parts.find((p) => typeof p.text === 'string' && !p.thought);
        if (textPart) {
          const usage = data.usageMetadata
            ? {
                input_tokens: data.usageMetadata.promptTokenCount || 0,
                output_tokens: data.usageMetadata.candidatesTokenCount || 0,
              }
            : null;
          return { text: textPart.text, usage };
        }
      }
      throw new Error(`Gemini (${model}) returned no text content.`);
    } catch (err) {
      lastErr = err;
      if (model === models[models.length - 1]) throw lastErr;
    }
  }

  throw lastErr || new Error('Gemini API call failed.');
}

async function callClaude(key, systemPrompt, userPrompt) {
  const candidateKeys = Array.from(new Set(
    [
      key && typeof key === 'string' && key.trim().startsWith('sk-ant-') ? key.trim() : null,
      process.env.ANTHROPIC_API_KEY?.trim(),
      process.env.CRON_LLM_KEY?.trim()?.startsWith('sk-ant-') ? process.env.CRON_LLM_KEY.trim() : null,
      process.env.LLM_KEY?.trim()?.startsWith('sk-ant-') ? process.env.LLM_KEY.trim() : null,
      key && typeof key === 'string' ? key.trim() : null,
    ].filter(Boolean)
  ));

  const models = VALID_CLAUDE_MODELS;
  let lastErr = null;

  for (const activeKey of candidateKeys) {
    for (const model of models) {
      const maxTokens = model === 'claude-3-haiku-20240307' ? 4096 : 8192;
      let response;
      try {
        response = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': activeKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model,
            max_tokens: maxTokens,
            system: systemPrompt,
            messages: [{ role: 'user', content: userPrompt }],
          }),
          signal: AbortSignal.timeout(150000),
        });
      } catch (netErr) {
        lastErr = netErr;
        console.warn(`[callClaude] Network error with model ${model}:`, netErr.message);
        continue;
      }

      if (response.ok) {
        const data = await response.json().catch(() => ({}));
        if (data.stop_reason === 'max_tokens') {
          console.warn(`[callClaude] Output reached max_tokens (${maxTokens}) ceiling with model ${model}. Response was truncated by Anthropic.`);
        }

        const textBlocks = data.content?.filter((b) => b.type === 'text' && typeof b.text === 'string') || [];
        let fullText = textBlocks.map((b) => b.text).join('\n').trim();

        if (!fullText && Array.isArray(data.content)) {
          for (const block of data.content) {
            if (typeof block.text === 'string' && block.text.trim()) {
              fullText = block.text.trim();
              break;
            }
            if (typeof block.thinking === 'string' && block.thinking.trim() && block.thinking.includes('{')) {
              fullText = block.thinking.trim();
              break;
            }
          }
        }

        if (fullText) {
          const usage = data.usage
            ? {
                input_tokens: data.usage.input_tokens || 0,
                output_tokens: data.usage.output_tokens || 0,
              }
            : null;
          return { text: fullText, usage, stopReason: data.stop_reason };
        }

        console.warn(`[callClaude] Model ${model} returned HTTP 200 with no text content. stop_reason: ${data.stop_reason}, block types: ${data.content?.map(c => c.type).join(', ')}`);
        lastErr = new Error(`Claude model ${model} returned no text content (stop_reason: ${data.stop_reason || 'unknown'})`);
        continue;
      }

      const errBody = await response.json().catch(() => ({}));
      const detail = errBody.error?.message || response.statusText;
      lastErr = Object.assign(
        new Error(`Claude API error (${model}): ${detail}`),
        { status: response.status }
      );
      if (response.status === 404 || response.status === 400 || response.status === 529 || response.status === 503) {
        continue;
      }
      if (response.status === 401 || response.status === 403) {
        // Invalid key: break inner model loop to try next candidate key if available
        break;
      }
      throw lastErr;
    }
  }

  throw lastErr || new Error('Claude API request failed.');
}

async function callGroq(key, systemPrompt, userPrompt) {
  const activeKey = (key && key.startsWith('gsk_'))
    ? key
    : (process.env.CRON_GROQ_KEY || process.env.GROQ_API_KEY || process.env.VITE_GROQ_KEY || process.env.GROQ_KEY || key);
  const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${activeKey}`,
    },
    body: JSON.stringify({
      model: 'llama-3.3-70b-versatile',
      response_format: { type: 'json_object' },
      max_tokens: 8192,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    }),
    signal: AbortSignal.timeout(120000),
  });

  if (!response.ok) {
    const errBody = await response.json().catch(() => ({}));
    throw Object.assign(
      new Error(`Groq LLM error: ${errBody.error?.message || response.statusText}`),
      { status: response.status }
    );
  }

  const data = await response.json();
  const text = data.choices?.[0]?.message?.content || '';
  const usage = data.usage
    ? {
        input_tokens: data.usage.prompt_tokens || 0,
        output_tokens: data.usage.completion_tokens || 0,
      }
    : null;
  return { text, usage };
}

async function callOpenAI(key, systemPrompt, userPrompt) {
  const response = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({
      model: 'gpt-4o-mini',
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    }),
    signal: AbortSignal.timeout(150000),
  });

  if (!response.ok) {
    const errBody = await response.json().catch(() => ({}));
    throw Object.assign(
      new Error(`OpenAI API error: ${errBody.error?.message || response.statusText}`),
      { status: response.status }
    );
  }

  const data = await response.json();
  const text = data.choices?.[0]?.message?.content || '';
  const usage = data.usage
    ? {
        input_tokens: data.usage.prompt_tokens || 0,
        output_tokens: data.usage.completion_tokens || 0,
      }
    : null;
  return { text, usage };
}

/* ════════════════════════════════════════════════════════════════
   JSON extraction
   ════════════════════════════════════════════════════════════════ */

export function extractJSON(text) {
  if (!text) throw new Error('LLM returned an empty response.');
  let str = text
    .replace(/```json/gi, '')
    .replace(/```/g, '')
    .trim();

  const firstBrace = str.indexOf('{');
  const lastBrace = str.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
    str = str.slice(firstBrace, lastBrace + 1);
  }

  /* Step 1: Direct JSON parse */
  try {
    return JSON.parse(str);
  } catch {}

  /* Step 2: Trailing comma cleanup */
  let repaired = str.replace(/,\s*([}\]])/g, '$1');
  try {
    return JSON.parse(repaired);
  } catch {}

  /* Step 3: Unquoted string value repair (e.g. "company": AeroVironm" -> "company": "AeroVironm") */
  try {
    let unquotedFixed = repaired.replace(/:\s*(?!(?:true|false|null|-?\d+(?:\.\d+)?)\b)([A-Za-z][^,\{\}\[\]"\r\n]*?)(?=\s*[,}\]\n])/g, ': "$1"');
    unquotedFixed = unquotedFixed.replace(/:\s*([A-Za-z0-9_\-\. ]+)"/g, ': "$1"');
    return JSON.parse(unquotedFixed);
  } catch {}

  /* Step 4: Fast regex missing bracket repair (}\n}) */
  let repairedBracket = repaired.replace(/\}\s*\}$/, '}\n  ]\n}');
  try {
    return JSON.parse(repairedBracket);
  } catch {}

  /* Step 5: Full character scanner & stack auto-balancer */
  let out = '';
  let inString = false;
  let isEscaped = false;
  let stack = [];

  for (let i = 0; i < str.length; i++) {
    const char = str[i];
    if (inString) {
      if (char === '\n') { out += '\\n'; continue; }
      if (char === '\r') { out += '\\r'; continue; }
      if (char === '\t') { out += '\\t'; continue; }
      if (char === '\\') { isEscaped = !isEscaped; out += char; }
      else if (char === '"') {
        if (isEscaped) { out += char; isEscaped = false; }
        else {
          const rest = str.slice(i + 1).trimStart();
          const nextChar = rest[0];
          if (!nextChar || [',', '}', ']', ':'].includes(nextChar)) {
            inString = false;
            out += char;
          } else {
            out += '\\"';
          }
        }
      } else { isEscaped = false; out += char; }
    } else {
      if (char === '"') { inString = true; out += char; }
      else if (char === '{' || char === '[') { stack.push(char === '{' ? '}' : ']'); out += char; }
      else if (char === ']') {
        if (stack.length > 0 && stack[stack.length - 1] === ']') stack.pop();
        out += char;
      } else if (char === '}') {
        if (stack.length > 0 && stack[stack.length - 1] === ']') {
          stack.pop();
          out += '\n  ]\n';
        }
        if (stack.length > 0 && stack[stack.length - 1] === '}') {
          stack.pop();
        }
        out += char;
      } else { out += char; }
    }
  }
  if (inString) out += '"';
  out = out.replace(/,\s*$/, '');
  while (stack.length > 0) { out += '\n' + stack.pop(); }
  out = out.replace(/,\s*([}\]])/g, '$1');

  try {
    return JSON.parse(out);
  } catch {}

  /* Step 6: Bulletproof regex-based pick block extraction fallback */
  console.log('[extractJSON] Running regex fallback block extraction...');
  const guestMatch = str.match(/"guest"\s*:\s*"([^"]+)"/) || str.match(/"guest"\s*:\s*([A-Za-z0-9_\- ]+)/);
  const hostMatch = str.match(/"host"\s*:\s*"([^"]+)"/) || str.match(/"host"\s*:\s*([A-Za-z0-9_\- ]+)/);
  
  const picks = [];
  const pickRegex = /{\s*"ticker"\s*:\s*"([^"]+)"[\s\S]*?"company"\s*:\s*"?([^",\n\}]+)"?[\s\S]*?"reasoning"\s*:\s*"([^"]+)"/g;
  let match;
  while ((match = pickRegex.exec(str)) !== null) {
    picks.push({
      ticker: match[1].trim(),
      company: match[2].trim().replace(/^"|"$/g, ''),
      reasoning: match[3].trim(),
    });
  }

  if (picks.length > 0) {
    return {
      guest: guestMatch ? guestMatch[1].trim() : 'Market Analyst',
      host: hostMatch ? hostMatch[1].trim() : '',
      picks: picks,
    };
  }

  const parseErr = new Error(`JSON malformed`);
  parseErr.rawText = out || str;
  throw parseErr;
}

/**
 * Non-blocking cleanup of stale digest jobs older than N days (default 14 days).
 */
export async function pruneStaleJobs(supabase, days = 90) {
  try {
    const cutoffDate = new Date(Date.now() - days * 86400 * 1000).toISOString().split('T')[0];
    await supabase
      .from('digest_jobs')
      .delete()
      .neq('status', 'complete')
      .lt('episode_date', cutoffDate);
  } catch (err) {
    console.warn('[pipeline] Prune stale jobs error:', err.message);
  }
}

/* ════════════════════════════════════════════════════════════════
   Preserved 3rd-Party Volunteer Proxy Extraction Code (Inactive)
   Kept for future offline or optional deep-fallback use.
   ════════════════════════════════════════════════════════════════ */
export async function _fetchViaProxiesInactive(videoId) {
  const proxyHosts = [
    { type: 'piped', url: 'https://pipedapi.kavin.rocks' },
    { type: 'piped', url: 'https://pipedapi.leptons.xyz' },
    { type: 'piped', url: 'https://pipedapi.syncp.link' },
    { type: 'piped', url: 'https://piped-api.lunar.icu' },
    { type: 'piped', url: 'https://api-piped.mha.fi' },
    { type: 'invidious', url: 'https://inv.tux.zone' },
    { type: 'invidious', url: 'https://invidious.nerdvpn.de' },
    { type: 'invidious', url: 'https://vid.puppycraft.me' },
  ];

  for (const host of proxyHosts) {
    try {
      if (host.type === 'piped') {
        const res = await fetch(`${host.url}/streams/${videoId}`, {
          headers: { 'User-Agent': 'Mozilla/5.0' },
          signal: AbortSignal.timeout(5000),
        });
        if (res.ok) {
          const data = await res.json().catch(() => null);
          const subs = data?.subtitles || [];
          const enSub = subs.find((s) => s.code === 'en' && s.autoGenerated) || subs.find((s) => s.code?.startsWith('en'));
          if (enSub && enSub.url) {
            const subRes = await fetch(enSub.url, { signal: AbortSignal.timeout(5000) });
            if (subRes.ok) {
              const subData = await subRes.json().catch(() => null);
              if (Array.isArray(subData) && subData.length > 5) {
                const text = subData.map((item) => item.utf8 || item.text || '').filter(Boolean).join(' ');
                if (text.length >= 200) return text;
              } else if (typeof subData === 'object' && subData?.events) {
                const text = subData.events
                  .filter((e) => e.segs)
                  .map((e) => e.segs.map((s) => s.utf8 || '').join(''))
                  .filter(Boolean)
                  .join(' ');
                if (text.length >= 200) return text;
              }
            }
          }
        }
      } else if (host.type === 'invidious') {
        const res = await fetch(`${host.url}/api/v1/captions/${videoId}`, {
          headers: { 'User-Agent': 'Mozilla/5.0' },
          signal: AbortSignal.timeout(5000),
        });
        if (res.ok) {
          const data = await res.json().catch(() => null);
          const captions = data?.captions || [];
          const enCap = captions.find((c) => c.languageCode === 'en');
          if (enCap && enCap.url) {
            const capUrl = enCap.url.startsWith('http') ? enCap.url : `${host.url}${enCap.url}`;
            const capRes = await fetch(capUrl, { signal: AbortSignal.timeout(5000) });
            if (capRes.ok) {
              const vttText = await capRes.text();
              const cleanLines = vttText
                .split('\n')
                .filter((line) => !line.includes('-->') && !line.startsWith('WEBVTT') && line.trim() !== '')
                .map((line) => line.replace(/<[^>]+>/g, '').trim())
                .filter(Boolean);
              const text = cleanLines.join(' ');
              if (text.length >= 200) return text;
            }
          }
        }
      }
    } catch {
      /* continue to next proxy host */
    }
  }
  return '';
}
