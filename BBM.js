import axios from 'axios';
import https from 'https';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const TELEGRAM_BOT_TOKEN = process.env.BOT_TOKEN;
const TELEGRAM_CHAT_ID = process.env.CHAT_ID;
const OKX_BASE_URL = 'https://www.okx.com';

// Ép sử dụng IPv4 để tránh lỗi ENETUNREACH khi kết nối Telegram trên GitHub Actions
const ipv4Agent = new https.Agent({ family: 4, keepAlive: true });

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DB_FILE = path.join(__dirname, 'sent_ema.json');

// Cấu hình thời gian Cooldown / Countdown 3H riêng cho Long và Short
const COUNTDOWN_3H = 3 * 60 * 60 * 1000;

// Cấu hình các ngưỡng điều kiện chung (15m)
const MIN_VOL_24H = 2_000_000;             // Volume 24h > 2 triệu USDT
const MIN_HBB_PERCENT = 2.5;               // Hbb nến số 1 > 2.5%
const MIN_DIFF_EMA20 = -0.5;               // diffema20 (15m) > -0.5%
const MAX_DIFF_EMA20 = 0.5;                // diffema20 (15m) < 0.5%

// Ngưỡng chênh lệch % EMA20 khung 1H giữa nến số 1 và nến số 10
const MIN_DIFF_EMA10_1H = -1.0;            // diffema10_1H > -1%
const MAX_DIFF_EMA10_1H = 1.0;             // diffema10_1H < 1%

// Ngưỡng chênh lệch % Hbb giữa nến 1-10 và nến 10-20
const MIN_HBB_CHANGE = -20.0;              // > -20%
const MAX_HBB_CHANGE = 20.0;               // < 20%

// Ngưỡng đóng lệnh
const MAX_BBD_CLOSE_SHORT = 0.5;           // bbd < 0.5% -> Đóng Short
const MIN_BBT_CLOSE_LONG = -0.5;           // bbt > -0.5% -> Đóng Long

// Thông số chỉ báo kỹ thuật
const EMA20_PERIOD = 20;
const BB_PERIOD = 20;
const BB_STD_DEV = 2;
const ATR_PERIOD = 14;
const ATR_MULTIPLIER = 4;                  // Ngưỡng biến động 4 lần ATR
const RECENT_CANDLES_CHECK = 5;            // Kiểm tra biến động giá trong 5 nến gần nhất

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Dọn dẹp log hết hạn sau 3H cho các key SHORT và LONG riêng biệt
function cleanExpiredLogs(logData) {
  const now = Date.now();
  const cleanedLog = {};

  const validSuffixes = [
    '_SHORT_SIGNAL',
    '_SHORT_TRACKER',
    '_SHORT_CLOSE_ALERT',
    '_LONG_SIGNAL',
    '_LONG_TRACKER',
    '_LONG_CLOSE_ALERT'
  ];

  for (const [key, timestamp] of Object.entries(logData)) {
    if (validSuffixes.some((suffix) => key.endsWith(suffix))) {
      if (now - timestamp < COUNTDOWN_3H) {
        cleanedLog[key] = timestamp;
      }
    }
  }

  return cleanedLog;
}

function loadSentLog() {
  try {
    if (fs.existsSync(DB_FILE)) {
      const data = fs.readFileSync(DB_FILE, 'utf8');
      const rawLog = data.trim() ? JSON.parse(data) : {};
      const cleanedLog = cleanExpiredLogs(rawLog);
      if (Object.keys(cleanedLog).length !== Object.keys(rawLog).length) {
        fs.writeFileSync(DB_FILE, JSON.stringify(cleanedLog, null, 2), 'utf8');
      }
      return cleanedLog;
    }
  } catch (e) {
    console.error('Lỗi khi đọc sent_ema.json:', e.message);
  }
  return {};
}

function saveSentLog(logData) {
  try {
    const cleanedLog = cleanExpiredLogs(logData);
    fs.writeFileSync(DB_FILE, JSON.stringify(cleanedLog, null, 2), 'utf8');
  } catch (e) {
    console.error('Lỗi khi lưu sent_ema.json:', e.message);
  }
}

