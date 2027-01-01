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
const TRADES_FILE = path.join(__dirname, 'paper_trades.json');
const HISTORY_FILE = path.join(__dirname, 'pnl_history.json');

// Cấu hình Cooldown 1 giờ cho nhánh mở lệnh SHORT
const COUNTDOWN_MS = 1 * 60 * 60 * 1000;

// Cấu hình các ngưỡng lọc
const MIN_VOL_24H = 1_000_000;   // Volume 24h > 1 triệu USDT
const MIN_CANDLE_CHANGE = 2.0;   // Nến 15m vừa đóng tăng > 2%
const MIN_BBT_15M = 2.0;         // bbt nến 15m vừa đóng > 2%
const MIN_HBBM_5M = 4.0;         // Hbbm nến 5m vừa đóng > 4%
const BB_PERIOD = 20;
const BB_STD_MULT = 2;

// Cấu hình Paper Trading (TP/SL theo Hbbm & Phí sàn)
const TP_SL_HBBM_MULT = 0.5;     // TP = +(0.5*Hbbm)%, SL = -(0.5*Hbbm)%
const FEE_ROUNDTRIP = 0.10;      // Phí Taker ước tính mở + đóng (0.10%)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// =========================================================================
// QUẢN LÝ FILE JSON (sent_ema.json, paper_trades.json, pnl_history.json)
// =========================================================================
function cleanExpiredLogs(logData) {
  const now = Date.now();
  const cleanedLog = {};

  for (const [key, timestamp] of Object.entries(logData)) {
    if (key.endsWith('_SHORT_SIGNAL') && now - timestamp < COUNTDOWN_MS) {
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

function loadPaperData() {
  try {
    if (fs.existsSync(TRADES_FILE)) {
      const data = fs.readFileSync(TRADES_FILE, 'utf8');
      const parsed = data.trim() ? JSON.parse(data) : {};
      return {
        openTrades: parsed.openTrades || {}
      };
    }
  } catch (e) {
    console.error('Lỗi khi đọc paper_trades.json:', e.message);
  }
  return { openTrades: {} };
}

function savePaperData(paperData) {
  try {
    fs.writeFileSync(TRADES_FILE, JSON.stringify(paperData, null, 2), 'utf8');
  } catch (e) {
    console.error('Lỗi khi lưu paper_trades.json:', e.message);
  }
}

// Ghi nhận lệnh vừa đóng vào pnl_history.json và tự tính lại tổng PnL
function appendPnlHistory(tradeRecord) {
  let history = [];

  try {
    if (fs.existsSync(HISTORY_FILE)) {
      const raw = fs.readFileSync(HISTORY_FILE, 'utf8').trim();
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed.history)) {
          history = parsed.history;
        }
      }
    }
  } catch (e) {
    // Nếu bạn xóa tay bị lỗi cú pháp JSON thì tự bắt đầu lại từ mảng rỗng
    history = [];
  }

  history.push(tradeRecord);

  let wins = 0;
  let losses = 0;
  let totalPnl = 0;

  for (const t of history) {
    totalPnl += Number(t.netPnl || 0);
    if (Number(t.netPnl || 0) > 0) wins++;
    else losses++;
  }

  const total = history.length;
  const winrate = total > 0 ? Number(((wins / total) * 100).toFixed(2)) : 0;

  const output = {
    summary: {
      total,
      wins,
      losses,
      winrate: `${winrate}%`,
      totalPnl: Number(totalPnl.toFixed(2))
    },
    history
  };

  try {
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(output, null, 2), 'utf8');
  } catch (e) {
    console.error('Lỗi khi lưu pnl_history.json:', e.message);
  }

  return output.summary;
}

