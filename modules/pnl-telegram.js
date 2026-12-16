/**
 * Telegram surface for the PnL calendar.
 *
 *   /pnl                    current month (calendar)
 *   /pnl 2026-11 | 11 | nov | november 2025
 *   /pnl week | /pnlweek    last 7 days
 *   /pnltheme               theme picker + current settings
 *   /pnltheme <name>        midnight | ocean | sunset | aurora | gold | carbon | light
 *   /pnltheme bg #a #b [#c] custom gradient   ·  /pnltheme bg off  (back to theme, drops photo)
 *   /pnltheme unit sol|usd  ·  /pnltheme title <text>  ·  /pnltheme tz <IANA zone>
 *   photo with caption /pnlbg  → custom background image   ·  /pnlbg off
 *
 * Inline buttons: "pnl:m:YYYY-MM", "pnl:w:YYYY-MM-DD", "pnl:t:<view>" (next theme),
 * "pnl:u:<view>" (toggle unit), "pnl:T:<theme>" (pick from /pnltheme).
 */
import fs from "fs";
import { log } from "../logger.js";
import { repoPath } from "../repo-root.js";
import { sendPhoto, editPhoto, sendHTML, sendMessageWithButtons, answerCallbackQuery, downloadTelegramFile } from "../telegram.js";
import {
  THEMES, calendarSettings, dateKey, parseMonthArg, parseColors, buildView, loadTrades,
  renderSvg, renderPng, renderCaption, renderText, navKeyboard, nextTheme,
} from "./pnl-calendar.js";

const BG_FILE = "pnl-bg.jpg"; // gitignored

function fmtNow(tz) {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date());
  return parts.replace(",", "");
}

async function gatherExtras(deps, unit) {
  const extra = { paper: process.env.PAPER_TRADING === "true", title: calendarSettings().title };
  let solPrice = null;
  try {
    const bal = await deps.getWalletBalances();
    solPrice = Number(bal?.sol_price) || null;
    const usdc = bal?.usdc ?? bal?.tokens?.find((t) => t.symbol === "USDC")?.balance;
    const sol = Number(bal?.sol);
    if (Number.isFinite(sol)) extra.wallet = `Wallet ${sol.toFixed(3)} SOL${Number(usdc) > 0 ? ` + ${Number(usdc).toFixed(2)} USDC` : ""}${Number.isFinite(Number(bal?.total_usd)) ? ` (≈ $${Number(bal.total_usd).toFixed(2)})` : ""}`;
  } catch { /* footer without wallet */ }
  try {
    const res = await deps.getMyPositions({ silent: true });
    const list = res?.positions || [];
    let pnl = 0;
    for (const p of list) {
      const usd = Number(p.pnl_true_usd ?? p.pnl_usd);
      if (unit === "SOL") pnl += Number.isFinite(Number(p.pnl_sol)) ? Number(p.pnl_sol) : (Number.isFinite(usd) && solPrice ? usd / solPrice : 0);
      else pnl += Number.isFinite(usd) ? usd : 0;
    }
    extra.open = { count: list.length, pnl };
  } catch { /* footer without open positions */ }
  return { extra, solPrice };
}

/** Build + render one view. Returns { png|null, caption, html, keyboard }. */
export async function renderPnlView(view, deps) {
  const s = calendarSettings();
  const todayKey = dateKey(new Date(), s.timezone);
  if (view.type === "week" && !view.endKey) view = { ...view, endKey: todayKey };
  const { extra, solPrice } = await gatherExtras(deps, s.unit);
  extra.generatedAt = fmtNow(s.timezone);
  const d = buildView(view, { trades: loadTrades(), tz: s.timezone, unit: s.unit, solPrice, todayKey, extra });
  let png = null;
  try { png = await renderPng(renderSvg(d, s)); } catch (e) { log("pnl_calendar", `Render failed: ${e.message}`); }
  return { png, caption: renderCaption(d), html: renderText(d), keyboard: navKeyboard(d, s) };
}