// Tính chuỗi giá trị EMA cho toàn bộ mảng closes (thứ tự cũ -> mới)
function calculateEMAArray(closes, period) {
  const emaArray = new Array(closes.length).fill(null);
  if (closes.length < period) return emaArray;

  let sum = 0;
  for (let i = 0; i < period; i++) {
    sum += closes[i];
  }
  let ema = sum / period;
  emaArray[period - 1] = ema;

  const multiplier = 2 / (period + 1);
  for (let i = period; i < closes.length; i++) {
    ema = (closes[i] - ema) * multiplier + ema;
    emaArray[i] = ema;
  }

  return emaArray;
}

// Tính chuỗi Bollinger Bands (Upper, Middle, Lower) cho toàn bộ mảng nến (thứ tự cũ -> mới)
function calculateBBArray(closedCandlesChronological, period = 20, multiplier = 2) {
  const bbArray = new Array(closedCandlesChronological.length).fill(null);
  if (closedCandlesChronological.length < period) return bbArray;

  const closes = closedCandlesChronological.map((c) => parseFloat(c[4]));

  for (let i = period - 1; i < closes.length; i++) {
    const slice = closes.slice(i - period + 1, i + 1);
    const sum = slice.reduce((acc, val) => acc + val, 0);
    const sma = sum / period;

    const variance = slice.reduce((acc, val) => acc + Math.pow(val - sma, 2), 0) / period;
    const stdDev = Math.sqrt(variance);

    bbArray[i] = {
      upper: sma + multiplier * stdDev,
      middle: sma,
      lower: sma - multiplier * stdDev
    };
  }

  return bbArray;
}

// Tính chuỗi ATR (Average True Range) theo chuẩn Wilder (thứ tự cũ -> mới)
function calculateATRArray(closedCandlesChronological, period = 14) {
  const len = closedCandlesChronological.length;
  const atrArray = new Array(len).fill(null);
  if (len <= period) return atrArray;

  const trArray = new Array(len).fill(0);
  for (let i = 1; i < len; i++) {
    const high = parseFloat(closedCandlesChronological[i][2]);
    const low = parseFloat(closedCandlesChronological[i][3]);
    const prevClose = parseFloat(closedCandlesChronological[i - 1][4]);

    const tr = Math.max(
      high - low,
      Math.abs(high - prevClose),
      Math.abs(low - prevClose)
    );
    trArray[i] = tr;
  }

  let sumTR = 0;
  for (let i = 1; i <= period; i++) {
    sumTR += trArray[i];
  }
  let atr = sumTR / period;
  atrArray[period] = atr;

  for (let i = period + 1; i < len; i++) {
    atr = (atr * (period - 1) + trArray[i]) / period;
    atrArray[i] = atr;
  }

  return atrArray;
}

// Lấy danh sách USDT-SWAP và lọc Volume 24h > 2M USDT
async function getFilteredMarkets() {
  let totalSwaps = 0;
  const targetCoins = [];

  try {
    const url = `${OKX_BASE_URL}/api/v5/market/tickers?instType=SWAP`;
    const res = await axios.get(url, { timeout: 10000 });
    if (!res.data || res.data.code !== '0') {
      return { totalSwaps, targetCoins };
    }

    const tickers = res.data.data.filter((item) => item.instId.endsWith('-USDT-SWAP'));
    totalSwaps = tickers.length;

    for (const item of tickers) {
      const last = parseFloat(item.last || 0);
      const volCoin = parseFloat(item.volCcy24h || 0);
      const volUsdt = volCoin * last;

      if (volUsdt <= MIN_VOL_24H) continue;

      targetCoins.push({ instId: item.instId, volUsdt });
    }

    return { totalSwaps, targetCoins };
  } catch (error) {
    console.error('Lỗi khi lấy danh sách Tickers OKX:', error.message);
    return { totalSwaps, targetCoins };
  }
}

async function getCandles(symbol, bar = '15m', limit = 100) {
  try {
    const url = `${OKX_BASE_URL}/api/v5/market/candles?instId=${symbol}&bar=${bar}&limit=${limit}`;
    const res = await axios.get(url, { timeout: 10000 });
    if (!res.data || res.data.code !== '0' || !Array.isArray(res.data.data)) {
      return null;
    }
    return res.data.data;
  } catch (error) {
    return null;
  }
}

