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

// Cấu hình Cooldown 3H tránh gửi trùng tín hiệu
const COUNTDOWN_3H = 3 * 60 * 60 * 1000;

// Cấu hình các ngưỡng lọc
const MIN_VOL_24H = 2_000_000;   // Volume 24h > 2 triệu USDT
const MIN_BD3_5M = 1.0;          // bd3 nến 5m > 1%
const MAX_DIFF_EMA20 = -2.0;     // diffema20 nến 5m < -2%
const MIN_BBM_5M = 0.0;          // bbm nến 5m > 0%
const EMA_PERIOD = 20;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Dọn dẹp log hết hạn sau 3H
function cleanExpiredLogs(logData) {
  const now = Date.now();
  const cleanedLog = {};

  for (const [key, timestamp] of Object.entries(logData)) {
    if (key.endsWith('_SHORT_SIGNAL') && now - timestamp < COUNTDOWN_3H) {
      cleanedLog[key] = timestamp;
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

// Tính mảng giá trị EMA cho danh sách giá đóng cửa (thứ tự cũ -> mới)
function calculateEMASeries(closes, period = 20) {
  if (closes.length < period) return [];

  const k = 2 / (period + 1);
  const emaSeries = new Array(closes.length).fill(null);

  let sum = 0;
  for (let i = 0; i < period; i++) {
    sum += closes[i];
  }
  let ema = sum / period;
  emaSeries[period - 1] = ema;

  for (let i = period; i < closes.length; i++) {
    ema = closes[i] * k + ema * (1 - k);
    emaSeries[i] = ema;
  }

  return emaSeries;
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
// HÀM QUÉT CHÍNH: VOL > 2M -> BD3 > 1% -> DIFFEMA20 < -2% -> BBM > 0% -> SHORT
// =========================================================================
async function runScanner() {
  console.log('=== BẮT ĐẦU QUÉT TÍN HIỆU SHORT 5M (BD3 > 1%, DIFFEMA20 < -2%, BBM > 0%) ===\n');

  const currentTime = Date.now();
  const { totalSwaps, targetCoins } = await getFilteredMarkets();

  const counts = {
    totalSwaps,
    afterVol24h: targetCoins.length,
    afterBd3: 0,
    afterDiffEma20: 0,
    afterBbm: 0,
    shortSent: 0
  };

  for (const coin of targetCoins) {
    const symbol = coin.instId;
    const coinName = symbol.replace('-USDT-SWAP', '');
    const shortLink = `okx.com/trade-swap/${symbol.toLowerCase()}`;

    // Gọi 100 nến 5m để EMA20 ổn định và đủ độ dài lấy nến số 20
    const candles5M = await getCandles(symbol, '5m', 100);
    if (!candles5M || candles5M.length < EMA_PERIOD + 25) {
      await sleep(40);
      continue;
    }

    // candles5M[0] là nến đang chạy; candles5M.slice(1) là các nến đã đóng (mới -> cũ)
    const closed5MChronological = [...candles5M.slice(1)].reverse(); // Thứ tự cũ -> mới
    const idx1 = closed5MChronological.length - 1; // Nến 5m số 1 (vừa đóng)
    const idx3 = idx1 - 2;                         // Nến 5m số 3
    const idx20 = idx1 - 19;                       // Nến 5m số 20

    const high1 = parseFloat(closed5MChronological[idx1][2]);
    const close1 = parseFloat(closed5MChronological[idx1][4]);
    const open3 = parseFloat(closed5MChronological[idx3][1]);

    if (!open3 || open3 <= 0 || !close1 || close1 <= 0 || !high1 || high1 <= 0) {
      await sleep(40);
      continue;
    }

    // 1. Tính bd3 (% biến động giá của 3 nến 5m gần nhất)
    const bd3Percent = ((close1 - open3) / open3) * 100;

    if (bd3Percent > MIN_BD3_5M) {
      counts.afterBd3++;

      // 2. Tính EMA20 của nến vừa đóng (idx1) và nến số 20 (idx20)
      const closes = closed5MChronological.map((c) => parseFloat(c[4]));
      const emaSeries = calculateEMASeries(closes, EMA_PERIOD);
      const emaNow = emaSeries[idx1];
      const ema20 = emaSeries[idx20];

      if (emaNow !== null && emaNow > 0 && ema20 !== null && ema20 > 0) {
        const diffEma20 = ((emaNow - ema20) / ema20) * 100;

        if (diffEma20 < MAX_DIFF_EMA20) {
          counts.afterDiffEma20++;

          // 3. Tính bbm (% chênh lệch giá cao nhất nến vừa đóng với ema20 nến vừa đóng)
          const bbmPercent = ((high1 - emaNow) / emaNow) * 100;

          if (bbmPercent > MIN_BBM_5M) {
            counts.afterBbm++;

            const shortSignalKey = `${symbol}_SHORT_SIGNAL`;
            const currentLog = loadSentLog();
            const lastSent = currentLog[shortSignalKey] || 0;

            if (currentTime - lastSent >= COUNTDOWN_3H) {
              currentLog[shortSignalKey] = currentTime;
              saveSentLog(currentLog);

              const volM = (coin.volUsdt / 1_000_000).toFixed(2);
              console.log(
                `[SHORT 5M] ${coinName} | bd3: +${bd3Percent.toFixed(2)}% | diffEMA20: ${diffEma20.toFixed(2)}% | bbm: +${bbmPercent.toFixed(2)}% | Vol: ${volM}M`
              );

              const msg =
                `SHORT ${coinName} (5m)\n` +
                `bd3: +${bd3Percent.toFixed(2)}%\n` +
                `diffEMA20: ${diffEma20.toFixed(2)}%\n` +
                `bbm: +${bbmPercent.toFixed(2)}%\n` +
                `Vol 24h: ${volM}M USDT\n` +
                `Link: ${shortLink}`;

              const sent = await sendTelegramMessage(msg);
              if (sent) counts.shortSent++;
            }
          }
        }
      }
    }

    await sleep(40);
  }

  console.log('\n--- THỐNG KÊ QUÉT (5M) ---');
  console.log(`1. Tổng cặp USDT-SWAP: ${counts.totalSwaps}`);
  console.log(`2. Sau lọc Vol 24h > ${MIN_VOL_24H / 1_000_000}M: ${counts.afterVol24h}`);
  console.log(`3. Sau lọc bd3 (5m) > ${MIN_BD3_5M}%: ${counts.afterBd3}`);
  console.log(`4. Sau lọc diffEMA20 < ${MAX_DIFF_EMA20}%: ${counts.afterDiffEma20}`);
  console.log(`5. Sau lọc bbm > ${MIN_BBM_5M}%: ${counts.afterBbm}`);
  console.log(`6. Đã gửi báo SHORT: ${counts.shortSent}`);
  console.log('--------------------------\n');
}

async function main() {
  try {
    await runScanner();
  } catch (err) {
    console.error('Lỗi trong hàm main():', err.message);
  }
}

main();