async function show(view, deps, messageId = null) {
  const r = await renderPnlView(view, deps);
  if (!r.png) {
    await sendHTML(`${r.html}\n\n<i>Gambar tidak tersedia — jalankan npm install di folder bot.</i>`);
    return;
  }
  const sent = messageId ? await editPhoto(messageId, r.png, r.caption, r.keyboard) : null;
  if (!sent) await sendPhoto(r.png, r.caption, r.keyboard);
}

function viewFromArg(arg) {
  const [kind, value = ""] = String(arg || "").split(/:(.*)/s);
  if (kind === "w") return { type: "week", endKey: /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null };
  const s = calendarSettings();
  const m = parseMonthArg(value, dateKey(new Date(), s.timezone));
  return { type: "month", ...(m || parseMonthArg("", dateKey(new Date(), s.timezone))) };
}

async function setCfg(deps, changes) {
  const res = await deps.executeTool("update_config", { changes, reason: "PnL calendar display setting (Telegram)" });
  if (res?.success === false || res?.error) throw new Error(res?.error || "config update failed");
  return res;
}

function themeMenu() {
  const s = calendarSettings();
  const names = Object.keys(THEMES);
  const rows = [];
  for (let i = 0; i < names.length; i += 4) rows.push(names.slice(i, i + 4).map((n) => ({ text: n === s.theme ? `● ${n}` : n, callback_data: `pnl:T:${n}` })));
  const text = [
    "🎨 PnL calendar",
    `Tema: ${s.theme}  ·  Unit: ${s.unit}  ·  Zona: ${s.timezone}`,
    `Background: ${s.bgImage ? "foto custom" : s.bgColors ? s.bgColors.join(" → ") : "bawaan tema"}`,
    "",
    "Pilih tema di bawah, atau:",
    "/pnltheme bg #0f2027 #2c5364   (gradient custom)",
    "/pnltheme bg off               (kembali ke tema)",
    "/pnltheme unit sol | usd",
    "/pnltheme title Nama Bot",
    "Kirim foto dengan caption /pnlbg  (background foto)",
  ].join("\n");
  return { text, rows };
}