// Kiểm tra điều kiện nến 1H: -1% < diffema10_1H < 1%
// diffema10_1H = chênh lệch % giữa EMA20 nến 1H vừa đóng (số 1) và EMA20 nến 1H số 10
async function check1HEmaFilter(symbol) {
  const candles1H = await getCandles(symbol, '1H', 100);
  // Cần ít nhất 1 nến đang chạy + 20 nến đóng (để tính EMA20) + 9 nến lùi về nến số 10
  if (!candles1H || candles1H.length < EMA20_PERIOD + 12) {
    return { pass: false, diffEma10_1H: null };
  }

  // candles1H[0] là nến 1H đang chạy; candles1H.slice(1) là các nến 1H đã đóng (mới -> cũ)
  const closed1HChronological = [...candles1H.slice(1)].reverse(); // cũ -> mới
  const closes1H = closed1HChronological.map((c) => parseFloat(c[4]));
  const ema20Series1H = calculateEMAArray(closes1H, EMA20_PERIOD);

  const idx1 = closed1HChronological.length - 1; // Nến 1H số 1 (vừa đóng)
  const idx10 = idx1 - 9;                        // Nến 1H số 10

  const ema20Candle1 = ema20Series1H[idx1];
  const ema20Candle10 = ema20Series1H[idx10];

  if (!ema20Candle1 || ema20Candle1 <= 0 || !ema20Candle10 || ema20Candle10 <= 0) {
    return { pass: false, diffEma10_1H: null };
  }

  const diffEma10_1H = ((ema20Candle1 - ema20Candle10) / ema20Candle10) * 100;
  const pass = diffEma10_1H > MIN_DIFF_EMA10_1H && diffEma10_1H < MAX_DIFF_EMA10_1H;

  return { pass, diffEma10_1H };
}

