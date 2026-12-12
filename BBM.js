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

// Cấu hình thời gian Countdown 8H
const COUNTDOWN_8H = 8 * 60 * 60 * 1000;

// Cấu hình các ngưỡng điều kiện
const MIN_VOL_24H = 3_000_000;      // Volume 24h > 3 triệu USDT
const SHORT_OPEN_OBT_MIN = 1.5;     // obt > 1.5% -> Mở SHORT
const LONG_OPEN_OBD_MAX = -1.5;     // obd < -1.5% -> Mở LONG
const SHORT_CLOSE_HBT_MAX = 0.5;    // hbt < 0.5% -> Đóng SHORT
const LONG_CLOSE_HBD_MIN = -0.5;    // hbd > -0.5% -> Đóng LONG

// Thông số chỉ báo Bollinger Bands
const BB_PERIOD = 20;
const BB_STD_DEV = 2;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Dọn dẹp log hết hạn sau 8H cho cả 2 nhánh SHORT & LONG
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

// Tính Bollinger Bands (Upper, Middle, Lower) trên 20 nến gần nhất (bao gồm nến hiện tại)
function calculateCurrentBB(candlesChronological, period = 20, multiplier = 2) {
  if (candlesChronological.length < period) return null;

  const recentCandles = candlesChronological.slice(-period);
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

// Lấy danh sách USDT-SWAP và chỉ lọc Volume 24h > 3M USDT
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
// HÀM QUÉT TỔNG HỢP NẾN 15M: MỞ & ĐÓNG LỆNH SHORT / LONG (COUNTDOWN 8H)
// =========================================================================
async function runScanner() {
  console.log('=== BẮT ĐẦU QUÉT TÍN HIỆU SHORT & LONG NẾN 15M (COUNTDOWN 8H) ===\n');

  const currentTime = Date.now();
  const { totalSwaps, targetCoins } = await getFilteredMarkets();
  const initialLog = loadSentLog();

  const counts = {
    totalSwaps,
    afterVol24h: targetCoins.length,
    shortOpened: 0,
    shortClosed: 0,
    longOpened: 0,
    longClosed: 0
  };

  // Gom danh sách coin đạt Vol 24h > 3M + các coin đang nằm trong countdown đóng lệnh SHORT/LONG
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
    const shortName = symbol.replace('-USDT-SWAP', '');
    const coinName = escapeHtml(shortName);
    const link = `https://www.okx.com/trade-swap/${symbol.toLowerCase()}`;

    const latestLog = loadSentLog();
    const shortTrackerTime = latestLog[`${symbol}_SHORT_TRACKER`] || 0;
    const longTrackerTime = latestLog[`${symbol}_LONG_TRACKER`] || 0;

    const isTrackingShort =
      shortTrackerTime > 0 && currentTime - shortTrackerTime < COUNTDOWN_8H;
    const isTrackingLong =
      longTrackerTime > 0 && currentTime - longTrackerTime < COUNTDOWN_8H;
    const passesVol = coin.volUsdt > MIN_VOL_24H;

    // Nếu không đạt điều kiện Vol 24h và cũng không nằm trong countdown nào -> Bỏ qua
    if (!passesVol && !isTrackingShort && !isTrackingLong) {
      continue;
    }

    const candles15M = await getCandles(symbol, '15m', 50);
    if (!candles15M || candles15M.length < BB_PERIOD + 2) {
      await sleep(40);
      continue;
    }

    // Nến 15m hiện tại (index 0) và mảng nến sắp xếp theo thứ tự thời gian cũ -> mới
    const currentCandle15M = candles15M[0];
    const candlesChronological = [...candles15M].reverse();

    const currentOpen15M = parseFloat(currentCandle15M[1]);  // Giá mở nến 15m hiện tại
    const currentClose15M = parseFloat(currentCandle15M[4]); // Giá hiện tại của nến 15m hiện tại

    const bb15M = calculateCurrentBB(candlesChronological, BB_PERIOD, BB_STD_DEV);

    if (
      !bb15M ||
      bb15M.upper <= 0 ||
      bb15M.lower <= 0 ||
      currentOpen15M <= 0 ||
      currentClose15M <= 0
    ) {
      await sleep(40);
      continue;
    }

    // Tính các chỉ số % chênh lệch so với Bollinger Bands nến 15m hiện tại:
    // obt = chênh lệch % giá mở nến 15m hiện tại với BB trên
    const obt = ((currentOpen15M - bb15M.upper) / bb15M.upper) * 100;
    // obd = chênh lệch % giá mở nến 15m hiện tại với BB dưới
    const obd = ((currentOpen15M - bb15M.lower) / bb15M.lower) * 100;
    // hbt = chênh lệch % giá hiện tại của nến 15m hiện tại với BB trên
    const hbt = ((currentClose15M - bb15M.upper) / bb15M.upper) * 100;
    // hbd = chênh lệch % giá hiện tại của nến 15m hiện tại với BB dưới
    const hbd = ((currentClose15M - bb15M.lower) / bb15M.lower) * 100;

    // =====================================================================
    // 1. NHÁNH MỞ LỆNH SHORT: Vol 24h đạt chuẩn & obt > 1.5%
    // =====================================================================
    if (passesVol && obt > SHORT_OPEN_OBT_MIN) {
      const shortSignalKey = `${symbol}_SHORT_SIGNAL`;
      const shortTrackerKey = `${symbol}_SHORT_TRACKER`;
      const currentLog = loadSentLog();
      const lastShortSent = currentLog[shortSignalKey] || 0;

      if (currentTime - lastShortSent >= COUNTDOWN_8H) {
        currentLog[shortSignalKey] = currentTime;
        currentLog[shortTrackerKey] = currentTime;
        saveSentLog(currentLog);

        const volStr = `${(coin.volUsdt / 1_000_000).toFixed(2)}M`;
        const obtStr = `+${obt.toFixed(2)}%`;
        const hbtStr = `${hbt >= 0 ? '+' : ''}${hbt.toFixed(2)}%`;

        console.log(`[SHORT SIGNAL] ${symbol} | Vol24h: ${volStr} | obt: ${obtStr} | hbt: ${hbtStr}`);

        const msg =
          `<b>🔴 SHORT ${coinName}</b>\n` +
          `• Vol 24h: <b>${volStr} USDT</b>\n` +
          `• obt (15m): <b>${obtStr}</b> (> 1.5%)\n` +
          `• hbt (15m): <b>${hbtStr}</b>\n` +
          `• BB Upper (15m): <b>${bb15M.upper}</b>\n` +
          `<a href="${link}">🔗 Giao dịch OKX</a>`;

        const sent = await sendTelegramMessage(msg);
        if (sent) counts.shortOpened++;
      }
    }

    // =====================================================================
    // 2. NHÁNH MỞ LỆNH LONG: Vol 24h đạt chuẩn & obd < -1.5%
    // =====================================================================
    if (passesVol && obd < LONG_OPEN_OBD_MAX) {
      const longSignalKey = `${symbol}_LONG_SIGNAL`;
      const longTrackerKey = `${symbol}_LONG_TRACKER`;
      const currentLog = loadSentLog();
      const lastLongSent = currentLog[longSignalKey] || 0;

      if (currentTime - lastLongSent >= COUNTDOWN_8H) {
        currentLog[longSignalKey] = currentTime;
        currentLog[longTrackerKey] = currentTime;
        saveSentLog(currentLog);

        const volStr = `${(coin.volUsdt / 1_000_000).toFixed(2)}M`;
        const obdStr = `${obd.toFixed(2)}%`;
        const hbdStr = `${hbd >= 0 ? '+' : ''}${hbd.toFixed(2)}%`;

        console.log(`[LONG SIGNAL] ${symbol} | Vol24h: ${volStr} | obd: ${obdStr} | hbd: ${hbdStr}`);

        const msg =
          `<b>🟢 LONG ${coinName}</b>\n` +
          `• Vol 24h: <b>${volStr} USDT</b>\n` +
          `• obd (15m): <b>${obdStr}</b> (< -1.5%)\n` +
          `• hbd (15m): <b>${hbdStr}</b>\n` +
          `• BB Lower (15m): <b>${bb15M.lower}</b>\n` +
          `<a href="${link}">🔗 Giao dịch OKX</a>`;

        const sent = await sendTelegramMessage(msg);
        if (sent) counts.longOpened++;
      }
    }

    // =====================================================================
    // 3. NHÁNH ĐÓNG LỆNH SHORT: Đang lưu countdown SHORT & hbt < 0.5%
    // =====================================================================
    if (isTrackingShort && hbt < SHORT_CLOSE_HBT_MAX) {
      const currentLog = loadSentLog();
      const trackerTime = currentLog[`${symbol}_SHORT_TRACKER`] || 0;
      const closeAlertKey = `${symbol}_SHORT_CLOSE_ALERT`;
      const lastCloseAlert = currentLog[closeAlertKey] || 0;

      if (trackerTime > 0 && currentTime - trackerTime < COUNTDOWN_8H && lastCloseAlert < trackerTime) {
        currentLog[closeAlertKey] = currentTime;
        saveSentLog(currentLog);

        const hbtStr = `${hbt >= 0 ? '+' : ''}${hbt.toFixed(2)}%`;
        console.log(`[CLOSE SHORT] ${symbol} | hbt (15m): ${hbtStr}`);

        const msg =
          `<b>🟡 ĐÓNG LỆNH SHORT ${coinName}</b>\n` +
          `• hbt (15m): <b>${hbtStr}</b> (< 0.5%)\n` +
          `• BB Upper (15m): <b>${bb15M.upper}</b>\n` +
          `<a href="${link}">🔗 Giao dịch OKX</a>`;

        const sent = await sendTelegramMessage(msg);
        if (sent) counts.shortClosed++;
      }
    }

    // =====================================================================
    // 4. NHÁNH ĐÓNG LỆNH LONG: Đang lưu countdown LONG & hbd > -0.5%
    // =====================================================================
    if (isTrackingLong && hbd > LONG_CLOSE_HBD_MIN) {
      const currentLog = loadSentLog();
      const trackerTime = currentLog[`${symbol}_LONG_TRACKER`] || 0;
      const closeAlertKey = `${symbol}_LONG_CLOSE_ALERT`;
      const lastCloseAlert = currentLog[closeAlertKey] || 0;

      if (trackerTime > 0 && currentTime - trackerTime < COUNTDOWN_8H && lastCloseAlert < trackerTime) {
        currentLog[closeAlertKey] = currentTime;
        saveSentLog(currentLog);

        const hbdStr = `${hbd >= 0 ? '+' : ''}${hbd.toFixed(2)}%`;
        console.log(`[CLOSE LONG] ${symbol} | hbd (15m): ${hbdStr}`);

        const msg =
          `<b>🟡 ĐÓNG LỆNH LONG ${coinName}</b>\n` +
          `• hbd (15m): <b>${hbdStr}</b> (> -0.5%)\n` +
          `• BB Lower (15m): <b>${bb15M.lower}</b>\n` +
          `<a href="${link}">🔗 Giao dịch OKX</a>`;

        const sent = await sendTelegramMessage(msg);
        if (sent) counts.longClosed++;
      }
    }

    await sleep(40);
  }

  console.log('\n--- THỐNG KÊ TỔNG HỢP (COUNTDOWN 8H) ---');
  console.log(`1. Tổng cặp USDT-SWAP: ${counts.totalSwaps}`);
  console.log(`2. Sau lọc Vol 24h > ${MIN_VOL_24H / 1_000_000}M: ${counts.afterVol24h}`);
  console.log(`3. Đã báo mở SHORT (obt > ${SHORT_OPEN_OBT_MIN}%): ${counts.shortOpened}`);
  console.log(`4. Đã báo mở LONG (obd < ${LONG_OPEN_OBD_MAX}%): ${counts.longOpened}`);
  console.log(`5. Đã báo đóng SHORT (hbt < ${SHORT_CLOSE_HBT_MAX}%): ${counts.shortClosed}`);
  console.log(`6. Đã báo đóng LONG (hbd > ${LONG_CLOSE_HBD_MIN}%): ${counts.longClosed}`);
  console.log('----------------------------------------\n');
}

async function main() {
  try {
    await runScanner();
  } catch (err) {
    console.error('Lỗi trong hàm main():', err.message);
  }
}

main();