// Tính Bollinger Band (upper, middle, lower) tại nến cuối cùng của mảng closes (cũ -> mới)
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
// KIỂM TRA CHẠM TP / SL CHO CÁC LỆNH SHORT ĐANG MỞ (DÙNG NẾN 5M)
// =========================================================================
async function checkOpenTradesTpSl() {
  console.log('=== KIỂM TRA TP / SL CÁC LỆNH SHORT ĐANG MỞ ===\n');

  const currentTime = Date.now();
  const paperData = loadPaperData();
  const openSymbols = Object.keys(paperData.openTrades);

  const counts = {
    openCount: openSymbols.length,
    closedByTp: 0,
    closedBySl: 0
  };

  for (const symbol of openSymbols) {
    const trade = paperData.openTrades[symbol];
    const coinName = symbol.replace('-USDT-SWAP', '');
    const shortLink = `https://www.okx.com/trade-swap/${symbol.toLowerCase()}`;

    const candles5M = await getCandles(symbol, '5m', 50);
    if (!candles5M || candles5M.length === 0) {
      await sleep(40);
      continue;
    }

    const all5MChronological = [...candles5M].reverse(); // Cũ -> mới

    // Dò các nến 5m tại/sau thời điểm mở lệnh để không bỏ sót râu nến giữa 2 lần chạy
    const relevantCandles = all5MChronological.filter(
      (c) => parseInt(c[0], 10) + 5 * 60 * 1000 > trade.entryTime
    );

    let closeReason = null;
    let exitPrice = 0;

    for (const c of relevantCandles) {
      const high = parseFloat(c[2]);
      const low = parseFloat(c[3]);

      // Ưu tiên kiểm tra SL trước nếu cùng 1 cây nến quét cả 2
      if (high >= trade.slPrice) {
        closeReason = 'SL';
        exitPrice = trade.slPrice;
        break;
      }
      if (low <= trade.tpPrice) {
        closeReason = 'TP';
        exitPrice = trade.tpPrice;
        break;
      }
    }

    if (closeReason) {
      const rawPnl = ((trade.entryPrice - exitPrice) / trade.entryPrice) * 100;
      const netPnl = rawPnl - FEE_ROUNDTRIP;

      delete paperData.openTrades[symbol];
      savePaperData(paperData);

      const summary = appendPnlHistory({
        symbol: coinName,
        reason: closeReason,
        entryTime: new Date(trade.entryTime).toISOString(),
        exitTime: new Date(currentTime).toISOString(),
        entryPrice: trade.entryPrice,
        exitPrice: Number(exitPrice.toFixed(6)),
        netPnl: Number(netPnl.toFixed(2))
      });

      if (closeReason === 'TP') counts.closedByTp++;
      else counts.closedBySl++;

      const pnlSign = netPnl >= 0 ? '+' : '';
      const totalSign = summary.totalPnl >= 0 ? '+' : '';

      console.log(
        `[${closeReason}] ${coinName} | PnL: ${pnlSign}${netPnl.toFixed(2)}% | Tổng PnL: ${totalSign}${summary.totalPnl.toFixed(2)}%`
      );

      const msg =
        `${closeReason} SHORT ${coinName}\n` +
        `Vào: ${trade.entryPrice} | Ra: ${exitPrice.toFixed(6)}\n` +
        `PnL lệnh (trừ phí): ${pnlSign}${netPnl.toFixed(2)}%\n` +
        `--------------------\n` +
        `Tổng lệnh: ${summary.total} (W: ${summary.wins} / L: ${summary.losses})\n` +
        `Winrate: ${summary.winrate}\n` +
        `Tổng PnL cộng dồn: ${totalSign}${summary.totalPnl.toFixed(2)}%\n` +
        `Link: ${shortLink}`;

      await sendTelegramMessage(msg);
    }

    await sleep(40);
  }

  console.log('\n--- THỐNG KÊ TP/SL ---');
  console.log(`1. Lệnh đang mở: ${counts.openCount}`);
  console.log(`2. Chạm TP: ${counts.closedByTp}`);
  console.log(`3. Chạm SL: ${counts.closedBySl}`);
  console.log('----------------------\n');
}

