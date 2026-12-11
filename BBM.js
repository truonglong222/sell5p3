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

// Cấu hình các ngưỡng điều kiện chung & nhánh LONG
const MIN_VOL_24H = 3_000_000;             // Volume 24h > 3 triệu USDT
const MIN_BD15_PERCENT = 1.0;              // bd15 (15m hiện tại) > 1%
const MIN_DIFF_EMA20_15M = -2.0;           // diffema20 (10 nến 15m gần nhất) > -2%
const EMA20_LOOKBACK_15M = 10;             // 10 nến 15m gần nhất

const MIN_BBT_15M_LONG = 0.0;              // bbt (15m hiện tại) > 0%
const MAX_EG_15M_LONG = 0.5;               // eg (15m hiện tại) < 0.5%
const MIN_DIFF_EMA20_1H = 0.0;             // diffema20 (1H) > 0% -> Mở Long
const MIN_BBT_1H_CLOSE_LONG = 0.0;         // bbt (1H hiện tại) > 0% -> Đóng Long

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

// Dọn dẹp log hết hạn sau 8H cho nhánh LONG
function cleanExpiredLogs(logData) {
  const now = Date.now();
  const cleanedLog = {};

  const validSuffixes = [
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

// Tính diffema (%) từ chuỗi EMA đã tính sẵn trong khoảng `lookbackCandles` nến gần nhất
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
// HÀM QUÉT TỔNG HỢP: LỌC NẾN 15M -> GỌI NẾN 1H -> XỬ LÝ MỞ & ĐÓNG LỆNH LONG
// =========================================================================
async function runScanner() {
  console.log('=== BẮT ĐẦU QUÉT TÍN HIỆU LONG & ĐÓNG LỆNH LONG (COUNTDOWN 8H) ===\n');

  const currentTime = Date.now();
  const { totalSwaps, targetCoins } = await getFilteredMarkets();
  const initialLog = loadSentLog();

  const counts = {
    totalSwaps,
    afterVol24h: targetCoins.length,
    afterBd15: 0,
    afterDiffEma20_15M: 0,
    afterLong15MConditions: 0,
    afterDiffEma20_1H: 0,
    longOpened: 0,
    longClosed: 0
  };

  // Tạo tập hợp tất cả coin cần kiểm tra (coin đạt Vol > 3M + coin đang trong countdown đóng lệnh Long)
  const symbolMap = new Map();
  for (const coin of targetCoins) {
    symbolMap.set(coin.instId, coin);
  }
  for (const key of Object.keys(initialLog)) {
    if (key.endsWith('_LONG_TRACKER')) {
      const sym = key.replace('_LONG_TRACKER', '');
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
    const isTrackingLong =
      longTrackerTime > 0 && currentTime - longTrackerTime < COUNTDOWN_8H;

    // ---------------------------------------------------------------------
    // BƯỚC 1: KIỂM TRA BỘ LỌC NẾN 15M (Vol > 3M, bd15 > 1%, diffema20 > -2%, bbt > 0%, eg < 0.5%)
    // ---------------------------------------------------------------------
    let passedLong15M = false;
    let bd15Percent = 0;
    let diffema20_15M = 0;
    let bbtPercent15M = 0;
    let egPercent15M = 0;

    if (coin.volUsdt > MIN_VOL_24H) {
      const candles15M = await getCandles(symbol, '15m', 100);
      if (candles15M && candles15M.length >= Math.max(BB_PERIOD, EMA20_PERIOD + EMA20_LOOKBACK_15M) + 5) {
        const currentCandle15M = candles15M[0];
        const closed15MNewestFirst = candles15M.slice(1);
        const closed15MChronological = [...closed15MNewestFirst].reverse();

        const currentOpen15M = parseFloat(currentCandle15M[1]);
        const currentHigh15M = parseFloat(currentCandle15M[2]);
        const currentLow15M = parseFloat(currentCandle15M[3]);
        const currentClose15M = parseFloat(currentCandle15M[4]); // Giá hiện tại

        if (currentOpen15M > 0 && currentClose15M > 0 && currentHigh15M > 0 && currentLow15M > 0) {
          // bd15 = (giá hiện tại - giá mở cửa nến 15m hiện tại) theo %
          bd15Percent = ((currentClose15M - currentOpen15M) / currentOpen15M) * 100;

          if (bd15Percent > MIN_BD15_PERCENT) {
            counts.afterBd15++;

            const closes15MChronological = closed15MChronological.map((c) => parseFloat(c[4]));
            const ema20Series15M = calculateEMAArray(closes15MChronological, EMA20_PERIOD);
            const ema20ClosedCandle1_15M = ema20Series15M[ema20Series15M.length - 1];
            const diff15M = getDiffEmaFromSeries(ema20Series15M, EMA20_LOOKBACK_15M);

            if (diff15M !== null && diff15M > MIN_DIFF_EMA20_15M && ema20ClosedCandle1_15M > 0) {
              const bb15M = calculateLatestBB(closed15MChronological, BB_PERIOD, BB_STD_DEV);
              if (bb15M && bb15M.upper > 0) {
                counts.afterDiffEma20_15M++;

                const bbt15 = ((currentHigh15M - bb15M.upper) / bb15M.upper) * 100;
                const eg15 = ((currentLow15M - ema20ClosedCandle1_15M) / ema20ClosedCandle1_15M) * 100;

                if (bbt15 > MIN_BBT_15M_LONG && eg15 < MAX_EG_15M_LONG) {
                  counts.afterLong15MConditions++;
                  passedLong15M = true;
                  diffema20_15M = diff15M;
                  bbtPercent15M = bbt15;
                  egPercent15M = eg15;
                }
              }
            }
          }
        }
      }
    }

    // Nếu không đạt điều kiện 15m mở Long và cũng không nằm trong countdown đóng Long -> Bỏ qua
    if (!passedLong15M && !isTrackingLong) {
      await sleep(40);
      continue;
    }

    // ---------------------------------------------------------------------
    // BƯỚC 2: GỌI NẾN 1H CỦA NHỮNG COIN ĐẠT ĐIỀU KIỆN HOẶC ĐANG TRACKING LONG
    // ---------------------------------------------------------------------
    const candles1H = await getCandles(symbol, '1H', 100);
    if (!candles1H || candles1H.length < Math.max(BB_PERIOD, EMA20_PERIOD * 2) + 5) {
      await sleep(40);
      continue;
    }

    const currentCandle1H = candles1H[0];
    const closed1HNewestFirst = candles1H.slice(1);
    const closed1HChronological = [...closed1HNewestFirst].reverse();

    const bb1H = calculateLatestBB(closed1HChronological, BB_PERIOD, BB_STD_DEV);
    const currentHigh1H = parseFloat(currentCandle1H[2]);

    if (!bb1H || bb1H.upper <= 0 || currentHigh1H <= 0) {
      await sleep(40);
      continue;
    }

    const bbtPercent1H = ((currentHigh1H - bb1H.upper) / bb1H.upper) * 100;

    // 1. Kiểm tra mở lệnh LONG: Đạt lọc 15m + diffema20 (1H) > 0%
    if (passedLong15M) {
      const diffema20_1H = getDiffEma(closed1HChronological, EMA20_PERIOD);
      if (diffema20_1H !== null && diffema20_1H > MIN_DIFF_EMA20_1H) {
        counts.afterDiffEma20_1H++;

        const longSignalKey = `${symbol}_LONG_SIGNAL`;
        const longTrackerKey = `${symbol}_LONG_TRACKER`;
        const currentLog = loadSentLog();
        const lastLongSent = currentLog[longSignalKey] || 0;

        if (currentTime - lastLongSent >= COUNTDOWN_8H) {
          currentLog[longSignalKey] = currentTime;
          currentLog[longTrackerKey] = currentTime;
          saveSentLog(currentLog);

          const volStr = `${(coin.volUsdt / 1_000_000).toFixed(2)}M`;
          const bd15Str = `+${bd15Percent.toFixed(2)}%`;
          const diff15Str = `${diffema20_15M >= 0 ? '+' : ''}${diffema20_15M.toFixed(2)}%`;
          const diff1HStr = `+${diffema20_1H.toFixed(2)}%`;
          const bbt15Str = `+${bbtPercent15M.toFixed(2)}%`;
          const eg15Str = `${egPercent15M >= 0 ? '+' : ''}${egPercent15M.toFixed(2)}%`;

          console.log(
            `[LONG SIGNAL] ${symbol} | Vol24h: ${volStr} | bd15: ${bd15Str} | diffema20(15m): ${diff15Str} | diffema20(1H): ${diff1HStr} | bbt(15m): ${bbt15Str} | eg(15m): ${eg15Str}`
          );

          const msg =
            `<b>🟢 LONG ${coinName}</b>\n` +
            `• Vol 24h: <b>${volStr} USDT</b>\n` +
            `• bd15 (15m): <b>${bd15Str}</b>\n` +
            `• diffema20 (10 nến 15m): <b>${diff15Str}</b>\n` +
            `• diffema20 (1H): <b>${diff1HStr}</b>\n` +
            `• bbt (15m): <b>${bbt15Str}</b>\n` +
            `• eg (15m): <b>${eg15Str}</b>\n` +
            `<a href="${link}">🔗 Giao dịch OKX</a>`;

          const sent = await sendTelegramMessage(msg);
          if (sent) counts.longOpened++;
        }
      }
    }

    // 2. Kiểm tra đóng lệnh LONG: Đang trong countdown 8H lệnh Long & bbt (1H hiện tại) > 0%
    if (isTrackingLong && bbtPercent1H > MIN_BBT_1H_CLOSE_LONG) {
      const currentLog = loadSentLog();
      const trackerTime = currentLog[`${symbol}_LONG_TRACKER`] || 0;
      const closeAlertKey = `${symbol}_LONG_CLOSE_ALERT`;
      const lastCloseAlert = currentLog[closeAlertKey] || 0;

      if (trackerTime > 0 && currentTime - trackerTime < COUNTDOWN_8H && lastCloseAlert < trackerTime) {
        currentLog[closeAlertKey] = currentTime;
        saveSentLog(currentLog);

        const bbt1HStr = `+${bbtPercent1H.toFixed(2)}%`;
        console.log(`[CLOSE LONG] ${symbol} | bbt (1H hiện tại): ${bbt1HStr}`);

        const msg =
          `<b>🟡 ĐÓNG LỆNH LONG ${coinName}</b>\n` +
          `• bbt (1H hiện tại): <b>${bbt1HStr}</b> (> 0%)\n` +
          `<a href="${link}">🔗 Giao dịch OKX</a>`;

        const sent = await sendTelegramMessage(msg);
        if (sent) counts.longClosed++;
      }
    }

    await sleep(50);
  }

  console.log('\n--- THỐNG KÊ TỔNG HỢP (COUNTDOWN 8H) ---');
  console.log(`1. Tổng cặp USDT-SWAP: ${counts.totalSwaps}`);
  console.log(`2. Sau lọc Vol 24h > ${MIN_VOL_24H / 1_000_000}M: ${counts.afterVol24h}`);
  console.log(`3. Sau lọc bd15 (15m) > ${MIN_BD15_PERCENT}%: ${counts.afterBd15}`);
  console.log(`4. Sau lọc diffema20 (10 nến 15m) > ${MIN_DIFF_EMA20_15M}%: ${counts.afterDiffEma20_15M}`);
  console.log(`5. Sau lọc bbt (15m) > 0% & eg (15m) < 0.5%: ${counts.afterLong15MConditions}`);
  console.log(`6. Sau lọc diffema20 (1H) > ${MIN_DIFF_EMA20_1H}%: ${counts.afterDiffEma20_1H}`);
  console.log(`7. Đã báo mở LONG: ${counts.longOpened}`);
  console.log(`8. Đã báo đóng LONG: ${counts.longClosed}`);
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
