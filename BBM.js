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

// Thời gian chống spam lặp lại cùng 1 tín hiệu (12H)
const COOLDOWN_12H = 12 * 60 * 60 * 1000;

// Cấu hình lọc Volume 24h
const MIN_VOL_24H = 3_000_000; // Volume 24h > 3 triệu USDT

// Ngưỡng điều kiện LONG & SHORT (nến 5m vừa đóng)
const MIN_DIFF_EMA20_LONG = 2.0;   // diffema20 (nến 1 vs nến 10) > 2% & bd1% < -atr%
const MAX_DIFF_EMA20_SHORT = -2.0; // diffema20 (nến 1 vs nến 10) < -2% & bd1% > +atr%

// Thông số chỉ báo kỹ thuật
const EMA20_PERIOD = 20;
const ATR_PERIOD = 14;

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
  const validSuffixes = ['_LONG_SIGNAL', '_SHORT_SIGNAL'];

  for (const [key, timestamp] of Object.entries(logData)) {
    if (validSuffixes.some((suffix) => key.endsWith(suffix))) {
      if (now - timestamp < COOLDOWN_12H) {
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

// Tính % thay đổi EMA20 giữa nến số 1 (vừa đóng) và nến số 10 (lùi 9 bước từ nến 1)
function calculateDiffEMA20_1To10(emaSeries) {
  const idx1 = emaSeries.length - 1;  // Nến 5m số 1 (vừa đóng)
  const idx10 = emaSeries.length - 10; // Nến 5m số 10
  if (idx10 < 0) return null;

  const ema1 = emaSeries[idx1];
  const ema10 = emaSeries[idx10];
  if (!ema1 || !ema10 || ema10 <= 0) return null;

  return ((ema1 - ema10) / ema10) * 100;
}

// Tính ATR(14) tại nến vừa đóng theo chuẩn Wilder và quy đổi ra % theo giá đóng cửa
function calculateLatestATRPercent(closedCandlesChronological, period = 14) {
  if (closedCandlesChronological.length < period + 1) return null;

  const trList = [];
  for (let i = 1; i < closedCandlesChronological.length; i++) {
    const high = parseFloat(closedCandlesChronological[i][2]);
    const low = parseFloat(closedCandlesChronological[i][3]);
    const prevClose = parseFloat(closedCandlesChronological[i - 1][4]);

    const tr = Math.max(
      high - low,
      Math.abs(high - prevClose),
      Math.abs(low - prevClose)
    );
    trList.push(tr);
  }

  if (trList.length < period) return null;

  // Khởi tạo ATR bằng SMA của `period` phiên TR đầu tiên
  let atr = 0;
  for (let i = 0; i < period; i++) {
    atr += trList[i];
  }
  atr /= period;

  // Làm mượt Wilder đến nến vừa đóng gần nhất
  for (let i = period; i < trList.length; i++) {
    atr = (atr * (period - 1) + trList[i]) / period;
  }

  const lastClose = parseFloat(closedCandlesChronological[closedCandlesChronological.length - 1][4]);
  if (!lastClose || lastClose <= 0) return null;

  return (atr / lastClose) * 100;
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
// HÀM QUÉT TÍN HIỆU 5M LONG / SHORT (DIFFEMA20 & BD1 SO VỚI ATR)
// =========================================================================
async function runScanner() {
  console.log('=== BẮT ĐẦU QUÉT TÍN HIỆU 5M LONG / SHORT (DIFFEMA20 + ATR) ===\n');

  const currentTime = Date.now();
  const { totalSwaps, targetCoins } = await getFilteredMarkets();

  const counts = {
    totalSwaps,
    afterVol24h: targetCoins.length,
    longOpened: 0,
    shortOpened: 0
  };

  for (const coin of targetCoins) {
    const symbol = coin.instId;
    const shortName = symbol.replace('-USDT-SWAP', '');
    const coinName = escapeHtml(shortName);
    const link = `https://www.okx.com/trade-swap/${symbol.toLowerCase()}`;

    // Lấy dữ liệu 100 nến 5m để EMA20 và ATR(14) hội tụ chính xác
    const candles5M = await getCandles(symbol, '5m', 100);
    if (!candles5M || candles5M.length < Math.max(EMA20_PERIOD, ATR_PERIOD) + 15) {
      await sleep(40);
      continue;
    }

    // candles5M[0] là nến đang chạy; candles5M[1] là nến 5m vừa đóng (nến số 1)
    const lastClosed1 = candles5M[1];
    const open1 = parseFloat(lastClosed1[1]);
    const close1 = parseFloat(lastClosed1[4]);

    if (open1 <= 0 || close1 <= 0) {
      await sleep(40);
      continue;
    }

    // Chuỗi nến đã đóng theo thứ tự cũ -> mới
    const closed5MNewestFirst = candles5M.slice(1);
    const closed5MChronological = [...closed5MNewestFirst].reverse();
    const closes5MChronological = closed5MChronological.map((c) => parseFloat(c[4]));

    // Tính diffema20 (nến 1 vs nến 10), bd1% và atr%
    const ema20Series5M = calculateEMAArray(closes5MChronological, EMA20_PERIOD);
    const diffEma20 = calculateDiffEMA20_1To10(ema20Series5M);
    const atrPercent = calculateLatestATRPercent(closed5MChronological, ATR_PERIOD);

    if (diffEma20 === null || atrPercent === null || atrPercent <= 0) {
      await sleep(40);
      continue;
    }

    const bd1Percent = ((close1 - open1) / open1) * 100;

    // ---------------------------------------------------------------------
    // 1. TÍN HIỆU LONG: diffema20 > 2% VÀ bd1% < -atr%
    // ---------------------------------------------------------------------
    if (diffEma20 > MIN_DIFF_EMA20_LONG && bd1Percent < -atrPercent) {
      const longSignalKey = `${symbol}_LONG_SIGNAL`;
      const currentLog = loadSentLog();
      const lastLongSent = currentLog[longSignalKey] || 0;

      if (currentTime - lastLongSent >= COOLDOWN_12H) {
        currentLog[longSignalKey] = currentTime;
        saveSentLog(currentLog);

        const diffStr = `+${diffEma20.toFixed(2)}%`;
        const bd1Str = `${bd1Percent.toFixed(2)}%`;
        const atrStr = `${atrPercent.toFixed(2)}%`;

        console.log(
          `[LONG] ${symbol} | diffema20: ${diffStr} | bd1: ${bd1Str} | atr: ${atrStr}`
        );

        const msg =
          `<b>🟢 LONG ${coinName}</b>\n` +
          `• diffema20: <b>${diffStr}</b>\n` +
          `• bd1: <b>${bd1Str}</b>\n` +
          `• atr: <b>${atrStr}</b>\n` +
          `<a href="${link}">🔗 Giao dịch OKX</a>`;

        const sent = await sendTelegramMessage(msg);
        if (sent) counts.longOpened++;
      }
    }

    // ---------------------------------------------------------------------
    // 2. TÍN HIỆU SHORT: diffema20 < -2% VÀ bd1% > +atr%
    // ---------------------------------------------------------------------
    if (diffEma20 < MAX_DIFF_EMA20_SHORT && bd1Percent > atrPercent) {
      const shortSignalKey = `${symbol}_SHORT_SIGNAL`;
      const currentLog = loadSentLog();
      const lastShortSent = currentLog[shortSignalKey] || 0;

      if (currentTime - lastShortSent >= COOLDOWN_12H) {
        currentLog[shortSignalKey] = currentTime;
        saveSentLog(currentLog);

        const diffStr = `${diffEma20.toFixed(2)}%`;
        const bd1Str = `+${bd1Percent.toFixed(2)}%`;
        const atrStr = `${atrPercent.toFixed(2)}%`;

        console.log(
          `[SHORT] ${symbol} | diffema20: ${diffStr} | bd1: ${bd1Str} | atr: ${atrStr}`
        );

        const msg =
          `<b>🔴 SHORT ${coinName}</b>\n` +
          `• diffema20: <b>${diffStr}</b>\n` +
          `• bd1: <b>${bd1Str}</b>\n` +
          `• atr: <b>${atrStr}</b>\n` +
          `<a href="${link}">🔗 Giao dịch OKX</a>`;

        const sent = await sendTelegramMessage(msg);
        if (sent) counts.shortOpened++;
      }
    }

    await sleep(45);
  }

  console.log('\n--- THỐNG KÊ TỔNG HỢP ---');
  console.log(`1. Tổng cặp USDT-SWAP: ${counts.totalSwaps}`);
  console.log(`2. Sau lọc Vol 24h > ${MIN_VOL_24H / 1_000_000}M: ${counts.afterVol24h}`);
  console.log(`3. Đã báo LONG: ${counts.longOpened}`);
  console.log(`4. Đã báo SHORT: ${counts.shortOpened}`);
  console.log('-------------------------\n');
}

async function main() {
  try {
    await runScanner();
  } catch (err) {
    console.error('Lỗi trong hàm main():', err.message);
  }
}

main();
