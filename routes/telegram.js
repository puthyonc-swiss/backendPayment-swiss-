/**
 * routes/telegram.js
 * ───────────────────
 * Handles posting reports to Telegram automatically (1-click share
 * from the web app). This does NOT touch or replace bot.py — that
 * bot keeps working separately for manual screenshot use.
 */

const express = require("express");
const router = express.Router();

const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;

// ── EDIT THESE LINES to set your real group chat IDs (up to 5) ──
// Every "Share Update" click posts to ALL groups listed here.
// Get each group's chat ID the same way as before:
//   1. Add the bot to the group
//   2. Send any message in the group
//   3. Visit https://api.telegram.org/bot<TOKEN>/getUpdates
//   4. Look for "chat":{"id": ... } in the response
const GROUP_CHAT_IDS = [
  "-5571682187", // Group 1 (currently the "Test" group — replace when ready)
  "-1003336753938",
  "-1003818266123",
  "-1003336753938",
  "",
];

// ── ADDED: Share Update groups now come from the Admin Settings page ──
// Render asks Firebase (function getShareGroups) for the list, using a secret key.
// Set these two environment variables on Render:
//   SETTINGS_URL = the getShareGroups function address
//   SETTINGS_KEY = the same value as the Firebase secret SETTINGS_READ_KEY
// If Firebase cannot be reached (or the answer looks wrong), the list typed above (GROUP_CHAT_IDS) is used,
// so Share Update keeps working. The answer is remembered for 30 seconds.
const SETTINGS_URL = process.env.SETTINGS_URL;
const SETTINGS_KEY = process.env.SETTINGS_KEY;
const GROUPS_CACHE_MS = 30 * 1000;
let groupsCache = { t: 0, ids: null };

async function getTargetGroups() {
  const typedList = GROUP_CHAT_IDS.filter(id => id && !id.startsWith("PASTE_"));
  if (!SETTINGS_URL || !SETTINGS_KEY) return typedList;
  if (groupsCache.ids && Date.now() - groupsCache.t < GROUPS_CACHE_MS) return groupsCache.ids;
  try {
    const r = await fetch(SETTINGS_URL, { headers: { "x-settings-key": SETTINGS_KEY }, signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error("http " + r.status);
    const data = await r.json();
    const ids = Array.isArray(data.shareGroupIds)
      ? [...new Set(data.shareGroupIds.map(x => String(x).trim()).filter(x => /^-?\d{5,20}$/.test(x)))]
      : [];
    if (!ids.length) throw new Error("empty list");
    groupsCache = { t: Date.now(), ids };
    return ids;
  } catch (err) {
    console.error("Could not load Share Update groups from settings, using the last good list:", err.message);
    return groupsCache.ids || typedList;
  }
}

router.post("/share", async (req, res) => {
  try {
    const { caption, imageBase64, imagesBase64 } = req.body;

    if (!TELEGRAM_BOT_TOKEN) {
      return res.status(500).json({ success: false, message: "Bot token not configured on server." });
    }

    const targetGroups = await getTargetGroups();   // CHANGED: was GROUP_CHAT_IDS.filter(...)

    if (targetGroups.length === 0) {
      return res.status(500).json({ success: false, message: "No group chat IDs configured yet." });
    }

    // ── Multi-page share: send as one Telegram album (sendMediaGroup) ──
    // Caption only attaches to the first image — that's a Telegram limitation, not a bug.
    if (Array.isArray(imagesBase64) && imagesBase64.length > 1) {
      const buffers = imagesBase64.map(img =>
        Buffer.from(img.replace(/^data:image\/\w+;base64,/, ""), "base64")
      );

      const sendResults = await Promise.all(
        targetGroups.map(async (chatId) => {
          try {
            const formData = new FormData();
            formData.append("chat_id", chatId);
            const media = buffers.map((buf, i) => {
              const attachName = `photo${i}`;
              formData.append(attachName, new Blob([buf]), `report${i}.png`);
              return {
                type: "photo",
                media: `attach://${attachName}`,
                ...(i === 0 && caption ? { caption } : {}),
              };
            });
            formData.append("media", JSON.stringify(media));

            const telegramResponse = await fetch(
              `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMediaGroup`,
              { method: "POST", body: formData }
            );
            const result = await telegramResponse.json();
            if (!result.ok) {
              console.error(`Telegram sendMediaGroup error for group ${chatId}:`, result);
              return { chatId, ok: false, error: result.description || "Telegram rejected the request." };
            }
            return { chatId, ok: true };
          } catch (err) {
            console.error(`Telegram sendMediaGroup send error for group ${chatId}:`, err);
            return { chatId, ok: false, error: "Could not reach Telegram." };
          }
        })
      );

      const failed = sendResults.filter(r => !r.ok);
      const succeeded = sendResults.filter(r => r.ok);

      if (succeeded.length === 0) {
        return res.status(502).json({ success: false, message: "Failed to send to all groups.", details: sendResults });
      }

      return res.json({
        success: true,
        message: `Sent to ${succeeded.length} of ${targetGroups.length} group(s).`,
        failed: failed.length ? failed : undefined,
      });
    }

    // ── Existing single-image path (unchanged) ──
    if (!imageBase64) {
      return res.status(400).json({ success: false, message: "No image provided." });
    }

    // Convert base64 string (e.g. "data:image/png;base64,....") into raw bytes
    const base64Data = imageBase64.replace(/^data:image\/\w+;base64,/, "");
    const imageBuffer = Buffer.from(base64Data, "base64");

    const sendResults = await Promise.all(
      targetGroups.map(async (chatId) => {
        try {
          const formData = new FormData();
          formData.append("chat_id", chatId);
          formData.append("caption", caption || "");
          formData.append("photo", new Blob([imageBuffer]), "report.png");

          const telegramResponse = await fetch(
            `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendPhoto`,
            { method: "POST", body: formData }
          );
          const result = await telegramResponse.json();
          if (!result.ok) {
            console.error(`Telegram API error for group ${chatId}:`, result);
            return { chatId, ok: false, error: result.description || "Telegram rejected the request." };
          }
          return { chatId, ok: true };
        } catch (err) {
          console.error(`Telegram send error for group ${chatId}:`, err);
          return { chatId, ok: false, error: "Could not reach Telegram." };
        }
      })
    );

    const failed = sendResults.filter(r => !r.ok);
    const succeeded = sendResults.filter(r => r.ok);

    if (succeeded.length === 0) {
      return res.status(502).json({ success: false, message: "Failed to send to all groups.", details: sendResults });
    }

    res.json({
      success: true,
      message: `Sent to ${succeeded.length} of ${targetGroups.length} group(s).`,
      failed: failed.length ? failed : undefined,
    });
  } catch (err) {
    console.error("Telegram share error:", err);
    res.status(500).json({ success: false, message: "Server error while sending to Telegram." });
  }
});

module.exports = router;
