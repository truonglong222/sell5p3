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

// Cấu hình Cooldown 1 giờ dùng chung cho cả nhánh mở và đóng lệnh SHORT
const COUNTDOWN_1H = 1 * 60 * 60 * 1000;

// Cấu hình các ngưỡng lọc
const MIN_VOL_24H = 1_000_000;   // Volume 24h > 1 triệu USDT
const MIN_CANDLE_CHANGE = 2.0;   // Nến 15m vừa đóng tăng > 2%
const MIN_BBT_15M = 2.0;         // bbt nến 15m vừa đóng > 2%
const MAX_BBMS_CLOSE_3M = 0.5;   // bbms nến 3m hiện tại < 0.5% (báo đóng lệnh)
const BB_PERIOD = 20;
const BB_STD_MULT = 2;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Dọn dẹp log hết hạn sau 1 giờ (giữ cả key _SHORT_SIGNAL và _SHORT_CLOSE)
function cleanExpiredLogs(logData) {
  const now = Date.now();
  const cleanedLog = {};

  for (const [key, timestamp] of Object.entries(logData)) {
    if (
      (key.endsWith('_SHORT_SIGNAL') || key.endsWith('_SHORT_CLOSE')) &&
      now - timestamp < COUNTDOWN_1H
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

// Lấy danh sách USDT-SWAP và lọc Volume 24h > 1M USDT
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

async function getCandles(symbol, bar = '15m', limit = 50) {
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
// NHÁNH 1: QUÉT ĐÓNG LỆNH SHORT (Coin đang countdown 1H, nến 3m hiện tại bbms < 0.5%)
// =========================================================================
async function runCloseScanner() {
  console.log(`=== BẮT ĐẦU QUÉT ĐÓNG LỆNH SHORT 3M (BBMS < ${MAX_BBMS_CLOSE_3M}%) ===\n`);

  const currentTime = Date.now();
  const currentLog = loadSentLog();

  const activeSymbols = Object.keys(currentLog)
    .filter((key) => key.endsWith('_SHORT_SIGNAL'))
    .map((key) => key.replace('_SHORT_SIGNAL', ''));

  const counts = {
    activeInCountdown: activeSymbols.length,
    afterBbmsClose: 0,
    closeSent: 0
  };

  for (const symbol of activeSymbols) {
    const closeSignalKey = `${symbol}_SHORT_CLOSE`;
    const lastCloseSent = currentLog[closeSignalKey] || 0;

    if (currentTime - lastCloseSent < COUNTDOWN_1H) {
      continue;
    }

    const coinName = symbol.replace('-USDT-SWAP', '');
    const shortLink = `https://www.okx.com/trade-swap/${symbol.toLowerCase()}`;

    const candles3M = await getCandles(symbol, '3m', 50);
    if (!candles3M || candles3M.length < BB_PERIOD + 1) {
      await sleep(40);
      continue;
    }

    // Bao gồm cả nến 3m hiện tại đang chạy (candles3M[0]) để tính bbms
    const all3MChronological = [...candles3M].reverse(); // Thứ tự cũ -> mới
    const currentCandle = all3MChronological[all3MChronological.length - 1];
    const currentLow = parseFloat(currentCandle[3]);

    if (!currentLow || currentLow <= 0) {
      await sleep(40);
      continue;
    }

    const closes = all3MChronological.map((c) => parseFloat(c[4]));
    const bb = calculateBB(closes, BB_PERIOD, BB_STD_MULT);

    if (bb && bb.middle > 0) {
      // bbms = chênh lệch % giá thấp nhất nến 3m hiện tại với BB mid nến 3m hiện tại
      const bbmsPercent = ((currentLow - bb.middle) / bb.middle) * 100;

      if (bbmsPercent < MAX_BBMS_CLOSE_3M) {
        counts.afterBbmsClose++;

        const latestLog = loadSentLog();
        if (currentTime - (latestLog[closeSignalKey] || 0) >= COUNTDOWN_1H) {
          latestLog[closeSignalKey] = currentTime;
          saveSentLog(latestLog);

          console.log(`[CLOSE SHORT 3M] ${coinName} | bbms: ${bbmsPercent.toFixed(2)}%`);

          const msg =
            `CLOSE SHORT ${coinName} (3m)\n` +
            `bbms: ${bbmsPercent.toFixed(2)}%\n` +
            `Link: ${shortLink}`;

          const sent = await sendTelegramMessage(msg);
          if (sent) counts.closeSent++;
        }
      }
    }

    await sleep(40);
  }

  console.log('\n--- THỐNG KÊ ĐÓNG LỆNH (3M) ---');
  console.log(`1. Coin đang countdown 1H: ${counts.activeInCountdown}`);
  console.log(`2. Sau lọc bbms < ${MAX_BBMS_CLOSE_3M}%: ${counts.afterBbmsClose}`);
  console.log(`3. Đã gửi báo ĐÓNG LỆNH: ${counts.closeSent}`);
  console.log('-------------------------------\n');
}

// =========================================================================
// NHÁNH 2: QUÉT MỞ LỆNH SHORT
// VOL > 1M -> NẾN 15M VỪA ĐÓNG > 2% -> BBT > 2% -> TÍNH HBBM 3M -> BÁO SHORT
// =========================================================================
async function runScanner() {
  console.log('=== BẮT ĐẦU QUÉT TÍN HIỆU SHORT 15M (NẾN ĐÓNG > 2%, BBT > 2%) ===\n');

  const currentTime = Date.now();
  const { totalSwaps, targetCoins } = await getFilteredMarkets();

  const counts = {
    totalSwaps,
    afterVol24h: targetCoins.length,
    afterCandleChange: 0,
    afterBbt: 0,
    shortSent: 0
  };

  for (const coin of targetCoins) {
    const symbol = coin.instId;
    const coinName = symbol.replace('-USDT-SWAP', '');
    const shortLink = `https://www.okx.com/trade-swap/${symbol.toLowerCase()}`;

    const candles15M = await getCandles(symbol, '15m', 50);
    if (!candles15M || candles15M.length < BB_PERIOD + 2) {
      await sleep(40);
      continue;
    }

    // candles15M[0] là nến đang chạy; candles15M.slice(1) là các nến đã đóng (mới -> cũ)
    const closed15MChronological = [...candles15M.slice(1)].reverse(); // Thứ tự cũ -> mới
    const lastClosedCandle = closed15MChronological[closed15MChronological.length - 1];

    const open1 = parseFloat(lastClosedCandle[1]);
    const close1 = parseFloat(lastClosedCandle[4]);

    if (!open1 || open1 <= 0 || !close1 || close1 <= 0) {
      await sleep(40);
      continue;
    }

    // 1. Lọc nến 15m vừa đóng tăng > 2%
    const candleChangePercent = ((close1 - open1) / open1) * 100;

    if (candleChangePercent > MIN_CANDLE_CHANGE) {
      counts.afterCandleChange++;

      // 2. Tính bbt = chênh lệch % giá đóng nến 15m vừa đóng với BB trên nến 15m vừa đóng
      const closes = closed15MChronological.map((c) => parseFloat(c[4]));
      const bb = calculateBB(closes, BB_PERIOD, BB_STD_MULT);

      if (bb && bb.upper > 0) {
        const bbtPercent = ((close1 - bb.upper) / bb.upper) * 100;

        if (bbtPercent > MIN_BBT_15M) {
          counts.afterBbt++;

          const shortSignalKey = `${symbol}_SHORT_SIGNAL`;
          const currentLog = loadSentLog();
          const lastSent = currentLog[shortSignalKey] || 0;

          if (currentTime - lastSent >= COUNTDOWN_1H) {
            // 3. Gọi nến 3m của coin thỏa mãn để tính Hbbm (nến 3m vừa đóng)
            let hbbmText = 'N/A';
            const candles3M = await getCandles(symbol, '3m', 50);

            if (candles3M && candles3M.length >= BB_PERIOD + 2) {
              const closed3MChronological = [...candles3M.slice(1)].reverse(); // Thứ tự cũ -> mới
              const lastClosed3M = closed3MChronological[closed3MChronological.length - 1];
              const close3M = parseFloat(lastClosed3M[4]);
              const closes3M = closed3MChronological.map((c) => parseFloat(c[4]));
              const bb3M = calculateBB(closes3M, BB_PERIOD, BB_STD_MULT);

              if (close3M > 0 && bb3M && bb3M.middle > 0) {
                const hbbmPercent = ((close3M - bb3M.middle) / bb3M.middle) * 100;
                const sign = hbbmPercent >= 0 ? '+' : '';
                hbbmText = `${sign}${hbbmPercent.toFixed(2)}%`;
              }
            }

            currentLog[shortSignalKey] = currentTime;
            saveSentLog(currentLog);

            const volM = (coin.volUsdt / 1_000_000).toFixed(2);
            console.log(
              `[SHORT 15M] ${coinName} | Nến 15m: +${candleChangePercent.toFixed(2)}% | bbt: +${bbtPercent.toFixed(2)}% | Hbbm(3m): ${hbbmText} | Vol: ${volM}M`
            );

            const msg =
              `SHORT ${coinName} (15m)\n` +
              `Nến 15m: +${candleChangePercent.toFixed(2)}%\n` +
              `bbt: +${bbtPercent.toFixed(2)}%\n` +
              `Hbbm (3m): ${hbbmText}\n` +
              `Vol 24h: ${volM}M USDT\n` +
              `Link: ${shortLink}`;

            const sent = await sendTelegramMessage(msg);
            if (sent) counts.shortSent++;
          }
        }
      }
    }

    await sleep(40);
  }

  console.log('\n--- THỐNG KÊ QUÉT (15M) ---');
  console.log(`1. Tổng cặp USDT-SWAP: ${counts.totalSwaps}`);
  console.log(`2. Sau lọc Vol 24h > ${MIN_VOL_24H / 1_000_000}M: ${counts.afterVol24h}`);
  console.log(`3. Sau lọc nến 15m vừa đóng > ${MIN_CANDLE_CHANGE}%: ${counts.afterCandleChange}`);
  console.log(`4. Sau lọc bbt > ${MIN_BBT_15M}%: ${counts.afterBbt}`);
  console.log(`5. Đã gửi báo SHORT: ${counts.shortSent}`);
  console.log('---------------------------\n');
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