// =========================================================================
// QUÉT MỞ LỆNH SHORT
// VOL > 1M -> NẾN 15M VỪA ĐÓNG > 2% -> BBT > 2% -> HBBM (5M) > 4% -> MỞ LỆNH
// =========================================================================
async function runScanner() {
  console.log(`=== BẮT ĐẦU QUÉT TÍN HIỆU SHORT 15M (NẾN ĐÓNG > ${MIN_CANDLE_CHANGE}%, BBT > ${MIN_BBT_15M}%, HBBM > ${MIN_HBBM_5M}%) ===\n`);

  const currentTime = Date.now();
  const { totalSwaps, targetCoins } = await getFilteredMarkets();

  const counts = {
    totalSwaps,
    afterVol24h: targetCoins.length,
    afterCandleChange: 0,
    afterBbt: 0,
    afterHbbm: 0,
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

    const closed15MChronological = [...candles15M.slice(1)].reverse(); // Cũ -> mới
    const lastClosedCandle = closed15MChronological[closed15MChronological.length - 1];

    const open1 = parseFloat(lastClosedCandle[1]);
    const close1 = parseFloat(lastClosedCandle[4]);

    if (!open1 || open1 <= 0 || !close1 || close1 <= 0) {
      await sleep(40);
      continue;
    }

    const candleChangePercent = ((close1 - open1) / open1) * 100;

    if (candleChangePercent > MIN_CANDLE_CHANGE) {
      counts.afterCandleChange++;

      const closes = closed15MChronological.map((c) => parseFloat(c[4]));
      const bb = calculateBB(closes, BB_PERIOD, BB_STD_MULT);

      if (bb && bb.upper > 0) {
        const bbtPercent = ((close1 - bb.upper) / bb.upper) * 100;

        if (bbtPercent > MIN_BBT_15M) {
          counts.afterBbt++;

          const shortSignalKey = `${symbol}_SHORT_SIGNAL`;
          const currentLog = loadSentLog();
          const lastSent = currentLog[shortSignalKey] || 0;

          if (currentTime - lastSent >= COUNTDOWN_MS) {
            let hbbmValue = null;
            let hbbmText = 'N/A';
            const candles5M = await getCandles(symbol, '5m', 50);

            if (candles5M && candles5M.length >= BB_PERIOD + 2) {
              const closed5MChronological = [...candles5M.slice(1)].reverse();
              const lastClosed5M = closed5MChronological[closed5MChronological.length - 1];
              const close5M = parseFloat(lastClosed5M[4]);
              const closes5M = closed5MChronological.map((c) => parseFloat(c[4]));
              const bb5M = calculateBB(closes5M, BB_PERIOD, BB_STD_MULT);

              if (close5M > 0 && bb5M && bb5M.middle > 0) {
                hbbmValue = ((close5M - bb5M.middle) / bb5M.middle) * 100;
                const sign = hbbmValue >= 0 ? '+' : '';
                hbbmText = `${sign}${hbbmValue.toFixed(2)}%`;
              }
            }

            // Điều kiện lọc Hbbm (5m) > 4%
            if (hbbmValue !== null && hbbmValue > MIN_HBBM_5M) {
              counts.afterHbbm++;

              // Lưu cooldown trước khi gửi Telegram để chống gửi trùng
              currentLog[shortSignalKey] = currentTime;
              saveSentLog(currentLog);

              let tpSlText = '';
              const paperData = loadPaperData();
              if (!paperData.openTrades[symbol]) {
                const targetMove = TP_SL_HBBM_MULT * hbbmValue;
                const tpPrice = close1 * (1 - targetMove / 100);
                const slPrice = close1 * (1 + targetMove / 100);

                paperData.openTrades[symbol] = {
                  entryPrice: close1,
                  entryTime: currentTime,
                  tpPrice,
                  slPrice,
                  hbbm: hbbmValue
                };
                savePaperData(paperData);

                tpSlText =
                  `\nGiá vào: ${close1}\n` +
                  `TP (+${targetMove.toFixed(2)}%): ${tpPrice.toFixed(6)}\n` +
                  `SL (-${targetMove.toFixed(2)}%): ${slPrice.toFixed(6)}`;
              }

              const volM = (coin.volUsdt / 1_000_000).toFixed(2);
              console.log(
                `[SHORT 15M] ${coinName} | Nến 15m: +${candleChangePercent.toFixed(2)}% | bbt: +${bbtPercent.toFixed(2)}% | Hbbm(5m): ${hbbmText} | Vol: ${volM}M`
              );

              const msg =
                `SHORT ${coinName} (15m)\n` +
                `Nến 15m: +${candleChangePercent.toFixed(2)}%\n` +
                `bbt: +${bbtPercent.toFixed(2)}%\n` +
                `Hbbm (5m): ${hbbmText}\n` +
                `Vol 24h: ${volM}M USDT` +
                tpSlText +
                `\nLink: ${shortLink}`;

              const sent = await sendTelegramMessage(msg);
              if (sent) counts.shortSent++;
            }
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
  console.log(`5. Sau lọc Hbbm (5m) > ${MIN_HBBM_5M}%: ${counts.afterHbbm}`);
  console.log(`6. Đã gửi báo SHORT: ${counts.shortSent}`);
  console.log('---------------------------\n');
}

async function main() {
  try {
    await checkOpenTradesTpSl();
    await runScanner();
  } catch (err) {
    console.error('Lỗi trong hàm main():', err.message);
  }
}

main();
