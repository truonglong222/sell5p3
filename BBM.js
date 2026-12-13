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

// Cấu hình thời gian Cooldown / Countdown 8H
const COUNTDOWN_8H = 8 * 60 * 60 * 1000;

// Cấu hình các ngưỡng điều kiện chung
const MIN_VOL_24H = 3_000_000;             // Volume 24h > 3 triệu USDT
const MIN_HBB_PERCENT = 3.0;               // Hbb (nến vừa đóng) > 3%
const MIN_DIFF_EMA10 = -1.0;               // diffema10 > -1%
const MAX_DIFF_EMA10 = 0.5;                // diffema10 < 0.5%

// Ngưỡng nhánh SHORT (nến 5m vừa đóng)
const MIN_BBT_SHORT = 0.0;                 // bbt > 0%
const MIN_EGT_SHORT = 0.0;                 // egt > 0%
const MAX_EGT_SHORT = 1.0;                 // egt < 1%
const MAX_BBD_CLOSE_SHORT = 0.5;           // bbd < 0.5% -> Đóng Short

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

// Dọn dẹp log hết hạn sau 8H cho các key SHORT
function cleanExpiredLogs(logData) {
  const now = Date.now();
  const cleanedLog = {};

  const validSuffixes = [
    '_SHORT_SIGNAL',
    '_SHORT_TRACKER',
    '_SHORT_CLOSE_ALERT'
  ];

  for (const [key, timestamp] of Object.entries(logData)) {
    if (validSuffixes.some((suffix) => key.endsWith(suffix))) {
      if (now - timestamp < COUNTDOWN_8H) {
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

// Tính Bollinger Bands (Upper, Middle, Lower) tại nến vừa đóng gần nhất (thứ tự cũ -> mới)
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
      const errDesc = err.response ? JSON.stringify(err.response.data) : err.message;
      console.error(`Lỗi gửi Telegram (lần ${attempt}/${retries}):`, errDesc);

      // Dự phòng: Nếu Telegram vẫn báo lỗi parse HTML entities, tự động gỡ thẻ HTML và gửi dạng văn bản thuần
      if (err.response && err.response.status === 400 && errDesc.includes('parse entities')) {
        try {
          const plainText = message
            .replace(/<a href="([^"]+)">([^<]+)<\/a>/g, '$2: $1')
            .replace(/<[^>]+>/g, '')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&amp;/g, '&');

          await axios.post(
            url,
            {
              chat_id: TELEGRAM_CHAT_ID,
              text: plainText,
              disable_web_page_preview: true
            },
            {
              timeout: 15000,
              httpsAgent: ipv4Agent
            }
          );
          return true;
        } catch (fallbackErr) {
          console.error('Lỗi gửi Telegram fallback plain-text:', fallbackErr.message);
        }
      }

      if (attempt < retries) {
        await sleep(1500);
      }
    }
  }

  return false;
}

