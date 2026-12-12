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

// Cấu hình thời gian Countdown 12H
const COUNTDOWN_12H = 12 * 60 * 60 * 1000;

// Cấu hình lọc Volume 24h
const MIN_VOL_24H = 3_000_000; // Volume 24h > 3 triệu USDT

// Ngưỡng nhánh MỞ LỆNH (nến 5m vừa đóng)
const MIN_BD1_SHORT = 3.0;           // bd1 nến 5m > 3% -> Ứng viên SHORT
const MAX_DIFF_EMA20_10_SHORT = -3.0; // diffema20 của 10 nến 5m < -3% -> Báo SHORT

const MAX_BD1_LONG = -3.0;           // bd1 nến 5m < -3% -> Ứng viên LONG
const MIN_DIFF_EMA20_10_LONG = 3.0;  // diffema20 của 10 nến 5m > 3% -> Báo LONG

// Ngưỡng nhánh ĐÓNG LỆNH (nến 5m vừa đóng, đang trong countdown 12h)
const MAX_BBD_CLOSE_SHORT = 0.5;          // bbd nến 5m < 0.5%
const MIN_DIFF_EMA20_5_CLOSE_SHORT = -1.0; // diffema20 của 5 nến 5m > -1%

const MIN_BBT_CLOSE_LONG = -0.5;          // bbt nến 5m > -0.5%
const MAX_DIFF_EMA20_5_CLOSE_LONG = 1.0;  // diffema20 của 5 nến 5m < 1%

// Thông số chỉ báo kỹ thuật
const EMA20_PERIOD = 20;
const BB_PERIOD = 20;
const BB_STD_DEV = 2;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Dọn dẹp log hết hạn sau 12H
function cleanExpiredLogs(logData) {
  const now = Date.now();
  const cleanedLog = {};

  const validSuffixes = [
    '_LONG_SIGNAL',
    '_LONG_TRACKER',
    '_LONG_CLOSE_ALERT',
    '_SHORT_SIGNAL',
    '_SHORT_TRACKER',
    '_SHORT_CLOSE_ALERT'
  ];

  for (const [key, timestamp] of Object.entries(logData)) {
    if (validSuffixes.some((suffix) => key.endsWith(suffix))) {
      if (now - timestamp < COUNTDOWN_12H) {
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

// Tính % thay đổi EMA20 qua N nến gần nhất
function calculateDiffEMA20(emaSeries, lookbackCandles) {
  const lastIdx = emaSeries.length - 1;
  const prevIdx = lastIdx - lookbackCandles;
  if (prevIdx < 0) return null;

  const currentEma = emaSeries[lastIdx];
  const prevEma = emaSeries[prevIdx];
  if (!currentEma || !prevEma || prevEma <= 0) return null;

  return ((currentEma - prevEma) / prevEma) * 100;
}

// Tính Bollinger Bands tại nến vừa đóng (thứ tự cũ -> mới)
function calculateLatestBB(closedCandlesChronological, period = 20, multiplier = 2) {
  if (closedCandlesChronological.length < period) return null;

  const recentCandles = closedCandlesChronological.slice(-period);
  const closes = recentCandles.map((c) => parseFloat(c[4]));

  const sum = closes.reduce((acc, val) => acc + val, 0);
  const sma = sum / period;

  const variance = closes.reduce((acc, val) => acc + Math.pow(val - sma, 2), 0) / period;
  const stdDev = Math.sqrt(variance);

  return {
    upper: sma + multiplier * stdDev,
    middle: sma,
    lower: sma - multiplier * stdDev
  };
}

// Lấy danh sách USDT-SWAP và lọc Volume 24h > 3M USDT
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

async function getCandles(symbol, bar = '5m', limit = 100) {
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
          parse_mode: 'HTML',
          disable_web_page_preview: true
        },
        {
          timeout: 15000,
          httpsAgent: ipv4Agent
        }
      );
      return true;
    } catch (err) {
      console.error(
        `Lỗi gửi Telegram (lần ${attempt}/${retries}):`,
        err.response ? JSON.stringify(err.response.data) : err.message
      );
      if (attempt < retries) {
        await sleep(1500);
      }
    }
  }

  return false;
}

