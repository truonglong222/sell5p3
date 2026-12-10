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

// Cấu hình thời gian Cooldown / Countdown 4H cho cả 2 nhánh
const SHORT_COOLDOWN_TIME = 4 * 60 * 60 * 1000; // Nhánh SHORT: Cooldown 4 giờ
const CLOSE_COOLDOWN_TIME = 4 * 60 * 60 * 1000; // Nhánh Đóng lệnh: Countdown 4 giờ

// Cấu hình các ngưỡng điều kiện
const MIN_VOL_24H = 3_000_000;             // Volume 24h > 3 triệu USDT
const MIN_BBT_15M = 0.0;                   // bbt (15m - nến vừa đóng) > 0%
const MAX_BBT_15M = 1.0;                   // bbt (15m - nến vừa đóng) < 1%
const MAX_DIFF_EMA20_15M = -1.0;           // diffema20 (15m) < -1%
const MAX_DIFF_EMA20_1H = -3.0;            // diffema20 (1H) < -3%
const MAX_EG_15M = 0.3;                    // eg (15m - nến hiện tại) < 0.3% + nến 15m vừa đóng đỏ

const EMA20_PERIOD = 20;                   // Chu kỳ EMA 20
const BB_PERIOD = 20;                      // Chu kỳ Bollinger Bands 20
const BB_STD_DEV = 2;                      // Độ lệch chuẩn Bollinger Bands 2
const ATR_PERIOD = 14;                     // Chu kỳ ATR 14

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Dọn dẹp log hết hạn theo từng mốc thời gian của mỗi nhánh
function cleanExpiredLogs(logData) {
  const now = Date.now();
  const cleanedLog = {};

  for (const [key, timestamp] of Object.entries(logData)) {
    if (key.endsWith('_SHORT_BBT_EMA20')) {
      if (now - timestamp < SHORT_COOLDOWN_TIME) {
        cleanedLog[key] = timestamp;
      }
    } else if (key.endsWith('_CLOSE_TRACKER') || key.endsWith('_CLOSE_ALERT')) {
      if (now - timestamp < CLOSE_COOLDOWN_TIME) {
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

// Tính diffema (%) từ chuỗi EMA đã tính sẵn (thứ tự cũ -> mới)
function getDiffEmaFromSeries(emaSeries, lookbackCandles) {
  const emaNewestFirst = [...emaSeries].reverse();

  const emaCandle1 = emaNewestFirst[0];
  const emaCandleN = emaNewestFirst[lookbackCandles - 1];

  if (emaCandle1 === null || emaCandleN === null || emaCandleN <= 0) {
    return null;
  }

  return ((emaCandle1 - emaCandleN) / emaCandleN) * 100;
}

// Tính diffema (%) theo chu kỳ EMA `period` trong khoảng `lookbackCandles` nến gần nhất
function getDiffEma(closedCandlesChronological, period, lookbackCandles = period) {
  const closes = closedCandlesChronological.map((c) => parseFloat(c[4]));
  const emaSeries = calculateEMAArray(closes, period);
  return getDiffEmaFromSeries(emaSeries, lookbackCandles);
}

// Tính các dải Bollinger Bands (Upper, Middle, Lower) tại nến vừa đóng (thứ tự cũ -> mới)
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

// Tính ATR% (Wilder's Smoothing) tại nến vừa đóng (thứ tự cũ -> mới)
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

  let atr = 0;
  for (let i = 0; i < period; i++) {
    atr += trList[i];
  }
  atr /= period;

  for (let i = period; i < trList.length; i++) {
    atr = (atr * (period - 1) + trList[i]) / period;
  }

  const latestClose = parseFloat(
    closedCandlesChronological[closedCandlesChronological.length - 1][4]
  );
  if (latestClose <= 0) return null;

  return (atr / latestClose) * 100;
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
// HÀM QUÉT TỔNG HỢP: GỌI NẾN 15M 1 LẦN VÀ PHÂN NHÁNH TRỰC TIẾP
// =========================================================================
async function runScanner() {
  console.log('=== BẮT ĐẦU QUÉT TÍN HIỆU SHORT & ĐÓNG LỆNH ===\n');

  const currentTime = Date.now();
  const { totalSwaps, targetCoins } = await getFilteredMarkets();

  const counts = {
    totalSwaps,
    afterVol24h: targetCoins.length,
    afterBbt_15M: 0,
    afterDiffEma20_15M: 0,
    afterDiffEma20_1H: 0,
    afterShortCooldown: 0,
    shortTelegramSent: 0,
    closeTelegramSent: 0
  };

  for (const coin of targetCoins) {
    const symbol = coin.instId;
    const shortName = symbol.replace('-USDT-SWAP', '');
    const coinName = escapeHtml(shortName);
    const link = `https://www.okx.com/trade-swap/${symbol.toLowerCase()}`;

    // 1. Gọi dữ liệu nến 15m của coin
    const candles15M = await getCandles(symbol, '15m', 100);
    if (!candles15M || candles15M.length < Math.max(BB_PERIOD, EMA20_PERIOD * 2, ATR_PERIOD) + 5) {
      await sleep(50);
      continue;
    }

    const currentCandle15M = candles15M[0];          // Nến 15m hiện tại đang chạy
    const closed15MNewestFirst = candles15M.slice(1); // Các nến 15m đã đóng
    const closed15MChronological = [...closed15MNewestFirst].reverse();

    const bb15M = calculateLatestBB(closed15MChronological, BB_PERIOD, BB_STD_DEV);
    const closes15MChronological = closed15MChronological.map((c) => parseFloat(c[4]));
    const ema20Series15M = calculateEMAArray(closes15MChronological, EMA20_PERIOD);
    const ema20ClosedCandle1_15M = ema20Series15M[ema20Series15M.length - 1];

    // Thông số của nến 15m hiện tại đang chạy
    const currentLow15M = parseFloat(currentCandle15M[3]);

    // Thông số của nến 15m vừa đóng
    const openClosedCandle1_15M = parseFloat(closed15MNewestFirst[0][1]);
    const highClosedCandle1_15M = parseFloat(closed15MNewestFirst[0][2]);
    const closeClosedCandle1_15M = parseFloat(closed15MNewestFirst[0][4]);

    if (
      !bb15M ||
      bb15M.upper <= 0 ||
      bb15M.middle <= 0 ||
      bb15M.lower <= 0 ||
      ema20ClosedCandle1_15M === null ||
      ema20ClosedCandle1_15M <= 0 ||
      currentLow15M <= 0 ||
      openClosedCandle1_15M <= 0 ||
      highClosedCandle1_15M <= 0 ||
      closeClosedCandle1_15M <= 0
    ) {
      await sleep(50);
      continue;
    }

    // bbt (15m) tính theo nến 15m vừa đóng
    const bbtPercent15M = ((highClosedCandle1_15M - bb15M.upper) / bb15M.upper) * 100;
    // Hte (15m) tính theo nến 15m vừa đóng (chỉ dùng để hiển thị, không lọc)
    const htePercent15M = ((bb15M.upper - ema20ClosedCandle1_15M) / ema20ClosedCandle1_15M) * 100;
    // eg (15m) tính theo nến 15m hiện tại đang chạy
    const egPercent15M = ((currentLow15M - ema20ClosedCandle1_15M) / ema20ClosedCandle1_15M) * 100;
    const isClosedCandle15MRed = closeClosedCandle1_15M < openClosedCandle1_15M;

    // ---------------------------------------------------------------------
    // NHÁNH 1: NẾU 0% < bbt (15m vừa đóng) < 1% -> ĐƯA VÀO XÉT CÁC ĐIỀU KIỆN BÁO SHORT
    // ---------------------------------------------------------------------
    if (bbtPercent15M > MIN_BBT_15M && bbtPercent15M < MAX_BBT_15M) {
      counts.afterBbt_15M++;

      // Kiểm tra diffema20 (15m) < -1%
      const diffema20_15M = getDiffEmaFromSeries(ema20Series15M, EMA20_PERIOD);
      if (diffema20_15M !== null && diffema20_15M < MAX_DIFF_EMA20_15M) {
        counts.afterDiffEma20_15M++;

        // Kiểm tra diffema20 (1H) < -3%
        const candles1H = await getCandles(symbol, '1H', 100);
        if (candles1H && candles1H.length >= EMA20_PERIOD * 2 + 5) {
          const closed1HNewestFirst = candles1H.slice(1);
          const closed1HChronological = [...closed1HNewestFirst].reverse();

          const diffema20_1H = getDiffEma(closed1HChronological, EMA20_PERIOD);
          if (diffema20_1H !== null && diffema20_1H < MAX_DIFF_EMA20_1H) {
            counts.afterDiffEma20_1H++;

            const shortSignalKey = `${symbol}_SHORT_BBT_EMA20`;
            const closeTrackerKey = `${symbol}_CLOSE_TRACKER`;
            const latestLog = loadSentLog();
            const lastShortSent = latestLog[shortSignalKey] || 0;

            if (currentTime - lastShortSent >= SHORT_COOLDOWN_TIME) {
              counts.afterShortCooldown++;

              // Tính thêm ATR% (15m) khi coin thỏa mãn tất cả điều kiện
              const atrPercent15M = calculateLatestATRPercent(closed15MChronological, ATR_PERIOD);

              // Lưu mốc cooldown nhánh SHORT (4H) và kích hoạt countdown nhánh Đóng lệnh (4H)
              latestLog[shortSignalKey] = currentTime;
              latestLog[closeTrackerKey] = currentTime;
              saveSentLog(latestLog);

              const volStr = `${(coin.volUsdt / 1_000_000).toFixed(2)}M`;
              const bbt15MStr = `${bbtPercent15M >= 0 ? '+' : ''}${bbtPercent15M.toFixed(2)}%`;
              const hte15MStr = `${htePercent15M >= 0 ? '+' : ''}${htePercent15M.toFixed(2)}%`;
              const diff20_15MStr = `${diffema20_15M >= 0 ? '+' : ''}${diffema20_15M.toFixed(2)}%`;
              const diff20_1HStr = `${diffema20_1H >= 0 ? '+' : ''}${diffema20_1H.toFixed(2)}%`;
              const atr15MStr = atrPercent15M !== null ? `${atrPercent15M.toFixed(2)}%` : 'N/A';

              console.log(
                `[SHORT SIGNAL] ${symbol} | Vol24h: ${volStr} | bbt (15m): ${bbt15MStr} | Hte (15m): ${hte15MStr} | diffema20 (15m): ${diff20_15MStr} | diffema20 (1H): ${diff20_1HStr} | ATR (15m): ${atr15MStr}`
              );

              const msg =
                `<b>🔴 SHORT ${coinName}</b>\n` +
                `• Vol 24h: <b>${volStr} USDT</b>\n` +
                `• bbt (15m): <b>${bbt15MStr}</b>\n` +
                `• Hte (15m): <b>${hte15MStr}</b>\n` +
                `• diffema20 (15m): <b>${diff20_15MStr}</b>\n` +
                `• diffema20 (1H): <b>${diff20_1HStr}</b>\n` +
                `• ATR (15m): <b>${atr15MStr}</b>\n` +
                `<a href="${link}">🔗 Giao dịch OKX</a>`;

              const isSent = await sendTelegramMessage(msg);
              if (isSent) {
                counts.shortTelegramSent++;
              }
            }
          }
        }
      }
    }

    // ---------------------------------------------------------------------
    // NHÁNH 2: NẾU eg (15m hiện tại) < 0.3%, NẾN 15M VỪA ĐÓNG ĐỎ VÀ ĐANG TRONG COUNTDOWN -> BÁO ĐÓNG LỆNH
    // ---------------------------------------------------------------------
    if (egPercent15M < MAX_EG_15M && isClosedCandle15MRed) {
      const latestLog = loadSentLog();
      const trackerKey = `${symbol}_CLOSE_TRACKER`;
      const trackerTime = latestLog[trackerKey] || 0;

      // Kiểm tra coin có đang nằm trong danh sách countdown 4H hay không
      if (trackerTime > 0 && currentTime - trackerTime < CLOSE_COOLDOWN_TIME) {
        const closeAlertKey = `${symbol}_CLOSE_ALERT`;
        const lastCloseAlertTime = latestLog[closeAlertKey] || 0;

        // Chỉ báo đóng lệnh 1 lần cho tín hiệu SHORT đang theo dõi
        if (lastCloseAlertTime < trackerTime) {
          latestLog[closeAlertKey] = currentTime;
          saveSentLog(latestLog);

          const egStr = `${egPercent15M >= 0 ? '+' : ''}${egPercent15M.toFixed(2)}%`;

          console.log(`[CLOSE SIGNAL] ${symbol} | eg (15m hiện tại): ${egStr} | Nến 15m vừa đóng: Đỏ`);

          const msg =
            `<b>🟢 Đóng lệnh ${coinName}</b>\n` +
            `• eg (15m): <b>${egStr}</b> (Nến 15m vừa đóng đỏ)\n` +
            `<a href="${link}">🔗 Giao dịch OKX</a>`;

          const isSent = await sendTelegramMessage(msg);
          if (isSent) {
            counts.closeTelegramSent++;
          }
        }
      }
    }

    await sleep(50);
  }

  console.log('\n--- THỐNG KÊ TỔNG HỢP ---');
  console.log(`1. Tổng cặp USDT-SWAP: ${counts.totalSwaps}`);
  console.log(`2. Sau lọc Vol 24h > ${MIN_VOL_24H / 1_000_000}M: ${counts.afterVol24h}`);
  console.log(`3. Sau lọc ${MIN_BBT_15M}% < bbt (15m vừa đóng) < ${MAX_BBT_15M}%: ${counts.afterBbt_15M}`);
  console.log(`4. Sau lọc diffema20 (15m) < ${MAX_DIFF_EMA20_15M}%: ${counts.afterDiffEma20_15M}`);
  console.log(`5. Sau lọc diffema20 (1H) < ${MAX_DIFF_EMA20_1H}%: ${counts.afterDiffEma20_1H}`);
  console.log(`6. Sau lọc Cooldown SHORT (4H): ${counts.afterShortCooldown}`);
  console.log(`7. Đã gửi Telegram SHORT: ${counts.shortTelegramSent}`);
  console.log(`8. Đã gửi Telegram Đóng lệnh: ${counts.closeTelegramSent}`);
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
