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

// Cấu hình Cooldown 1H dùng chung cho cả nhánh mở và đóng lệnh SHORT
const COUNTDOWN_1H = 1 * 60 * 60 * 1000;

// Cấu hình các ngưỡng lọc
const MIN_VOL_24H = 2_000_000;   // Volume 24h > 2 triệu USDT
const MIN_BD3_5M = 1.0;          // bd3 nến 5m > 1%
const MAX_DIFF_EMA30 = -2.0;     // diffema30 nến 5m < -2%
const MIN_DIFF_EMA5 = 0.0;       // diffema5 nến 5m > 0%
const MIN_BBT_5M = 0.0;          // bbt nến 5m > 0%
const MIN_HBBM_5M = 1.5;         // Hbbm nến 5m > 1.5%
const MAX_BBM_CLOSE_5M = 0.0;    // bbm nến 5m < 0% (báo đóng lệnh)
const EMA_PERIOD = 20;
const BB_PERIOD = 20;
const BB_STD_MULT = 2;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Dọn dẹp log hết hạn sau 3H (giữ cả key _SHORT_SIGNAL và _SHORT_CLOSE)
function cleanExpiredLogs(logData) {
  const now = Date.now();
  const cleanedLog = {};

  for (const [key, timestamp] of Object.entries(logData)) {
    if (
      (key.endsWith('_SHORT_SIGNAL') || key.endsWith('_SHORT_CLOSE')) &&
      now - timestamp < COUNTDOWN_3H
    ) {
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

// Tính Bollinger Band (upper, middle, lower) tại nến cuối cùng của mảng closes (thứ tự cũ -> mới)
function calculateBB(closes, period = 20, mult = 2) {
  if (closes.length < period) return null;

  const slice = closes.slice(-period);
  const mean = slice.reduce((acc, v) => acc + v, 0) / period;
  const variance = slice.reduce((acc, v) => acc + Math.pow(v - mean, 2), 0) / period;
  const stdDev = Math.sqrt(variance);

  return {
    upper: mean + mult * stdDev,
    middle: mean,
    lower: mean - mult * stdDev
  };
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
// NHÁNH 1: QUÉT ĐÓNG LỆNH SHORT (Xét các coin đang trong countdown 3H, bbm < 0%)
// =========================================================================
async function runCloseScanner() {
  console.log('=== BẮT ĐẦU QUÉT ĐÓNG LỆNH SHORT 5M (BBM < 0%) ===\n');

  const currentTime = Date.now();
  const currentLog = loadSentLog();

  // Lọc danh sách các coin đang có tín hiệu SHORT trong countdown 3H
  const activeSymbols = Object.keys(currentLog)
    .filter((key) => key.endsWith('_SHORT_SIGNAL'))
    .map((key) => key.replace('_SHORT_SIGNAL', ''));

  const counts = {
    activeInCountdown: activeSymbols.length,
    afterBbmClose: 0,
    closeSent: 0
  };

  for (const symbol of activeSymbols) {
    const closeSignalKey = `${symbol}_SHORT_CLOSE`;
    const lastCloseSent = currentLog[closeSignalKey] || 0;

    // Bỏ qua nếu đã gửi báo đóng lệnh trong countdown 3H
    if (currentTime - lastCloseSent < COUNTDOWN_3H) {
      continue;
    }

    const coinName = symbol.replace('-USDT-SWAP', '');
    const shortLink = `okx.com/trade-swap/${symbol.toLowerCase()}`;

    const candles5M = await getCandles(symbol, '5m', 50);
    if (!candles5M || candles5M.length < BB_PERIOD + 2) {
      await sleep(40);
      continue;
    }

    const closed5MChronological = [...candles5M.slice(1)].reverse();
    const idx1 = closed5MChronological.length - 1;
    const low1 = parseFloat(closed5MChronological[idx1][3]);

    if (!low1 || low1 <= 0) {
      await sleep(40);
      continue;
    }

    const closes = closed5MChronological.map((c) => parseFloat(c[4]));
    const bb = calculateBB(closes, BB_PERIOD, BB_STD_MULT);

    if (bb && bb.middle > 0) {
      // bbm = chênh lệch % giá thấp nhất nến 5m vừa đóng với Bollinger Band mid
      const bbmPercent = ((low1 - bb.middle) / bb.middle) * 100;

      if (bbmPercent < MAX_BBM_CLOSE_5M) {
        counts.afterBbmClose++;

        const latestLog = loadSentLog();
        if (currentTime - (latestLog[closeSignalKey] || 0) >= COUNTDOWN_3H) {
          latestLog[closeSignalKey] = currentTime;
          saveSentLog(latestLog);

          console.log(`[CLOSE SHORT 5M] ${coinName} | bbm: ${bbmPercent.toFixed(2)}%`);

          const msg =
            `CLOSE SHORT ${coinName} (5m)\n` +
            `bbm: ${bbmPercent.toFixed(2)}%\n` +
            `Link: ${shortLink}`;

          const sent = await sendTelegramMessage(msg);
          if (sent) counts.closeSent++;
        }
      }
    }

    await sleep(40);
  }

  console.log('\n--- THỐNG KÊ ĐÓNG LỆNH (5M) ---');
  console.log(`1. Coin đang countdown 3H: ${counts.activeInCountdown}`);
  console.log(`2. Sau lọc bbm < ${MAX_BBM_CLOSE_5M}%: ${counts.afterBbmClose}`);
  console.log(`3. Đã gửi báo ĐÓNG LỆNH: ${counts.closeSent}`);
  console.log('-------------------------------\n');
}

// =========================================================================
// NHÁNH 2: QUÉT MỞ LỆNH SHORT
// VOL > 2M -> BD3 > 1% -> DIFFEMA30 < -2% -> DIFFEMA5 > 0% -> BBT > 0% -> HBBM > 1.5%
// =========================================================================
async function runScanner() {
  console.log('=== BẮT ĐẦU QUÉT TÍN HIỆU SHORT 5M (BD3 > 1%, DIFFEMA30 < -2%, DIFFEMA5 > 0%, BBT > 0%, HBBM > 1.5%) ===\n');

  const currentTime = Date.now();
  const { totalSwaps, targetCoins } = await getFilteredMarkets();

  const counts = {
    totalSwaps,
    afterVol24h: targetCoins.length,
    afterBd3: 0,
    afterDiffEma30: 0,
    afterDiffEma5: 0,
    afterBbt: 0,
    afterHbbm: 0,
    shortSent: 0
  };

  for (const coin of targetCoins) {
    const symbol = coin.instId;
    const coinName = symbol.replace('-USDT-SWAP', '');
    const shortLink = `okx.com/trade-swap/${symbol.toLowerCase()}`;

    // Gọi 100 nến 5m để EMA20 ổn định và đủ độ dài tính nến số 30 & BB(20)
    const candles5M = await getCandles(symbol, '5m', 100);
    if (!candles5M || candles5M.length < EMA_PERIOD + 35) {
      await sleep(40);
      continue;
    }

    // candles5M[0] là nến đang chạy; candles5M.slice(1) là các nến đã đóng (mới -> cũ)
    const closed5MChronological = [...candles5M.slice(1)].reverse(); // Thứ tự cũ -> mới
    const idx1 = closed5MChronological.length - 1; // Nến 5m số 1 (vừa đóng)
    const idx3 = idx1 - 2;                         // Nến 5m số 3
    const idx5 = idx1 - 4;                         // Nến 5m số 5
    const idx30 = idx1 - 29;                       // Nến 5m số 30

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

      // 2. Tính EMA20 của nến số 1, nến số 5 và nến số 30
      const closes = closed5MChronological.map((c) => parseFloat(c[4]));
      const emaSeries = calculateEMASeries(closes, EMA_PERIOD);
      const ema1 = emaSeries[idx1];
      const ema5 = emaSeries[idx5];
      const ema30 = emaSeries[idx30];

      if (ema1 !== null && ema1 > 0 && ema5 !== null && ema5 > 0 && ema30 !== null && ema30 > 0) {
        const diffEma30 = ((ema1 - ema30) / ema30) * 100;

        if (diffEma30 < MAX_DIFF_EMA30) {
          counts.afterDiffEma30++;

          // 3. Tính diffema5 (% chênh lệch EMA20 nến số 1 và nến số 5)
          const diffEma5 = ((ema1 - ema5) / ema5) * 100;

          if (diffEma5 > MIN_DIFF_EMA5) {
            counts.afterDiffEma5++;

            // 4. Tính bbt (% chênh lệch giá cao nhất nến vừa đóng với Bollinger Band trên)
            const bb = calculateBB(closes, BB_PERIOD, BB_STD_MULT);

            if (bb && bb.upper > 0 && bb.middle > 0) {
              const bbtPercent = ((high1 - bb.upper) / bb.upper) * 100;

              if (bbtPercent > MIN_BBT_5M) {
                counts.afterBbt++;

                // 5. Tính Hbbm (% chênh lệch Bollinger Band trên với Bollinger Band mid)
                const hbbmPercent = ((bb.upper - bb.middle) / bb.middle) * 100;

                if (hbbmPercent > MIN_HBBM_5M) {
                  counts.afterHbbm++;

                  const shortSignalKey = `${symbol}_SHORT_SIGNAL`;
                  const currentLog = loadSentLog();
                  const lastSent = currentLog[shortSignalKey] || 0;

                  if (currentTime - lastSent >= COUNTDOWN_3H) {
                    currentLog[shortSignalKey] = currentTime;
                    saveSentLog(currentLog);

                    const volM = (coin.volUsdt / 1_000_000).toFixed(2);
                    console.log(
                      `[SHORT 5M] ${coinName} | bd3: +${bd3Percent.toFixed(2)}% | diffEMA30: ${diffEma30.toFixed(2)}% | diffEMA5: +${diffEma5.toFixed(2)}% | bbt: +${bbtPercent.toFixed(2)}% | Hbbm: +${hbbmPercent.toFixed(2)}% | Vol: ${volM}M`
                    );

                    const msg =
                      `SHORT ${coinName} (5m)\n` +
                      `bd3: +${bd3Percent.toFixed(2)}%\n` +
                      `diffEMA30: ${diffEma30.toFixed(2)}%\n` +
                      `diffEMA5: +${diffEma5.toFixed(2)}%\n` +
                      `bbt: +${bbtPercent.toFixed(2)}%\n` +
                      `Hbbm: +${hbbmPercent.toFixed(2)}%\n` +
                      `Vol 24h: ${volM}M USDT\n` +
                      `Link: ${shortLink}`;

                    const sent = await sendTelegramMessage(msg);
                    if (sent) counts.shortSent++;
                  }
                }
              }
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
  console.log(`4. Sau lọc diffEMA30 < ${MAX_DIFF_EMA30}%: ${counts.afterDiffEma30}`);
  console.log(`5. Sau lọc diffEMA5 > ${MIN_DIFF_EMA5}%: ${counts.afterDiffEma5}`);
  console.log(`6. Sau lọc bbt > ${MIN_BBT_5M}%: ${counts.afterBbt}`);
  console.log(`7. Sau lọc Hbbm > ${MIN_HBBM_5M}%: ${counts.afterHbbm}`);
  console.log(`8. Đã gửi báo SHORT: ${counts.shortSent}`);
  console.log('--------------------------\n');
}

async function main() {
  try {
    await runCloseScanner();
    await runScanner();
  } catch (err) {
    console.error('Lỗi trong hàm main():', err.message);
  }
}

main();