// =========================================================================
// HÀM QUÉT TỔNG HỢP KHUNG 5M (COUNTDOWN 12H)
// =========================================================================
async function runScanner() {
  console.log('=== BẮT ĐẦU QUÉT TÍN HIỆU 5M LONG / SHORT & ĐÓNG LỆNH (COUNTDOWN 12H) ===\n');

  const currentTime = Date.now();
  const { totalSwaps, targetCoins } = await getFilteredMarkets();
  const initialLog = loadSentLog();

  const counts = {
    totalSwaps,
    afterVol24h: targetCoins.length,
    afterBd1Short: 0,
    afterBd1Long: 0,
    shortOpened: 0,
    shortClosed: 0,
    longOpened: 0,
    longClosed: 0
  };

  // Gom toàn bộ coin đạt Vol > 3M + coin đang trong countdown 12h
  const symbolMap = new Map();
  for (const coin of targetCoins) {
    symbolMap.set(coin.instId, coin);
  }
  for (const key of Object.keys(initialLog)) {
    if (key.endsWith('_LONG_TRACKER') || key.endsWith('_SHORT_TRACKER')) {
      const sym = key.replace('_LONG_TRACKER', '').replace('_SHORT_TRACKER', '');
      if (!symbolMap.has(sym)) {
        symbolMap.set(sym, { instId: sym, volUsdt: 0 });
      }
    }
  }

  for (const coin of symbolMap.values()) {
    const symbol = coin.instId;
    const shortName = symbol.replace('-USDT-SWAP', '');
    const coinName = escapeHtml(shortName);
    const link = `https://www.okx.com/trade-swap/${symbol.toLowerCase()}`;

    const latestLog = loadSentLog();
    const longTrackerTime = latestLog[`${symbol}_LONG_TRACKER`] || 0;
    const shortTrackerTime = latestLog[`${symbol}_SHORT_TRACKER`] || 0;

    const isTrackingLong =
      longTrackerTime > 0 && currentTime - longTrackerTime < COUNTDOWN_12H;
    const isTrackingShort =
      shortTrackerTime > 0 && currentTime - shortTrackerTime < COUNTDOWN_12H;

    // Lấy dữ liệu nến 5m (100 nến để EMA20 hội tụ chính xác)
    const candles5M = await getCandles(symbol, '5m', 100);
    if (!candles5M || candles5M.length < Math.max(BB_PERIOD, EMA20_PERIOD) + 15) {
      await sleep(40);
      continue;
    }

    // candles5M[0] là nến đang chạy; candles5M[1] là nến 5m vừa đóng gần nhất
    const lastClosed1 = candles5M[1];
    const open1 = parseFloat(lastClosed1[1]);
    const high1 = parseFloat(lastClosed1[2]);
    const low1 = parseFloat(lastClosed1[3]);
    const close1 = parseFloat(lastClosed1[4]);

    if (open1 <= 0 || high1 <= 0 || low1 <= 0 || close1 <= 0) {
      await sleep(40);
      continue;
    }

    // Chuỗi nến đã đóng theo thứ tự cũ -> mới
    const closed5MNewestFirst = candles5M.slice(1);
    const closed5MChronological = [...closed5MNewestFirst].reverse();
    const closes5MChronological = closed5MChronological.map((c) => parseFloat(c[4]));

    // Tính EMA20 và diffema20 cho 10 nến & 5 nến
    const ema20Series5M = calculateEMAArray(closes5MChronological, EMA20_PERIOD);
    const diffEma20_10 = calculateDiffEMA20(ema20Series5M, 10);
    const diffEma20_5 = calculateDiffEMA20(ema20Series5M, 5);

    // Tính Bollinger Bands tại nến 5m vừa đóng
    const bb5M = calculateLatestBB(closed5MChronological, BB_PERIOD, BB_STD_DEV);

    if (diffEma20_10 === null || diffEma20_5 === null || !bb5M || bb5M.upper <= 0 || bb5M.lower <= 0) {
      await sleep(40);
      continue;
    }

    // =====================================================================
    // PHẦN 1: KIỂM TRA MỞ LỆNH MỚI (CHỈ XÉT COIN ĐẠT VOLUME > 3M)
    // =====================================================================
    if (coin.volUsdt > MIN_VOL_24H) {
      // bd1 = biến động của 1 nến 5m vừa đóng (%)
      const bd1Percent = ((close1 - open1) / open1) * 100;

      const isShortCandidate = bd1Percent > MIN_BD1_SHORT;
      const isLongCandidate = bd1Percent < MAX_BD1_LONG;

      if (isShortCandidate) counts.afterBd1Short++;
      if (isLongCandidate) counts.afterBd1Long++;

      // 1. MỞ LỆNH SHORT: bd1 > 3% và diffema20 (10 nến 5m) < -3%
      if (isShortCandidate && diffEma20_10 < MAX_DIFF_EMA20_10_SHORT) {
        const shortSignalKey = `${symbol}_SHORT_SIGNAL`;
        const shortTrackerKey = `${symbol}_SHORT_TRACKER`;
        const currentLog = loadSentLog();
        const lastShortSent = currentLog[shortSignalKey] || 0;

        if (currentTime - lastShortSent >= COUNTDOWN_12H) {
          currentLog[shortSignalKey] = currentTime;
          currentLog[shortTrackerKey] = currentTime;
          saveSentLog(currentLog);

          const volStr = `${(coin.volUsdt / 1_000_000).toFixed(2)}M`;
          const bd1Str = `+${bd1Percent.toFixed(2)}%`;
          const diff10Str = `${diffEma20_10.toFixed(2)}%`;

          console.log(
            `[SHORT SIGNAL] ${symbol} | Vol24h: ${volStr} | bd1(5m): ${bd1Str} | diffema20(10): ${diff10Str}`
          );

          const msg =
            `<b>🔴 SHORT ${coinName}</b>\n` +
            `• Vol 24h: <b>${volStr} USDT</b>\n` +
            `• bd1 (nến 5m): <b>${bd1Str}</b> (> 3%)\n` +
            `• diffema20 (10 nến 5m): <b>${diff10Str}</b> (&lt; -3%)\n` +
            `• Countdown: <b>12h</b>\n` +
            `<a href="${link}">🔗 Giao dịch OKX</a>`;

          const sent = await sendTelegramMessage(msg);
          if (sent) counts.shortOpened++;
        }
      }

      // 2. MỞ LỆNH LONG: bd1 < -3% và diffema20 (10 nến 5m) > 3%
      if (isLongCandidate && diffEma20_10 > MIN_DIFF_EMA20_10_LONG) {
        const longSignalKey = `${symbol}_LONG_SIGNAL`;
        const longTrackerKey = `${symbol}_LONG_TRACKER`;
        const currentLog = loadSentLog();
        const lastLongSent = currentLog[longSignalKey] || 0;

        if (currentTime - lastLongSent >= COUNTDOWN_12H) {
          currentLog[longSignalKey] = currentTime;
          currentLog[longTrackerKey] = currentTime;
          saveSentLog(currentLog);

          const volStr = `${(coin.volUsdt / 1_000_000).toFixed(2)}M`;
          const bd1Str = `${bd1Percent.toFixed(2)}%`;
          const diff10Str = `+${diffEma20_10.toFixed(2)}%`;

          console.log(
            `[LONG SIGNAL] ${symbol} | Vol24h: ${volStr} | bd1(5m): ${bd1Str} | diffema20(10): ${diff10Str}`
          );

          const msg =
            `<b>🟢 LONG ${coinName}</b>\n` +
            `• Vol 24h: <b>${volStr} USDT</b>\n` +
            `• bd1 (nến 5m): <b>${bd1Str}</b> (&lt; -3%)\n` +
            `• diffema20 (10 nến 5m): <b>${diff10Str}</b> (> 3%)\n` +
            `• Countdown: <b>12h</b>\n` +
            `<a href="${link}">🔗 Giao dịch OKX</a>`;

          const sent = await sendTelegramMessage(msg);
          if (sent) counts.longOpened++;
        }
      }
    }

    // =====================================================================
    // PHẦN 2: KIỂM TRA ĐÓNG LỆNH (CÁC COIN ĐANG TRONG COUNTDOWN 12H)
    // =====================================================================
    const bbdPercent5M = ((low1 - bb5M.lower) / bb5M.lower) * 100;
    const bbtPercent5M = ((high1 - bb5M.upper) / bb5M.upper) * 100;

    // 1. NHÁNH ĐÓNG LỆNH SHORT: bbd nến 5m < 0.5% và diffema20 (5 nến 5m) > -1%
    if (
      isTrackingShort &&
      bbdPercent5M < MAX_BBD_CLOSE_SHORT &&
      diffEma20_5 > MIN_DIFF_EMA20_5_CLOSE_SHORT
    ) {
      const currentLog = loadSentLog();
      const trackerTime = currentLog[`${symbol}_SHORT_TRACKER`] || 0;
      const closeAlertKey = `${symbol}_SHORT_CLOSE_ALERT`;
      const lastCloseAlert = currentLog[closeAlertKey] || 0;

      if (trackerTime > 0 && currentTime - trackerTime < COUNTDOWN_12H && lastCloseAlert < trackerTime) {
        currentLog[closeAlertKey] = currentTime;
        saveSentLog(currentLog);

        const bbdStr = `${bbdPercent5M >= 0 ? '+' : ''}${bbdPercent5M.toFixed(2)}%`;
        const diff5Str = `${diffEma20_5 >= 0 ? '+' : ''}${diffEma20_5.toFixed(2)}%`;

        console.log(
          `[CLOSE SHORT] ${symbol} | bbd(5m): ${bbdStr} | diffema20(5): ${diff5Str}`
        );

        const msg =
          `<b>🔵 ĐÓNG LỆNH SHORT ${coinName}</b>\n` +
          `• bbd (nến 5m): <b>${bbdStr}</b> (&lt; 0.5%)\n` +
          `• diffema20 (5 nến 5m): <b>${diff5Str}</b> (> -1%)\n` +
          `<a href="${link}">🔗 Giao dịch OKX</a>`;

        const sent = await sendTelegramMessage(msg);
        if (sent) counts.shortClosed++;
      }
    }

    // 2. NHÁNH ĐÓNG LỆNH LONG: bbt nến 5m > -0.5% và diffema20 (5 nến 5m) < 1%
    if (
      isTrackingLong &&
      bbtPercent5M > MIN_BBT_CLOSE_LONG &&
      diffEma20_5 < MAX_DIFF_EMA20_5_CLOSE_LONG
    ) {
      const currentLog = loadSentLog();
      const trackerTime = currentLog[`${symbol}_LONG_TRACKER`] || 0;
      const closeAlertKey = `${symbol}_LONG_CLOSE_ALERT`;
      const lastCloseAlert = currentLog[closeAlertKey] || 0;

      if (trackerTime > 0 && currentTime - trackerTime < COUNTDOWN_12H && lastCloseAlert < trackerTime) {
        currentLog[closeAlertKey] = currentTime;
        saveSentLog(currentLog);

        const bbtStr = `${bbtPercent5M >= 0 ? '+' : ''}${bbtPercent5M.toFixed(2)}%`;
        const diff5Str = `${diffEma20_5 >= 0 ? '+' : ''}${diffEma20_5.toFixed(2)}%`;

        console.log(
          `[CLOSE LONG] ${symbol} | bbt(5m): ${bbtStr} | diffema20(5): ${diff5Str}`
        );

        const msg =
          `<b>🟡 ĐÓNG LỆNH LONG ${coinName}</b>\n` +
          `• bbt (nến 5m): <b>${bbtStr}</b> (> -0.5%)\n` +
          `• diffema20 (5 nến 5m): <b>${diff5Str}</b> (&lt; 1%)\n` +
          `<a href="${link}">🔗 Giao dịch OKX</a>`;

        const sent = await sendTelegramMessage(msg);
        if (sent) counts.longClosed++;
      }
    }

    await sleep(45);
  }

  console.log('\n--- THỐNG KÊ TỔNG HỢP (COUNTDOWN 12H) ---');
  console.log(`1. Tổng cặp USDT-SWAP: ${counts.totalSwaps}`);
  console.log(`2. Sau lọc Vol 24h > ${MIN_VOL_24H / 1_000_000}M: ${counts.afterVol24h}`);
  console.log(`3. Sau lọc bd1 > ${MIN_BD1_SHORT}% (Ứng viên SHORT): ${counts.afterBd1Short}`);
  console.log(`4. Sau lọc bd1 < ${MAX_BD1_LONG}% (Ứng viên LONG): ${counts.afterBd1Long}`);
  console.log(`5. Đã báo mở SHORT: ${counts.shortOpened}`);
  console.log(`6. Đã báo đóng SHORT: ${counts.shortClosed}`);
  console.log(`7. Đã báo mở LONG: ${counts.longOpened}`);
  console.log(`8. Đã báo đóng LONG: ${counts.longClosed}`);
  console.log('-----------------------------------------\n');
}

async function main() {
  try {
    await runScanner();
  } catch (err) {
    console.error('Lỗi trong hàm main():', err.message);
  }
}

main();