// =========================================================================
// HÀM QUÉT TỔNG HỢP: NẾN 5M -> LỌC HBB & DIFFEMA10 -> MỞ/ĐÓNG LỆNH SHORT
// =========================================================================
async function runScanner() {
  console.log('=== BẮT ĐẦU QUÉT TÍN HIỆU 5M SHORT & ĐÓNG LỆNH (COUNTDOWN 8H) ===\n');

  const currentTime = Date.now();
  const { totalSwaps, targetCoins } = await getFilteredMarkets();
  const initialLog = loadSentLog();

  const counts = {
    totalSwaps,
    afterVol24h: targetCoins.length,
    afterHbbAndDiffEma: 0,
    shortOpened: 0,
    shortClosed: 0
  };

  // Tạo tập hợp tất cả coin cần kiểm tra (coin đạt Vol > 3M + coin đang trong countdown 8H)
  const symbolMap = new Map();
  for (const coin of targetCoins) {
    symbolMap.set(coin.instId, coin);
  }
  for (const key of Object.keys(initialLog)) {
    if (key.endsWith('_SHORT_TRACKER')) {
      const sym = key.replace('_SHORT_TRACKER', '');
      if (!symbolMap.has(sym)) {
        symbolMap.set(sym, { instId: sym, volUsdt: 0 });
      }
    }
  }

  for (const coin of symbolMap.values()) {
    const symbol = coin.instId;
    const shortName = symbol.replace('-USDT-SWAP', '');
    const coinName = escapeHtml(shortName);
    const link = `https://www.okx.com/trade-swap/${encodeURIComponent(symbol.toLowerCase())}`;

    const latestLog = loadSentLog();
    const shortTrackerTime = latestLog[`${symbol}_SHORT_TRACKER`] || 0;

    const isTrackingShort =
      shortTrackerTime > 0 && currentTime - shortTrackerTime < COUNTDOWN_8H;

    // Gọi nến 5m cho coin đạt Vol 24h hoặc đang trong countdown 8H
    const candles5M = await getCandles(symbol, '5m', 100);
    if (!candles5M || candles5M.length < Math.max(BB_PERIOD, EMA20_PERIOD) + 12) {
      await sleep(40);
      continue;
    }

    // candles5M[0] là nến đang chạy; candles5M.slice(1) là các nến 5m đã đóng (mới -> cũ)
    const closed5MNewestFirst = candles5M.slice(1);
    const closed5MChronological = [...closed5MNewestFirst].reverse(); // Thứ tự cũ -> mới
    const closesChronological = closed5MChronological.map((c) => parseFloat(c[4]));

    const ema20Series = calculateEMAArray(closesChronological, EMA20_PERIOD);
    const lastBB = calculateLatestBB(closed5MChronological, BB_PERIOD, BB_STD_DEV);

    const lastIdx = closed5MChronological.length - 1; // Nến số 1 (vừa đóng gần nhất)
    const candle10Idx = lastIdx - 9;                  // Nến số 10 tính từ nến vừa đóng

    const lastClosedCandle = closed5MChronological[lastIdx];
    const lastHigh = parseFloat(lastClosedCandle[2]);
    const lastLow = parseFloat(lastClosedCandle[3]);

    const ema20Candle1 = ema20Series[lastIdx];
    const ema20Candle10 = ema20Series[candle10Idx];

    if (
      !lastBB ||
      lastBB.upper <= 0 ||
      lastBB.lower <= 0 ||
      !ema20Candle1 ||
      ema20Candle1 <= 0 ||
      !ema20Candle10 ||
      ema20Candle10 <= 0
    ) {
      await sleep(40);
      continue;
    }

    // Các chỉ số trên nến 5m vừa đóng gần nhất (nến số 1)
    const hbbPercent = ((lastBB.upper - lastBB.lower) / lastBB.lower) * 100;
    const diffEma10Percent = ((ema20Candle1 - ema20Candle10) / ema20Candle10) * 100;
    const bbtPercent = ((lastHigh - lastBB.upper) / lastBB.upper) * 100;
    const bbdPercent = ((lastLow - lastBB.lower) / lastBB.lower) * 100;
    const egtPercent = ((lastLow - ema20Candle1) / ema20Candle1) * 100;

    // ---------------------------------------------------------------------
    // BƯỚC 1: LỌC MỞ LỆNH SHORT MỚI (CHỈ XÉT COIN ĐẠT VOLUME 24H > 3M)
    // ---------------------------------------------------------------------
    if (coin.volUsdt > MIN_VOL_24H) {
      // Lọc Hbb (nến vừa đóng) > 3% và -1% < diffema10 < 0.5%
      if (
        hbbPercent > MIN_HBB_PERCENT &&
        diffEma10Percent > MIN_DIFF_EMA10 &&
        diffEma10Percent < MAX_DIFF_EMA10
      ) {
        counts.afterHbbAndDiffEma++;

        // Báo SHORT: nến vừa đóng có bbt > 0% và 0% < egt < 1%
        if (
          bbtPercent > MIN_BBT_SHORT &&
          egtPercent > MIN_EGT_SHORT &&
          egtPercent < MAX_EGT_SHORT
        ) {
          const shortSignalKey = `${symbol}_SHORT_SIGNAL`;
          const shortTrackerKey = `${symbol}_SHORT_TRACKER`;
          const currentLog = loadSentLog();
          const lastShortSent = currentLog[shortSignalKey] || 0;

          if (currentTime - lastShortSent >= COUNTDOWN_8H) {
            currentLog[shortSignalKey] = currentTime;
            currentLog[shortTrackerKey] = currentTime;
            saveSentLog(currentLog);

            const volStr = `${(coin.volUsdt / 1_000_000).toFixed(2)}M`;
            const hbbStr = `${hbbPercent.toFixed(2)}%`;
            const diffEmaStr = `${diffEma10Percent >= 0 ? '+' : ''}${diffEma10Percent.toFixed(2)}%`;
            const bbtStr = `+${bbtPercent.toFixed(2)}%`;
            const egtStr = `+${egtPercent.toFixed(2)}%`;

            console.log(
              `[SHORT SIGNAL 5M] ${symbol} | Vol24h: ${volStr} | Hbb: ${hbbStr} | diffema10: ${diffEmaStr} | bbt: ${bbtStr} | egt: ${egtStr}`
            );

            // Lưu ý: Dùng &gt; và &lt; để an toàn tuyệt đối với HTML parser của Telegram
            const msg =
              `<b>🔴 SHORT ${coinName} (5m)</b>\n` +
              `• Vol 24h: <b>${volStr} USDT</b>\n` +
              `• Hbb (5m đóng): <b>${hbbStr}</b> (&gt; 3%)\n` +
              `• diffema10: <b>${diffEmaStr}</b> (-1% ~ +0.5%)\n` +
              `• bbt (5m đóng): <b>${bbtStr}</b> (&gt; 0%)\n` +
              `• egt (5m đóng): <b>${egtStr}</b> (0% ~ 1%)\n` +
              `<a href="${link}">🔗 Giao dịch OKX</a>`;

            const sent = await sendTelegramMessage(msg);
            if (sent) counts.shortOpened++;
          }
        }
      }
    }

    // ---------------------------------------------------------------------
    // BƯỚC 2: KIỂM TRA ĐÓNG LỆNH SHORT CHO COIN ĐANG COUNTDOWN 8H (NẾN 5M ĐÓNG)
    // ---------------------------------------------------------------------
    // Đang countdown SHORT & nến 5m vừa đóng có bbd < 0.5% -> Báo đóng lệnh SHORT
    if (isTrackingShort && bbdPercent < MAX_BBD_CLOSE_SHORT) {
      const currentLog = loadSentLog();
      const trackerTime = currentLog[`${symbol}_SHORT_TRACKER`] || 0;
      const closeAlertKey = `${symbol}_SHORT_CLOSE_ALERT`;
      const lastCloseAlert = currentLog[closeAlertKey] || 0;

      if (trackerTime > 0 && currentTime - trackerTime < COUNTDOWN_8H && lastCloseAlert < trackerTime) {
        currentLog[closeAlertKey] = currentTime;
        saveSentLog(currentLog);

        const bbdStr = `${bbdPercent >= 0 ? '+' : ''}${bbdPercent.toFixed(2)}%`;
        console.log(`[CLOSE SHORT 5M] ${symbol} | bbd (5m đóng): ${bbdStr}`);

        const msg =
          `<b>🔵 ĐÓNG LỆNH SHORT ${coinName} (5m)</b>\n` +
          `• bbd (5m đóng): <b>${bbdStr}</b> (&lt; 0.5%)\n` +
          `<a href="${link}">🔗 Giao dịch OKX</a>`;

        const sent = await sendTelegramMessage(msg);
        if (sent) counts.shortClosed++;
      }
    }

    await sleep(40);
  }

  console.log('\n--- THỐNG KÊ TỔNG HỢP (NẾN 5M - COUNTDOWN 8H) ---');
  console.log(`1. Tổng cặp USDT-SWAP: ${counts.totalSwaps}`);
  console.log(`2. Sau lọc Vol 24h > ${MIN_VOL_24H / 1_000_000}M: ${counts.afterVol24h}`);
  console.log(`3. Sau lọc Hbb > ${MIN_HBB_PERCENT}% & ${MIN_DIFF_EMA10}% < diffema10 < ${MAX_DIFF_EMA10}%: ${counts.afterHbbAndDiffEma}`);
  console.log(`4. Đã báo mở SHORT: ${counts.shortOpened}`);
  console.log(`5. Đã báo đóng SHORT: ${counts.shortClosed}`);
  console.log('--------------------------------------------------\n');
}

async function main() {
  try {
    await runScanner();
  } catch (err) {
    console.error('Lỗi trong hàm main():', err.message);
  }
}

main();