/** Returns true when the message was a PnL calendar command/callback. */
export async function handlePnlTelegram(msg, deps) {
  const text = String(msg?.text || "").trim();

  if (msg?.isCallback && text.startsWith("pnl:")) {
    const [, action, ...rest] = text.split(":");
    const arg = rest.join(":");
    try {
      if (action === "m") { await answerCallbackQuery(msg.callbackQueryId); await show({ type: "month", ...viewFromArg(`m:${arg}`) }, deps, msg.messageId); }
      else if (action === "w") { await answerCallbackQuery(msg.callbackQueryId); await show(viewFromArg(`w:${arg}`), deps, msg.messageId); }
      else if (action === "t") {
        const theme = nextTheme(calendarSettings().theme);
        await setCfg(deps, { pnlCalendarTheme: theme });
        await answerCallbackQuery(msg.callbackQueryId, `Tema: ${theme}`);
        await show(viewFromArg(arg), deps, msg.messageId);
      } else if (action === "u") {
        const unit = calendarSettings().unit === "USD" ? "SOL" : "USD";
        await setCfg(deps, { pnlCalendarUnit: unit });
        await answerCallbackQuery(msg.callbackQueryId, `Unit: ${unit}`);
        await show(viewFromArg(arg), deps, msg.messageId);
      } else if (action === "T" && THEMES[arg]) {
        await setCfg(deps, { pnlCalendarTheme: arg });
        await answerCallbackQuery(msg.callbackQueryId, `Tema: ${arg}`);
        await show(viewFromArg("m:"), deps);
      } else {
        await answerCallbackQuery(msg.callbackQueryId, "Unknown");
      }
    } catch (e) {
      await answerCallbackQuery(msg.callbackQueryId, `Error: ${e.message}`).catch(() => {});
    }
    return true;
  }

  const cmd = text.split(/\s+/)[0].toLowerCase().replace(/@\S+$/, "");
  const rest = text.slice(text.split(/\s+/)[0].length).trim();

  if (cmd === "/pnl" || cmd === "/pnlweek") {
    try {
      if (cmd === "/pnlweek" || /^(week|minggu|mingguan|7|7d|7h)$/i.test(rest)) {
        await show({ type: "week" }, deps);
      } else {
        const s = calendarSettings();
        const m = parseMonthArg(rest, dateKey(new Date(), s.timezone));
        if (!m) { await sendHTML("Format bulan tidak dikenal. Contoh: <code>/pnl</code>, <code>/pnl 2026-11</code>, <code>/pnl nov</code>, <code>/pnl week</code>"); return true; }
        await show({ type: "month", ...m }, deps);
      }
    } catch (e) {
      log("pnl_calendar", `/pnl failed: ${e.message}`);
      await sendHTML(`PnL error: ${e.message}`).catch(() => {});
    }
    return true;
  }

  if (cmd === "/pnltheme") {
    try {
      const [sub, ...args] = rest.split(/\s+/).filter(Boolean);
      const low = String(sub || "").toLowerCase();
      if (!sub) {
        const m = themeMenu();
        await sendMessageWithButtons(m.text, m.rows);
      } else if (THEMES[low]) {
        await setCfg(deps, { pnlCalendarTheme: low });
        await show({ type: "month", ...viewFromArg("m:") }, deps);
      } else if (low === "bg") {
        if (/^(off|reset|default)$/i.test(args[0] || "")) {
          await setCfg(deps, { pnlCalendarBg: "", pnlCalendarBgImage: "" });
          await sendHTML("Background kembali ke bawaan tema.");
        } else {
          const colors = parseColors(args.join(" "));
          if (!colors) { await sendHTML("Butuh 2–3 warna hex. Contoh: <code>/pnltheme bg #0f2027 #203a43 #2c5364</code>"); return true; }
          await setCfg(deps, { pnlCalendarBg: colors.join(","), pnlCalendarBgImage: "" });
          await show({ type: "month", ...viewFromArg("m:") }, deps);
        }
      } else if (low === "unit" && /^(sol|usd)$/i.test(args[0] || "")) {
        await setCfg(deps, { pnlCalendarUnit: args[0].toUpperCase() });
        await sendHTML(`Unit PnL: ${args[0].toUpperCase()}`);
      } else if (low === "title" && args.length) {
        await setCfg(deps, { pnlCalendarTitle: args.join(" ").replace(/[<>]/g, "").slice(0, 40) });
        await sendHTML("Judul diperbarui.");
      } else if (low === "tz" && args[0]) {
        try { new Intl.DateTimeFormat("en-CA", { timeZone: args[0] }); } catch { await sendHTML("Zona waktu tidak valid. Contoh: <code>Asia/Jakarta</code>"); return true; }
        await setCfg(deps, { pnlCalendarTz: args[0] });
        await sendHTML(`Zona waktu: ${args[0]}`);
      } else {
        await sendHTML(`Tema yang ada: ${Object.keys(THEMES).join(", ")}`);
      }
    } catch (e) {
      await sendHTML(`PnL theme error: ${e.message}`).catch(() => {});
    }
    return true;
  }

  if (cmd === "/pnlbg") {
    try {
      if (/^(off|reset|default)$/i.test(rest)) {
        await setCfg(deps, { pnlCalendarBgImage: "" });
        await sendHTML("Background foto dihapus.");
      } else if (!msg.photoFileId) {
        await sendHTML("Kirim <b>foto</b> dengan caption <code>/pnlbg</code> untuk jadi background kalender. <code>/pnlbg off</code> untuk menghapus.");
      } else {
        const file = await downloadTelegramFile(msg.photoFileId);
        if (!file) throw new Error("foto tidak bisa diunduh");
        fs.writeFileSync(repoPath(BG_FILE), file.buffer);
        await setCfg(deps, { pnlCalendarBgImage: BG_FILE });
        await show({ type: "month", ...viewFromArg("m:") }, deps);
      }
    } catch (e) {
      await sendHTML(`Background error: ${e.message}`).catch(() => {});
    }
    return true;
  }

  return false;
}

export const PNL_HELP_LINES = [
  "/pnl — kalender PnL bulan ini (/pnl 2026-11, /pnl nov)",
  "/pnlweek — PnL 7 hari terakhir",
  "/pnltheme — tema, warna & background kalender",
];