// Gửi tin nhắn dạng văn bản thuần (không dùng parse_mode) để loại bỏ hoàn toàn lỗi ký tự
async function sendTelegramMessage(message, retries = 2) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    console.error('\n❌ [TELEGRAM ERROR] Thiếu cấu hình BOT_TOKEN hoặc CHAT_ID\n');
    return false;
  }

  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`;

  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      await axios.post(
        url,
        {
          chat_id: TELEGRAM_CHAT_ID,
          text: message,
          disable_web_page_preview: true
        },
        {
          timeout: 15000,
          httpsAgent: ipv4Agent
        }
      );
      return true;
    } catch (err) {
      const errDesc = err.response ? JSON.stringify(err.response.data) : err.message;
      console.error(`Lỗi gửi Telegram (lần ${attempt}/${retries}):`, errDesc);

      if (attempt < retries) {
        await sleep(1500);
      }
    }
  }

  return false;
}

// =========================================================================
// HÀM QUÉT TỔNG HỢP: NẾN 15M -> LỌC 1H (diffema10_1H) -> BÁO LONG/SHORT
// =========================================================================
async function runScanner() {
  console.log('=== BẮT ĐẦU QUÉT TÍN HIỆU 15M + LỌC 1H LONG & SHORT (COUNTDOWN 3H) ===\n');

  const currentTime = Date.now();
  const { totalSwaps, targetCoins } = await getFilteredMarkets();
  const initialLog = loadSentLog();

  const counts = {
    totalSwaps,
    afterVol24h: targetCoins.length,
    after15MFilters: 0,
    after1HFilter: 0,
    shortOpened: 0,
    longOpened: 0,
    shortClosed: 0,
    longClosed: 0
  };

  // Tạo tập hợp tất cả coin cần kiểm tra (coin đạt Vol > 2M + coin đang trong countdown 3H Long hoặc Short)
  const symbolMap = new Map();
  for (const coin of targetCoins) {
    symbolMap.set(coin.instId, coin);
  }
  for (const key of Object.keys(initialLog)) {
    if (key.endsWith('_SHORT_TRACKER') || key.endsWith('_LONG_TRACKER')) {
      const sym = key.replace('_SHORT_TRACKER', '').replace('_LONG_TRACKER', '');
      if (!symbolMap.has(sym)) {
        symbolMap.set(sym, { instId: sym, volUsdt: 0 });
      }
    }
  }

  for (const coin of symbolMap.values()) {
    const symbol = coin.instId;
    const coinName = symbol.replace('-USDT-SWAP', '');
    const shortLink = `okx.com/trade-swap/${symbol.toLowerCase()}`;

    const latestLog = loadSentLog();
    const shortTrackerTime = latestLog[`${symbol}_SHORT_TRACKER`] || 0;
    const longTrackerTime = latestLog[`${symbol}_LONG_TRACKER`] || 0;

    const isTrackingShort =
      shortTrackerTime > 0 && currentTime - shortTrackerTime < COUNTDOWN_3H;
    const isTrackingLong =
      longTrackerTime > 0 && currentTime - longTrackerTime < COUNTDOWN_3H;

    // Gọi nến 15m (cần ít nhất 20 + 20 = 40 nến đóng để tính BB ở nến số 20)
    const candles15M = await getCandles(symbol, '15m', 100);
    if (!candles15M || candles15M.length < BB_PERIOD + 25) {
      await sleep(40);
      continue;
    }

    // candles15M[0] là nến đang chạy; candles15M.slice(1) là các nến 15m đã đóng (mới -> cũ)
    const closed15MNewestFirst = candles15M.slice(1);
    const closed15MChronological = [...closed15MNewestFirst].reverse(); // Thứ tự cũ -> mới
    const closesChronological = closed15MChronological.map((c) => parseFloat(c[4]));

    const ema20Series = calculateEMAArray(closesChronological, EMA20_PERIOD);
    const bbSeries = calculateBBArray(closed15MChronological, BB_PERIOD, BB_STD_DEV);
    const atrSeries = calculateATRArray(closed15MChronological, ATR_PERIOD);

    const idx1 = closed15MChronological.length - 1;  // Nến số 1 (vừa đóng gần nhất)
    const idx10 = idx1 - 9;                          // Nến số 10
    const idx20 = idx1 - 19;                         // Nến số 20 (trong 20 nến gần nhất)

    const candle1 = closed15MChronological[idx1];
    const lastHigh = parseFloat(candle1[2]);
    const lastLow = parseFloat(candle1[3]);

    const bb1 = bbSeries[idx1];
    const bb10 = bbSeries[idx10];
    const bb20 = bbSeries[idx20];

    const ema20Candle1 = ema20Series[idx1];
    const ema20Candle20 = ema20Series[idx20];
    const currentATR = atrSeries[idx1];

    if (
      !bb1 || bb1.lower <= 0 || bb1.upper <= 0 ||
      !bb10 || bb10.lower <= 0 ||
      !bb20 || bb20.lower <= 0 ||
      !ema20Candle1 || ema20Candle1 <= 0 ||
      !ema20Candle20 || ema20Candle20 <= 0 ||
      !currentATR || currentATR <= 0
    ) {
      await sleep(40);
      continue;
    }

    // Tính Hbb tại nến số 1, số 10, số 20
    const hbb1 = ((bb1.upper - bb1.lower) / bb1.lower) * 100;
    const hbb10 = ((bb10.upper - bb10.lower) / bb10.lower) * 100;
    const hbb20 = ((bb20.upper - bb20.lower) / bb20.lower) * 100;

    if (hbb10 <= 0 || hbb20 <= 0) {
      await sleep(40);
      continue;
    }

    // Tính diffema20, Hbb110, Hbb1020, bbt, bbd
    const diffEma20Percent = ((ema20Candle1 - ema20Candle20) / ema20Candle20) * 100;
    const hbb110Percent = ((hbb1 - hbb10) / hbb10) * 100;
    const hbb1020Percent = ((hbb10 - hbb20) / hbb20) * 100;

    const bbtPercent = ((lastHigh - bb1.upper) / bb1.upper) * 100;
    const bbdPercent = ((lastLow - bb1.lower) / bb1.lower) * 100;

    // ---------------------------------------------------------------------
    // BƯỚC 1: LỌC MỞ LỆNH MỚI (CHỈ XÉT COIN ĐẠT VOLUME 24H > 2M)
    // ---------------------------------------------------------------------
    if (coin.volUsdt > MIN_VOL_24H) {
      const passHbb = hbb1 > MIN_HBB_PERCENT;
      const passDiffEma20 =
        diffEma20Percent > MIN_DIFF_EMA20 && diffEma20Percent < MAX_DIFF_EMA20;
      const passHbb110 =
        hbb110Percent > MIN_HBB_CHANGE && hbb110Percent < MAX_HBB_CHANGE;
      const passHbb1020 =
        hbb1020Percent > MIN_HBB_CHANGE && hbb1020Percent < MAX_HBB_CHANGE;

      if (passHbb && passDiffEma20 && passHbb110 && passHbb1020) {
        counts.after15MFilters++;

        // Kiểm tra biến động giá 5 nến gần nhất (từ nến số 1 đến nến số 5) so với 4 * ATR
        let hasUpSpikeOver4ATR = false;
        let hasDownSpikeUnderMinus4ATR = false;

        for (let k = 0; k < RECENT_CANDLES_CHECK; k++) {
          const cIdx = idx1 - k;
          const cOpen = parseFloat(closed15MChronological[cIdx][1]);
          const cClose = parseFloat(closed15MChronological[cIdx][4]);
          const cATR = atrSeries[cIdx] || currentATR;
          const priceMove = cClose - cOpen;

          if (priceMove > ATR_MULTIPLIER * cATR) {
            hasUpSpikeOver4ATR = true;
          }
          if (priceMove < -ATR_MULTIPLIER * cATR) {
            hasDownSpikeUnderMinus4ATR = true;
          }
        }

        const isShortCandidate = bbtPercent > 0 && !hasUpSpikeOver4ATR;
        const isLongCandidate = bbdPercent < 0 && !hasDownSpikeUnderMinus4ATR;

        // Chỉ gọi API nến 1H khi coin đã thỏa điều kiện tín hiệu Short hoặc Long trên 15m
        if (isShortCandidate || isLongCandidate) {
          const { pass: pass1H, diffEma10_1H } = await check1HEmaFilter(symbol);

          if (pass1H) {
            counts.after1HFilter++;
            const formatSign = (num) => `${num >= 0 ? '+' : ''}${num.toFixed(2)}%`;

            // --- NHÁNH BÁO SHORT ---
            if (isShortCandidate) {
              const shortSignalKey = `${symbol}_SHORT_SIGNAL`;
              const shortTrackerKey = `${symbol}_SHORT_TRACKER`;
              const currentLog = loadSentLog();
              const lastShortSent = currentLog[shortSignalKey] || 0;

              if (currentTime - lastShortSent >= COUNTDOWN_3H) {
                currentLog[shortSignalKey] = currentTime;
                currentLog[shortTrackerKey] = currentTime;
                saveSentLog(currentLog);

                console.log(
                  `[SHORT 15M] ${coinName} | diffema20: ${formatSign(diffEma20Percent)} | diffema10_1H: ${formatSign(diffEma10_1H)} | Hbb: ${hbb1.toFixed(2)}% | Hbb110: ${formatSign(hbb110Percent)} | Hbb1020: ${formatSign(hbb1020Percent)}`
                );

                const msg =
                  `SHORT ${coinName} (15m)\n` +
                  `diffema20: ${formatSign(diffEma20Percent)}\n` +
                  `diffema10_1H: ${formatSign(diffEma10_1H)}\n` +
                  `Hbb: ${hbb1.toFixed(2)}%\n` +
                  `Hbb110: ${formatSign(hbb110Percent)}\n` +
                  `Hbb1020: ${formatSign(hbb1020Percent)}\n` +
                  `Link: ${shortLink}`;

                const sent = await sendTelegramMessage(msg);
                if (sent) counts.shortOpened++;
              }
            }

            // --- NHÁNH BÁO LONG ---
            if (isLongCandidate) {
              const longSignalKey = `${symbol}_LONG_SIGNAL`;
              const longTrackerKey = `${symbol}_LONG_TRACKER`;
              const currentLog = loadSentLog();
              const lastLongSent = currentLog[longSignalKey] || 0;

              if (currentTime - lastLongSent >= COUNTDOWN_3H) {
                currentLog[longSignalKey] = currentTime;
                currentLog[longTrackerKey] = currentTime;
                saveSentLog(currentLog);

                console.log(
                  `[LONG 15M] ${coinName} | diffema20: ${formatSign(diffEma20Percent)} | diffema10_1H: ${formatSign(diffEma10_1H)} | Hbb: ${hbb1.toFixed(2)}% | Hbb110: ${formatSign(hbb110Percent)} | Hbb1020: ${formatSign(hbb1020Percent)}`
                );

                const msg =
                  `LONG ${coinName} (15m)\n` +
                  `diffema20: ${formatSign(diffEma20Percent)}\n` +
                  `diffema10_1H: ${formatSign(diffEma10_1H)}\n` +
                  `Hbb: ${hbb1.toFixed(2)}%\n` +
                  `Hbb110: ${formatSign(hbb110Percent)}\n` +
                  `Hbb1020: ${formatSign(hbb1020Percent)}\n` +
                  `Link: ${shortLink}`;

                const sent = await sendTelegramMessage(msg);
                if (sent) counts.longOpened++;
              }
            }
          }
        }
      }
    }

    // ---------------------------------------------------------------------
    // BƯỚC 2A: KIỂM TRA ĐÓNG LỆNH SHORT (COUNTDOWN 3H & bbd < 0.5%)
    // ---------------------------------------------------------------------
    if (isTrackingShort && bbdPercent < MAX_BBD_CLOSE_SHORT) {
      const currentLog = loadSentLog();
      const trackerTime = currentLog[`${symbol}_SHORT_TRACKER`] || 0;
      const closeAlertKey = `${symbol}_SHORT_CLOSE_ALERT`;
      const lastCloseAlert = currentLog[closeAlertKey] || 0;

      if (trackerTime > 0 && currentTime - trackerTime < COUNTDOWN_3H && lastCloseAlert < trackerTime) {
        currentLog[closeAlertKey] = currentTime;
        saveSentLog(currentLog);

        const formatSign = (num) => `${num >= 0 ? '+' : ''}${num.toFixed(2)}%`;
        console.log(`[DONG SHORT 15M] ${coinName} | bbd: ${formatSign(bbdPercent)}`);

        const msg =
          `DONG LENH SHORT ${coinName} (15m)\n` +
          `diffema20: ${formatSign(diffEma20Percent)}\n` +
          `Hbb: ${hbb1.toFixed(2)}%\n` +
          `Hbb110: ${formatSign(hbb110Percent)}\n` +
          `Hbb1020: ${formatSign(hbb1020Percent)}\n` +
          `bbd: ${formatSign(bbdPercent)}\n` +
          `Link: ${shortLink}`;

        const sent = await sendTelegramMessage(msg);
        if (sent) counts.shortClosed++;
      }
    }

    // ---------------------------------------------------------------------
    // BƯỚC 2B: KIỂM TRA ĐÓNG LỆNH LONG (COUNTDOWN 3H & bbt > -0.5%)
    // ---------------------------------------------------------------------
    if (isTrackingLong && bbtPercent > MIN_BBT_CLOSE_LONG) {
      const currentLog = loadSentLog();
      const trackerTime = currentLog[`${symbol}_LONG_TRACKER`] || 0;
      const closeAlertKey = `${symbol}_LONG_CLOSE_ALERT`;
      const lastCloseAlert = currentLog[closeAlertKey] || 0;

      if (trackerTime > 0 && currentTime - trackerTime < COUNTDOWN_3H && lastCloseAlert < trackerTime) {
        currentLog[closeAlertKey] = currentTime;
        saveSentLog(currentLog);

        const formatSign = (num) => `${num >= 0 ? '+' : ''}${num.toFixed(2)}%`;
        console.log(`[DONG LONG 15M] ${coinName} | bbt: ${formatSign(bbtPercent)}`);

        const msg =
          `DONG LENH LONG ${coinName} (15m)\n` +
          `diffema20: ${formatSign(diffEma20Percent)}\n` +
          `Hbb: ${hbb1.toFixed(2)}%\n` +
          `Hbb110: ${formatSign(hbb110Percent)}\n` +
          `Hbb1020: ${formatSign(hbb1020Percent)}\n` +
          `bbt: ${formatSign(bbtPercent)}\n` +
          `Link: ${shortLink}`;

        const sent = await sendTelegramMessage(msg);
        if (sent) counts.longClosed++;
      }
    }

    await sleep(40);
  }

  console.log('\n--- THỐNG KÊ TỔNG HỢP (NẾN 15M + LỌC 1H - COUNTDOWN 3H) ---');
  console.log(`1. Tổng cặp USDT-SWAP: ${counts.totalSwaps}`);
  console.log(`2. Sau lọc Vol 24h > ${MIN_VOL_24H / 1_000_000}M: ${counts.afterVol24h}`);
  console.log(`3. Sau lọc 15m (Hbb, diffema20, Hbb110, Hbb1020): ${counts.after15MFilters}`);
  console.log(`4. Sau lọc 1H (-1% < diffema10_1H < 1%): ${counts.after1HFilter}`);
  console.log(`5. Đã báo mở SHORT: ${counts.shortOpened}`);
  console.log(`6. Đã báo mở LONG: ${counts.longOpened}`);
  console.log(`7. Đã báo đóng SHORT: ${counts.shortClosed}`);
  console.log(`8. Đã báo đóng LONG: ${counts.longClosed}`);
  console.log('------------------------------------------------------------\n');
}

async function main() {
  try {
    await runScanner();
  } catch (err) {
    console.error('Lỗi trong hàm main():', err.message);
  }
}

main();
