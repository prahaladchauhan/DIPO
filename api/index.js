const express = require('express');
const { Redis } = require('@upstash/redis');

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN,
});

const SECRET_KEY = process.env.WEBHOOK_SECRET || 'mera_secret_123';
const PENDING_KEY = 'pending_tips';
const ALERTS_KEY = 'confirmed_alerts';

// 1. Viewer ka tip + image Redis me save karein
app.post('/api/create-tip', async (req, res) => {
  try {
    const { name, amount, message, image } = req.body;
    if (!name || !amount || Number(amount) <= 0) {
      return res.status(400).json({ error: 'Sahi naam aur amount daalein' });
    }

    // Sirf valid base64 image accept karein (max ~500KB)
    let safeImage = '';
    if (typeof image === 'string' && image.startsWith('data:image/') && image.length < 700000) {
      safeImage = image;
    }

    const tip = {
      id: Date.now().toString(),
      name: String(name).trim().slice(0, 30),
      amount: Number(amount),
      message: String(message || 'Support ke liye dhanyavaad!').trim().slice(0, 120),
      image: safeImage,
      createdAt: Date.now()
    };

    let pendingTips = (await redis.get(PENDING_KEY)) || [];
    pendingTips = pendingTips.filter(t => Date.now() - t.createdAt < 10 * 60 * 1000);
    pendingTips.push(tip);

    await redis.set(PENDING_KEY, pendingTips);
    console.log('Tip saved:', tip.name, tip.amount);
    res.json({ success: true, tipId: tip.id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error' });
  }
});

// 2. MacroDroid Webhook (match incoming UPI payment with pending tip)
app.post('/api/webhook', async (req, res) => {
  try {
    const { secret, text } = req.body;
    if (secret !== SECRET_KEY) {
      return res.status(401).send('Unauthorized');
    }

    const notifText = text || '';
    const amountMatch = notifText.match(/(?:₹|Rs\.?|INR)\s*([0-9,]+(?:\.[0-9]{1,2})?)/i);
    const paidAmount = amountMatch ? parseFloat(amountMatch[1].replace(/,/g, '')) : 0;

    console.log('Webhook received:', { notifText, paidAmount });

    if (paidAmount <= 0) {
      return res.status(200).send('No valid amount found');
    }

    let pendingTips = (await redis.get(PENDING_KEY)) || [];
    pendingTips = pendingTips.filter(t => Date.now() - t.createdAt < 10 * 60 * 1000);

    const matchIndex = pendingTips.findIndex(t => Number(t.amount) === paidAmount);

    if (matchIndex !== -1) {
      const matchedTip = pendingTips.splice(matchIndex, 1)[0];
      await redis.set(PENDING_KEY, pendingTips);

      let confirmedAlerts = (await redis.get(ALERTS_KEY)) || [];
      confirmedAlerts.push({ ...matchedTip, confirmedAt: Date.now() });
      await redis.set(ALERTS_KEY, confirmedAlerts);

      console.log('Matched alert:', matchedTip.name, matchedTip.amount);
      return res.status(200).json({ status: 'matched', tip: matchedTip });
    }

    console.log('Ignored: No matching pending tip for', paidAmount);
    return res.status(200).json({ status: 'ignored', reason: 'No matching pending tip' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Webhook error' });
  }
});

// 3. OBS alert.html polls this
app.get('/api/get-alerts', async (req, res) => {
  try {
    const alertsToSend = (await redis.get(ALERTS_KEY)) || [];
    if (alertsToSend.length > 0) {
      await redis.set(ALERTS_KEY, []);
    }
    res.json(alertsToSend);
  } catch (err) {
    console.error(err);
    res.status(500).json([]);
  }
});

module.exports = app;
